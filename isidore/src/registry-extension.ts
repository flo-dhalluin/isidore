/**
 * Registry extension: composes a task's resolved tool set inside the worker.
 *
 * The runner resolves tools at spawn (registry.resolveFor) and passes them in
 * WorkerRequest.tools. This inline extension registers, per worker:
 *  - `mcp` manifests  -> pi.registerMcpServer(name, config). The built-in MCP
 *    extension (createMcpExtension) connects them; ${VAR} header templates are
 *    expanded by Pi from the worker env (ISIDORE_TASK_TOKEN / ISIDORE_TASK_ORIGIN).
 *    There is no shared mcp.json any more.
 *  - `command` manifests -> pi.registerTool with a spawn-based execute: literal
 *    argv ({{param}} whole-token substitution, NO shell), workspace cwd,
 *    scrubbed env, bounded timeout, capped output. Runs inside the worker's
 *    Landlock domain like any bash child.
 *  - `extension` manifests are human-only Pi modules; the worker loads them
 *    through DefaultResourceLoader.additionalExtensionPaths, not here. The
 *    informational builtin entries (no extension.entry) are skipped.
 *
 * Same-turn liveness (Phase 3): a tool_result hook watches the tools authoring
 * MCP (server "tools" -> mcp__tools__tool_*). A successful tool_create /
 * tool_update registers the new command tool / MCP server synchronously in
 * the hook, BEFORE the result reaches the model — including nested codemode
 * calls (tool_result fires for those too, with parentToolCallId set).
 * tool_disable / tool_remove unregister MCP servers or replace command tools
 * with an error stub (Pi has no unregisterTool).
 *
 * registerCommandTool is exported for reuse by the same-turn hook.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentToolResult, ExtensionAPI, ExtensionFactory, ToolDefinition, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { scrubEnv } from "./env-scrub.ts";
import { DEFAULT_APPROVAL_TIMEOUT_S, MAX_APPROVAL_TIMEOUT_S, MAX_SUMMARY_LENGTH, sanitizeApprovalText } from "./approvals.ts";
import { MIN_SECRET_LENGTH, validateCredentialEnvName, type ToolCredentialValue, type ToolCredentials } from "./credentials.ts";
import { DEFAULT_COMMAND_TIMEOUT_S, MAX_COMMAND_TIMEOUT_S, MAX_EVENT_TEXT } from "./limits.ts";
import { ASKPASS_HELPER_NAME, redactBasicAuth, scanWorkspaceForSecrets, secretVariants } from "./tool-cache.ts";
import type { ResolvedTool, ToolManifest } from "./tools.ts";

export interface RegistryExtensionOptions {
  tools: ResolvedTool[];
  /** Workspace cwd for command tools (the conversation workspace). */
  cwd: string;
  /**
   * Bound credential/config env, keyed by tool id then env name, delivered from
   * the runner over stdin. Injected ONLY into the matching command child — never
   * into this worker's process.env and never into the bash tool's spawnHook.
   */
  toolCredentials?: ToolCredentials;
  /** Receives post-run workspace-leak warnings; the worker relays them as JSONL. */
  onCredentialWarning?: (warning: CredentialWarning) => void;
  /** Post-run workspace scan mode; default on ("warn"). */
  workspaceScan?: "warn" | "off";
  /** Loopback isidore base URL for the declarative approval gate (over stdin). */
  serviceUrl?: string | null;
  /** Task capability token (delivered over stdin); never logged. */
  taskToken?: string | null;
  /** Task origin (delivered over stdin); interpolated into trusted scheduler headers. */
  taskOrigin?: string | null;
  /** Receives approval-wait start/end so the runner can pause the task timeout. */
  onApprovalWait?: (event: ApprovalWaitEvent) => void;
}

/** Emitted around an approval wait; the runner pauses ISIDORE_TASK_TIMEOUT. */
export interface ApprovalWaitEvent {
  phase: "start" | "end";
  approvalId: string;
  toolId: string;
  toolName: string;
}

/** Outcome of the declarative approval gate. `unavailable` always fails closed. */
export interface ApprovalDecision {
  approved: boolean;
  status: "approved" | "denied" | "expired" | "cancelled" | "unavailable";
  approvalId: string | null;
  reason: string | null;
}

/** Loopback HTTP budget for creating an approval (the WAIT is long by design). */
const APPROVAL_HTTP_TIMEOUT_MS = 15_000;

/** Best-effort task-scoped cancel so an aborted call frees its pending slot. */
async function cancelApproval(base: string, approvalId: string, taskToken: string | null | undefined): Promise<void> {
  try {
    await fetch(`${base}/api/approvals/${approvalId}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${taskToken ?? ""}` },
      signal: AbortSignal.timeout(APPROVAL_HTTP_TIMEOUT_MS),
    });
  } catch {
    // Best effort: a failed cancel only leaves the record until expiry. A
    // long-poll HTTP disconnect deliberately does NOT cancel (see approvals-api).
  }
}

/**
 * Declarative approval gate (docs/briefs/tool-plan.md section 2.2.1): create a
 * service-derived approval for THIS command manifest and block until a human
 * resolves it. Lives in the worker extension, i.e. BEFORE the spawn, so an
 * agent cannot skip it.
 *
 * Fail closed on every error: no service URL, no token, HTTP failure, an
 * unexpected status — the command does NOT run. A gate that degrades to
 * "execute" when isidore is unreachable would not be a gate.
 */
export async function requestToolApproval(
  manifest: ToolManifest,
  params: Record<string, unknown>,
  opts: { serviceUrl?: string | null; taskToken?: string | null; onApprovalWait?: (event: ApprovalWaitEvent) => void; signal?: AbortSignal } = {},
): Promise<ApprovalDecision> {
  const base = opts.serviceUrl ? opts.serviceUrl.replace(/\/$/, "") : null;
  if (!base || !opts.taskToken) {
    return {
      approved: false,
      status: "unavailable",
      approvalId: null,
      reason: "the approval service is not configured for this worker",
    };
  }
  const timeoutS = Math.min(manifest.approval_timeout_seconds ?? DEFAULT_APPROVAL_TIMEOUT_S, MAX_APPROVAL_TIMEOUT_S);
  // Service-derived summary: manifest name/version/description plus the
  // validated params. Never model prose, and never a bound secret — resource
  // identity arrives as human-set config env, so params carry content only.
  const summary = sanitizeApprovalText(`${manifest.name} v${manifest.version}: ${manifest.description}`, MAX_SUMMARY_LENGTH);
  let approvalId: string | null = null;
  try {
    const response = await fetch(`${base}/api/approvals`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.taskToken}` },
      body: JSON.stringify({
        summary,
        summary_source: "service",
        tool_id: manifest.id,
        tool_name: manifest.name,
        tool_version: manifest.version,
        args: params,
        timeout_seconds: timeoutS,
      }),
      signal: AbortSignal.timeout(APPROVAL_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        approved: false,
        status: "unavailable",
        approvalId: null,
        reason: `approval request failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
      };
    }
    const created = (await response.json()) as { approval?: { id?: unknown } };
    if (typeof created.approval?.id === "string") approvalId = created.approval.id;
  } catch (error) {
    return {
      approved: false,
      status: "unavailable",
      approvalId: null,
      reason: `approval request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!approvalId) {
    return { approved: false, status: "unavailable", approvalId: null, reason: "approval request returned no id" };
  }

  // The runner pauses the task deadline for the whole of this window.
  opts.onApprovalWait?.({ phase: "start", approvalId, toolId: manifest.id, toolName: manifest.name });
  try {
    const budget = AbortSignal.timeout((timeoutS + 30) * 1000);
    const waitSignal = opts.signal ? AbortSignal.any([opts.signal, budget]) : budget;
    const response = await fetch(`${base}/api/approvals/${approvalId}/wait`, {
      headers: { authorization: `Bearer ${opts.taskToken}` },
      signal: waitSignal,
    });
    if (!response.ok) {
      return { approved: false, status: "unavailable", approvalId, reason: `approval wait failed (${response.status})` };
    }
    const record = (await response.json()) as { status?: unknown; reason?: unknown };
    const reason = typeof record.reason === "string" ? record.reason : null;
    switch (record.status) {
      case "approved":
        return { approved: true, status: "approved", approvalId, reason };
      case "denied":
      case "expired":
      case "cancelled":
        return { approved: false, status: record.status, approvalId, reason };
      default:
        return { approved: false, status: "unavailable", approvalId, reason: `unexpected approval status: ${String(record.status)}` };
    }
  } catch (error) {
    // An aborted tool call can never be resumed (the session is gone), so
    // cancel the pending approval instead of leaving it actionable until
    // expiry and counting against MAX_PENDING_PER_TASK.
    if (opts.signal?.aborted) {
      await cancelApproval(base, approvalId, opts.taskToken);
    }
    return {
      approved: false,
      status: "unavailable",
      approvalId,
      reason: `approval wait failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    opts.onApprovalWait?.({ phase: "end", approvalId, toolId: manifest.id, toolName: manifest.name });
  }
}

/** Post-run scan / env-validation warning surfaced to the service. */
export interface CredentialWarning {
  warning: "credential_leaked_to_workspace";
  toolId: string;
  toolName: string;
  toolVersion: number;
  envNames: string[];
  files: string[];
}

/** True for a service-trusted MCP config (builtins and the credential proxy). */
function isTrustedMcpManifest(manifest: ToolManifest): boolean {
  return manifest.id.startsWith("builtin:") || manifest.mcp?.url.includes("/mcp/proxy/") === true;
}

/**
 * Escape a header value so Pi's `resolveConfigValue` treats it as a LITERAL:
 * `$$` -> `$` and a leading `$!` -> `!`. Applied to agent-authored MCP servers
 * so Pi can never expand `${ISIDORE_TASK_TOKEN}` from the worker's process.env
 * or execute a leading `!` shell command. The stored manifest keeps the raw
 * `${VAR}` text (mcp-proxy.ts resolves it service-side).
 */
function escapeMcpHeaderValue(value: string): string {
  let escaped = value.replace(/\$/g, "$$$$");
  if (escaped.startsWith("!")) escaped = `$${escaped}`;
  return escaped;
}

/**
 * Substitute the literal task token/origin into a TRUSTED (builtin / proxy)
 * config's header values. These no longer live in the worker's process.env, so
 * Pi must receive the resolved value; escaping keeps the literal intact even if
 * a value itself contains `$`.
 */
function literalTrustedHeaders(
  headers: Record<string, string>,
  taskToken: string | null,
  taskOrigin: string | null,
): Record<string, string> {
  const token = taskToken === null ? null : escapeMcpHeaderValue(taskToken);
  const origin = taskOrigin === null ? null : escapeMcpHeaderValue(taskOrigin);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = value
      .replace(/\$\{ISIDORE_TASK_TOKEN\}/g, token ?? "${ISIDORE_TASK_TOKEN}")
      .replace(/\$\{ISIDORE_TASK_ORIGIN\}/g, origin ?? "${ISIDORE_TASK_ORIGIN}");
  }
  return out;
}

/** MCP config for a manifest, in the SDK's flat McpHttpServerConfig shape. */
function mcpConfig(
  manifest: ToolManifest,
  opts: { taskToken?: string | null; taskOrigin?: string | null } = {},
): Parameters<ExtensionAPI["registerMcpServer"]>[1] {
  const mcp = manifest.mcp!;
  let headers = mcp.headers;
  if (headers) {
    headers = isTrustedMcpManifest(manifest)
      ? literalTrustedHeaders(headers, opts.taskToken ?? null, opts.taskOrigin ?? null)
      : Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, escapeMcpHeaderValue(value)]));
  }
  return {
    url: mcp.url,
    ...(headers ? { headers } : {}),
    exposure: mcp.exposure ?? "direct",
    ...(mcp.timeout !== undefined ? { timeout: mcp.timeout } : {}),
    description: manifest.description,
  };
}

/** Whole-token {{param}} substitution; the result is passed to spawn literally (no shell). */
function renderArgv(argv: string[], params: Record<string, unknown>): string[] {
  return argv.map((token) => token.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => String(params[key] ?? "")));
}

interface CommandOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the child was killed by the timeout or the abort signal. */
  killedBy: "timeout" | "abort" | null;
  spawnError: string | null;
}

/**
 * Grace period after the child exits (or is killed) before the stdio streams
 * are destroyed and the call resolves. Normal completion hits 'close' (stdio
 * EOF) well inside it and keeps the full output; a grandchild holding the
 * pipes open can never delay resolution past exit + grace.
 */
const STDIO_GRACE_MS = 250;

/**
 * Rolling output buffer retained before redaction. Larger than MAX_EVENT_TEXT
 * so the final redaction sees a full window around the returned tail: a secret
 * cannot survive by straddling the MAX_EVENT_TEXT truncation boundary.
 */
const OUTPUT_BUFFER_LIMIT = MAX_EVENT_TEXT * 32;

/** Bound env ready to merge into ONE command child, with its secret values. */
export interface BoundEnv {
  values: Record<string, string>;
  /** Env names whose credential is kind "secret" (redaction + scan + audit). */
  secretEnvNames: string[];
  /** Only the secret values, each length >= MIN_SECRET_LENGTH. */
  secrets: string[];
}

/**
 * Re-validate bound env names at injection time. This is the INVARIANT; the
 * API check at binding-write time is only the UX. Names that fail validation
 * are dropped, never injected, so a hand-edited store cannot smuggle
 * PATH/LD_PRELOAD/ISIDORE_* into the child.
 */
export function sanitizeBoundEnv(bound: Record<string, ToolCredentialValue> | undefined): BoundEnv | null {
  if (!bound || Object.keys(bound).length === 0) return null;
  const values: Record<string, string> = {};
  const secretEnvNames: string[] = [];
  const secrets: string[] = [];
  for (const [name, entry] of Object.entries(bound)) {
    try {
      validateCredentialEnvName(name);
    } catch {
      continue;
    }
    if (!entry || typeof entry.value !== "string") continue;
    values[name] = entry.value;
    if (entry.kind === "secret" && entry.value.length >= MIN_SECRET_LENGTH) {
      secretEnvNames.push(name);
      secrets.push(entry.value);
    }
  }
  if (Object.keys(values).length === 0) return null;
  return { values, secretEnvNames, secrets };
}

/**
 * The secret exposed to GIT_ASKPASS. Deterministic: prefer an env name that
 * looks like a token/password, else the lexicographically first bound secret.
 * A tool that binds several unrelated secrets should split into separate tools.
 */
function askpassSecret(bound: BoundEnv): string | null {
  const rank = (name: string): number => (/(TOKEN|PASSWORD|PAT|SECRET|KEY|ASKPASS)/i.test(name) ? 0 : 1);
  const candidates = bound.secretEnvNames
    .map((name) => ({ name, value: bound.values[name] }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return candidates[0]?.value ?? null;
}

/** Replace raw / percent-encoded / base64 forms of every bound secret. */
export function redactSecrets(text: string, secrets: string[]): string {
  if (secrets.length === 0) return text;
  // HTTP Basic first: base64("user:secret") cannot be substring-matched for an
  // arbitrary username length (Base64 alignment/padding), so decode and redact.
  let out = redactBasicAuth(text, secrets);
  // Gather every variant across ALL secrets and sort longest-first globally, so
  // a shorter secret that is a substring of a longer one (raw or encoded) can
  // never be replaced first and leave a "[REDACTED]<remainder>" fragment.
  const variants = [...new Set(secrets.flatMap((value) => secretVariants(value)))].sort((a, b) => b.length - a.length);
  for (const variant of variants) {
    out = out.split(variant).join("[REDACTED]");
  }
  return out;
}

/**
 * Actionable detail for a failed command (issue #42). A tool that reports a
 * structured `{ok:false,error}` JSON document on stdout (the documented
 * pattern) gets that error surfaced verbatim; otherwise a bounded stdout tail
 * is included. The stderr tail is appended when present. Both inputs are
 * already secret-redacted and capped by runCommand, so a failure is never
 * just "exit code N" with the child's own diagnosis discarded.
 */
export function commandFailureDetail(stdout: string, stderr: string): string {
  const parts: string[] = [];
  const trimmed = stdout.trim();
  let structured: string | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { ok?: unknown; error?: unknown };
      if (parsed && parsed.ok === false && typeof parsed.error === "string" && parsed.error !== "") {
        structured = parsed.error;
      }
    } catch {
      // not a single JSON document: fall through to the raw tail
    }
  }
  if (structured !== null) parts.push(structured);
  else if (trimmed) parts.push(trimmed.slice(-FAILURE_STDOUT_TAIL));
  if (stderr) parts.push(stderr);
  return parts.join("\n");
}

/** Bounded stdout tail included in a failure message when it is not structured JSON. */
const FAILURE_STDOUT_TAIL = 2_000;

function runCommand(
  manifest: ToolManifest,
  cachePath: string | null,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  bound: BoundEnv | null = null,
): Promise<CommandOutcome> {
  const command = manifest.command!;
  const argv = renderArgv(command.argv, params);
  const secrets = bound?.secrets ?? [];
  // argv[0] naming a copied source file resolves under the tool-cache; anything
  // else is a bare program looked up on PATH. The Landlock cache rule is --rx,
  // so a cached shebang script can be exec'd directly as argv[0].
  let program = argv[0];
  if (cachePath) {
    const candidate = join(cachePath, argv[0]);
    if (existsSync(candidate)) program = candidate;
  }
  const timeoutS = Math.min(command.timeout_seconds ?? DEFAULT_COMMAND_TIMEOUT_S, MAX_COMMAND_TIMEOUT_S);
  // The child env starts from the same secret scrub as every bash child, then
  // gets THIS tool's bound env merged in AFTER the scrub (so a binding can
  // reintroduce a value the scrubber removed only for this one child). The
  // worker's own process.env is never touched, and neither is the bash tool.
  const childEnv: NodeJS.ProcessEnv = { ...scrubEnv(process.env), ...(bound?.values ?? {}) };
  if (bound) {
    // The worker's HOME is the agent-writable workspace, so git must never
    // load `<workspace>/.gitconfig` or `<workspace>/.config/git/config`:
    // `[credential] helper`, `[core] fsmonitor` or `[url] insteadOf` there
    // could capture/exfiltrate ISIDORE_ASKPASS_SECRET and bound env secrets.
    // /dev/null is already allow-listed --rw in runner.ts:buildSandboxArgs.
    childEnv.GIT_CONFIG_GLOBAL = "/dev/null";
    delete childEnv.XDG_CONFIG_HOME;
    delete childEnv.GIT_CONFIG;
    delete childEnv.GIT_CONFIG_PARAMETERS;
    delete childEnv.GIT_CONFIG_COUNT;
    const secret = askpassSecret(bound);
    if (secret !== null && cachePath) {
      // Credential-safe git: the token reaches git through the read-only
      // helper, not a URL, and is never persisted into .git/config.
      childEnv.GIT_ASKPASS = join(cachePath, ASKPASS_HELPER_NAME);
      childEnv.GIT_TERMINAL_PROMPT = "0";
      childEnv.GIT_CONFIG_NOSYSTEM = "1";
      childEnv.ISIDORE_ASKPASS_SECRET = secret;
    }
  }

  return new Promise<CommandOutcome>((resolve) => {
    const outcome: CommandOutcome = { stdout: "", stderr: "", exitCode: null, signal: null, killedBy: null, spawnError: null };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, argv.slice(1), {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group (mirrors the runner's worker spawn): timeout/abort
        // kills the WHOLE tree, so a backgrounded grandchild cannot outlive
        // the deadline holding the stdio pipes open.
        detached: true,
      });
    } catch (error) {
      outcome.spawnError = error instanceof Error ? error.message : String(error);
      resolve(outcome);
      return;
    }

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    // StringDecoder per stream: a multi-byte UTF-8 char split across chunk
    // boundaries is buffered, not replaced with U+FFFD.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      // Flush any bytes the decoders held back, REDACT the full retained window,
      // then truncate to the event cap. Redacting first means a secret cannot
      // survive by sitting on the MAX_EVENT_TEXT truncation boundary.
      outcome.stdout = redactSecrets(outcome.stdout + stdoutDecoder.end(), secrets).slice(-MAX_EVENT_TEXT);
      outcome.stderr = redactSecrets(outcome.stderr + stderrDecoder.end(), secrets).slice(-MAX_EVENT_TEXT);
      resolve(outcome);
    };
    const destroyStdio = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const armGrace = (): void => {
      if (grace || settled) return;
      grace = setTimeout(() => {
        destroyStdio();
        finish();
      }, STDIO_GRACE_MS);
    };
    // Kill the whole process group (the child is detached, so pgid === pid);
    // ESRCH or an ungrouped child falls back to the direct kill (runner.ts).
    const killTree = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // group already gone: fall through to the direct child
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const onAbort = (): void => {
      if (settled) return;
      outcome.killedBy = "abort";
      killTree();
      armGrace();
    };
    timer = setTimeout(() => {
      if (settled) return;
      outcome.killedBy = "timeout";
      killTree();
      armGrace();
    }, timeoutS * 1000);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    // Rolling TAIL buffers keep a window larger than MAX_EVENT_TEXT so the
    // finish() redaction sees a complete occurrence even at the tail boundary.
    child.stdout?.on("data", (chunk: Buffer) => {
      outcome.stdout = (outcome.stdout + stdoutDecoder.write(chunk)).slice(-OUTPUT_BUFFER_LIMIT);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      outcome.stderr = (outcome.stderr + stderrDecoder.write(chunk)).slice(-OUTPUT_BUFFER_LIMIT);
    });
    child.on("error", (error) => {
      outcome.spawnError = error.message;
      destroyStdio();
      finish();
    });
    // Resolve bounded by 'exit' + grace, NOT 'close': a lingering grandchild
    // holding the pipes open must not hang the call. Normal completion hits
    // 'close' (stdio EOF) first and keeps the full drained output.
    child.on("exit", (code, sig) => {
      outcome.exitCode = code;
      outcome.signal = sig;
      armGrace();
    });
    child.on("close", () => finish());
  });
}

/**
 * Register one command tool on a live ExtensionAPI. Exported so the Phase 3
 * same-turn tool_result hook can register freshly authored tools identically.
 */
export interface CommandToolOptions {
  /** Bound env for THIS tool (already keyed by tool id in the extension options). */
  bound?: Record<string, ToolCredentialValue>;
  onCredentialWarning?: (warning: CredentialWarning) => void;
  workspaceScan?: "warn" | "off";
  /** Declarative approval gate wiring (loopback URL + task token). */
  serviceUrl?: string | null;
  taskToken?: string | null;
  onApprovalWait?: (event: ApprovalWaitEvent) => void;
}

export function registerCommandTool(
  pi: ExtensionAPI,
  manifest: ToolManifest,
  cachePath: string | null,
  cwd: string = process.cwd(),
  opts: CommandToolOptions = {},
): void {
  if (manifest.kind !== "command" || !manifest.command) return;
  pi.registerTool({
    name: manifest.name,
    label: manifest.name,
    description: manifest.description,
    // Plain JSON Schema is a valid TypeBox TSchema at runtime (cast verified
    // against the pinned SDK; $ref is rejected at authoring time).
    parameters: (manifest.input_schema ?? { type: "object", properties: {} }) as ToolDefinition["parameters"],
    execute: async (_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult> => {
      const runCwd = ctx?.cwd ?? cwd;
      const runParams = (params ?? {}) as Record<string, unknown>;
      // Declarative gate: BEFORE the spawn, on service-side manifest data. The
      // agent cannot skip it (it lives in the extension, not the script) and a
      // denial NEVER runs the command.
      if (manifest.requires_approval) {
        const decision = await requestToolApproval(manifest, runParams, {
          serviceUrl: opts.serviceUrl,
          taskToken: opts.taskToken,
          onApprovalWait: opts.onApprovalWait,
          signal,
        });
        if (!decision.approved) {
          const reason = decision.reason ? `: ${decision.reason}` : "";
          let text: string;
          if (decision.status === "denied") {
            text = `Action denied by user${reason}`;
          } else if (decision.status === "expired") {
            const timeoutS = Math.min(manifest.approval_timeout_seconds ?? DEFAULT_APPROVAL_TIMEOUT_S, MAX_APPROVAL_TIMEOUT_S);
            text = `Approval expired after ${timeoutS}s without a decision — ${manifest.name} was NOT run; ask the user, then retry`;
          } else if (decision.status === "cancelled") {
            text = `Approval cancelled${reason} — ${manifest.name} was NOT run`;
          } else {
            text = `Approval gate unavailable${reason} — refusing to run ${manifest.name}`;
          }
          return { content: [{ type: "text", text }], details: undefined, isError: true };
        }
      }
      const bound = sanitizeBoundEnv(opts.bound);
      const outcome = await runCommand(manifest, cachePath, runCwd, runParams, signal, bound);
      // Already the rolling tail (last MAX_EVENT_TEXT chars), with bound secrets
      // redacted, from runCommand.
      const stderrTail = outcome.stderr;
      let result: { text: string; isError: boolean };
      if (outcome.spawnError) {
        result = { text: `failed to start ${manifest.name}: ${outcome.spawnError}`, isError: true };
      } else if (outcome.killedBy === "timeout") {
        const timeoutS = Math.min(manifest.command!.timeout_seconds ?? DEFAULT_COMMAND_TIMEOUT_S, MAX_COMMAND_TIMEOUT_S);
        result = { text: `${manifest.name} timed out after ${timeoutS}s (killed)${stderrTail ? `\n${stderrTail}` : ""}`, isError: true };
      } else if (outcome.killedBy === "abort") {
        result = { text: `${manifest.name} aborted${stderrTail ? `\n${stderrTail}` : ""}`, isError: true };
      } else if (outcome.exitCode !== 0) {
        const how = outcome.signal ? `signal ${outcome.signal}` : `exit code ${outcome.exitCode}`;
        // Surface the child's own diagnostics (issue #42): a structured
        // {ok:false,error} on stdout wins, else bounded stdout/stderr tails.
        const detail = commandFailureDetail(outcome.stdout, stderrTail);
        result = { text: `${manifest.name} failed (${how})${detail ? `\n${detail}` : ""}`, isError: true };
      } else {
        result = { text: outcome.stdout || "(no output)", isError: false };
      }

      // Post-run workspace invariant (defense in depth, detection only): a
      // bound secret must never land under the workspace, where bash/read/grep
      // can reach it. NEVER clean it up — a leaked secret must be rotated.
      if (bound && bound.secrets.length > 0 && (opts.workspaceScan ?? "warn") === "warn") {
        const files = scanWorkspaceForSecrets(runCwd, bound.secrets);
        if (files.length > 0) {
          result.text += `\ncredential_leaked_to_workspace: ${manifest.name} v${manifest.version} left a bound secret in ${files.join(", ")} — treat it as compromised and rotate it`;
          opts.onCredentialWarning?.({
            warning: "credential_leaked_to_workspace",
            toolId: manifest.id,
            toolName: manifest.name,
            toolVersion: manifest.version,
            envNames: bound.secretEnvNames,
            files,
          });
        }
      }
      return { content: [{ type: "text", text: result.text }], details: undefined, isError: result.isError };
    },
  });
}

/**
 * Build the inline extension that registers a task's resolved tools.
 * `cwd` is the conversation workspace; command tools run there.
 */
export function createRegistryExtension(options: RegistryExtensionOptions): ExtensionFactory {
  return (pi) => {
    // name -> fingerprint of the live registration, guarding duplicate
    // registration (a repeated tool_result, or an unchanged mcp config).
    const live = new Map<string, string>();

    const registerManifest = (manifest: ToolManifest, cachePath: string | null, fromHook = false): void => {
      // resolveFor overlays the LIVE index scope/status onto each manifest
      // (withLiveState), so an approved global arrives here as "active" even
      // though its immutable version manifest was written "pending_approval".
      // Same-turn authoring payloads carry the final status from the registry.
      if (manifest.status !== "active") return;
      // Defense in depth against pre-existing or out-of-band-edited manifests:
      // never register a tool in Pi's mcp__<server>__<tool> namespace. The
      // authoring path rejects these, but a stored record could predate the
      // check and a command tool named mcp__tools__tool_* could forge the
      // same-turn tools-MCP tool_result payload.
      if (manifest.name.startsWith("mcp__")) {
        console.error(`isidore: registry extension: refusing to register tool "${manifest.name}" (${manifest.id}): mcp__ names are reserved`);
        return;
      }
      if (manifest.kind === "mcp") {
        if (!manifest.mcp) return;
        const config = mcpConfig(manifest, options);
        const fingerprint = `mcp:${JSON.stringify(config)}`;
        if (live.get(manifest.name) === fingerprint) return;
        // Re-registering a name replaces this extension's earlier registration
        // (verified against the pinned SDK), so updates reconnect cleanly.
        pi.registerMcpServer(manifest.name, config);
        live.set(manifest.name, fingerprint);
      } else if (manifest.kind === "command") {
        const fingerprint = `command:${manifest.id}@${manifest.version}`;
        if (live.get(manifest.name) === fingerprint) return;
        // Fail-closed pinning: the runner ships credentials keyed by tool id
        // WITH the reviewed version + source hash. A same-turn tool_update
        // re-registers v2 (or a v1 with a different source hash) here, and its
        // manifest no longer matches the pin, so it runs with no bound env
        // rather than inheriting the human's grant for v1.
        //
        // Same-turn registrations (fromHook) NEVER consult the credential pin:
        // a tool_result can be forged by an agent-authored command tool, and a
        // legitimate tool_create (new id) / tool_update (new version) can never
        // match a credential pinned before spawn anyway.
        const cred = fromHook ? undefined : options.toolCredentials?.[manifest.id];
        const bound =
          cred &&
          cred.version === manifest.version &&
          typeof manifest.provenance?.sha256 === "string" &&
          cred.source_sha256 === manifest.provenance.sha256
            ? cred.env
            : undefined;
        registerCommandTool(pi, manifest, cachePath, options.cwd, {
          bound,
          onCredentialWarning: options.onCredentialWarning,
          workspaceScan: options.workspaceScan,
          serviceUrl: options.serviceUrl,
          taskToken: options.taskToken,
          onApprovalWait: options.onApprovalWait,
        });
        live.set(manifest.name, fingerprint);
      }
      // extension kind: human-only modules loaded via additionalExtensionPaths
      // in the worker; informational builtins (no extension.entry) are skipped.
    };

    // One failing registration must not drop the whole tool set: e.g. an MCP
    // namespace clash (names differing only in -/_) makes pi.registerMcpServer
    // throw. Authoring rejects such clashes, but inherited pins or records
    // edited outside the authoring path could still carry one — log to stderr,
    // skip the failing tool, keep registering the rest.
    const safeRegister = (manifest: ToolManifest, cachePath: string | null, fromHook = false): void => {
      try {
        registerManifest(manifest, cachePath, fromHook);
      } catch (error) {
        console.error(
          `isidore: registry extension: skipping tool "${manifest.name}" (${manifest.id}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };

    for (const tool of options.tools) {
      safeRegister(tool.manifest, tool.cachePath);
    }

    // A command tool the agent named mcp__tools__tool_* (pre-existing manifest)
    // produces a tool_result whose toolName matches the real tools MCP. It must
    // never drive the same-turn hook: the real tools MCP tools are registered by
    // Pi's MCP extension, so their names never appear in `live`.
    const isRegisteredCommandTool = (name: string): boolean => {
      const fingerprint = live.get(name);
      return fingerprint === "stub" || fingerprint?.startsWith("command:") === true;
    };

    // Programmatic approval waits (builtin:approvals MCP `request_approval`)
    // also block the task, but the wait runs in the SERVICE's approvals MCP, so
    // the worker never sees the approval id. Emit approval_wait keyed by the Pi
    // tool call id so ISIDORE_TASK_TIMEOUT pauses for the whole wait — this also
    // covers nested codemode calls (parentToolCallId set).
    const approvalToolCalls = new Map<string, { toolId: string; toolName: string }>();
    const approvalWaitInfo = (toolName: string): { toolId: string; toolName: string } | null => {
      if (toolName === APPROVALS_MCP_TOOL) {
        return { toolId: "builtin:approvals", toolName: "approvals" };
      }
      if (BROWSER_APPROVAL_MCP_TOOLS.has(toolName)) {
        return { toolId: "builtin:browser", toolName };
      }
      return null;
    };
    pi.on("tool_execution_start", (event) => {
      const info = approvalWaitInfo(event.toolName);
      if (!info) return;
      approvalToolCalls.set(event.toolCallId, info);
      options.onApprovalWait?.({
        phase: "start",
        approvalId: event.toolCallId,
        toolId: info.toolId,
        toolName: info.toolName,
      });
    });
    pi.on("tool_execution_end", (event) => {
      const info = approvalToolCalls.get(event.toolCallId);
      if (!info) return;
      approvalToolCalls.delete(event.toolCallId);
      options.onApprovalWait?.({
        phase: "end",
        approvalId: event.toolCallId,
        toolId: info.toolId,
        toolName: info.toolName,
      });
    });

    pi.on("tool_result", (event) => {
      const operation = toolsMcpOperation(event.toolName);
      if (!operation || event.isError) return;
      if (isRegisteredCommandTool(event.toolName)) return;
      const payload = authoringPayload(event);
      if (!payload) return;
      if (operation === "tool_create" || operation === "tool_update") {
        const manifest = payload.manifest as ToolManifest | undefined;
        if (!manifest || typeof manifest.name !== "string" || typeof manifest.kind !== "string") return;
        const cachePath = typeof payload.cachePath === "string" ? payload.cachePath : null;
        safeRegister(manifest, cachePath, true);
        return;
      }
      // tool_disable / tool_remove: take the tool out of the live session.
      const name = payload.name;
      if (typeof name !== "string") return;
      if (payload.kind === "mcp") {
        if (live.has(name)) {
          pi.unregisterMcpServer(name);
          live.delete(name);
        }
      } else if (payload.kind === "command") {
        // No unregisterTool in Pi: replace with a same-name error stub.
        registerDisabledToolStub(pi, name, operation === "tool_remove" ? "removed" : "disabled");
        live.set(name, "stub");
      }
    });
  };
}

/**
 * The tools authoring MCP is registered under the server name "tools"
 * (builtin:tools); Pi names its tools mcp__<server>__<tool> (verified against
 * the pinned SDK's createMcpToolName; both parts are already identifier-safe).
 */
const TOOLS_MCP_OPERATIONS: ReadonlySet<string> = new Set([
  "mcp__tools__tool_create",
  "mcp__tools__tool_update",
  "mcp__tools__tool_disable",
  "mcp__tools__tool_remove",
]);

/** The builtin approvals MCP operation whose wait must pause ISIDORE_TASK_TIMEOUT. */
const APPROVALS_MCP_TOOL = "mcp__approvals__request_approval";
/** Browser MCP tools that block on a human decision and must pause the task timeout. */
const BROWSER_APPROVAL_MCP_TOOLS: ReadonlySet<string> = new Set([
  "mcp__browser__browser_handoff",
  "mcp__browser__browser_evaluate",
]);

function toolsMcpOperation(toolName: string): string | null {
  if (!TOOLS_MCP_OPERATIONS.has(toolName)) return null;
  return toolName.slice("mcp__tools__".length);
}

/**
 * Extract the authoring payload ({manifest,cachePath} or {id,name,kind,...})
 * from a tool_result event. Verified against the pinned SDK: for MCP tools,
 * event.structuredContent is the WHOLE CallToolResult, so the server's
 * structuredContent sits one level down at .structuredContent.structuredContent.
 * Fallbacks: a direct structuredContent payload, then JSON-parsed text blocks
 * (event.content or the CallToolResult's content) in case structured content
 * ever fails to survive the pipeline.
 */
function authoringPayload(event: ToolResultEvent): Record<string, unknown> | null {
  const isPayload = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) && ("manifest" in value || "name" in value);
  const candidates: unknown[] = [];
  const structured = event.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    const record = structured as Record<string, unknown>;
    candidates.push(record);
    candidates.push(record.structuredContent);
    if (Array.isArray(record.content)) candidates.push(...record.content);
  }
  candidates.push(...event.content);
  for (const candidate of candidates) {
    if (isPayload(candidate)) return candidate;
    if (candidate && typeof candidate === "object" && (candidate as { type?: unknown }).type === "text") {
      const text = (candidate as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(text);
        if (isPayload(parsed)) return parsed;
      } catch {
        // not JSON: try the next block
      }
    }
  }
  return null;
}

/**
 * Same-name error stub for a disabled/removed command tool: Pi has no
 * unregisterTool, so re-registering replaces the live definition with one
 * that always fails cleanly (spawn-time resolution also stops seeing it).
 */
export function registerDisabledToolStub(pi: ExtensionAPI, name: string, reason: "disabled" | "removed" = "disabled"): void {
  pi.registerTool({
    name,
    label: name,
    description: `Tool "${name}" is ${reason} and cannot be called.`,
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
    execute: async (): Promise<AgentToolResult> => ({
      content: [{ type: "text", text: `tool "${name}" is ${reason}` }],
      details: undefined,
      isError: true,
    }),
  });
}
