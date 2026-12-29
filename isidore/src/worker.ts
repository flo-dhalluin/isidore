/**
 * isidore worker: run one Pi task in-process with the TypeScript SDK.
 *
 * The server spawns this script once per task, in the task's workspace, with
 * the task's isolated HOME/TMPDIR/PI_CODING_AGENT_SESSION_DIR. It reads a JSON
 * request from stdin, runs the task through the SDK, and always writes the same
 * JSONL event stream as `pi --mode json` to stdout. The server derives the
 * human-readable transcript (and the final answer for print mode) from it, so
 * tool calls are captured for every task.
 *
 * This replaces the `pi` CLI subprocess: the agent runs in this Node process,
 * not as a separate `pi` process. The server's event parser and the web UI are
 * unchanged.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  createBashToolDefinition,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import type { ToolCredentials } from "./credentials.ts";
import { scrubEnv } from "./env-scrub.ts";
import { configureWorkerHttpDispatcher } from "./http-dispatcher.ts";
import { createRegistryExtension, type ApprovalWaitEvent, type CredentialWarning } from "./registry-extension.ts";
import { createSubagentExtension } from "./subagent-extension.ts";
import type { ResolvedTool } from "./tools.ts";

/**
 * Graceful interrupt (issue #36). The runner sends SIGUSR2 to stop the
 * current turn WITHOUT killing the process: session.abort() settles the
 * agent loop (partial output and the session transcript are persisted, tool
 * children are aborted via their signals), then the worker emits an additive
 * `interrupted` JSONL event and exits 0. The runner marks the turn cancelled.
 * An interrupt that arrives before the session exists (or before the prompt
 * starts) skips the prompt entirely; one that arrives after the run already
 * completed is a no-op (the turn succeeded — too late to stop).
 */
let interruptRequested = false;
let activeSession: { abort(): Promise<void> } | null = null;
process.on("SIGUSR2", () => {
  interruptRequested = true;
  const session = activeSession;
  if (session) void session.abort().catch(() => undefined);
});

interface WorkerRequest {
  prompt: string;
  model?: string | null;
  sessionId?: string | null;
  thinkingLevel?: string | null;
  /** OpenRouter key from the runner's stdin request (never in the exec env). */
  apiKey?: string | null;
  /** Tool set composed by the runner at spawn (Phase 2). */
  tools?: ResolvedTool[];
  /** Uploaded images for this turn (base64 + MIME), delivered via stdin. */
  images?: Array<{ data: string; mimeType: string }>;
  /** Bound credential/config env by tool id, delivered via stdin (never exec env). */
  toolCredentials?: ToolCredentials;
  /** Post-run workspace secret-scan mode (service env forwarded over stdin). */
  credentialWorkspaceScan?: "warn" | "off";
  /** Loopback isidore base URL for the declarative approval gate (stdin). */
  serviceUrl?: string | null;
  /** Task capability token, delivered via stdin (never the exec env). */
  taskToken?: string | null;
  /** Task origin, delivered via stdin (never the exec env). */
  taskOrigin?: string | null;
  /** Additional system-prompt sections (category prompt_append). */
  appendSystemPrompt?: string[];
  /** Selected task category id (for the additive category JSONL event). */
  category?: string | null;
}

/** Mirror the CLI's JSON-mode transformation: strip cumulative snapshots. */
function toJsonEvent(event: AgentSessionEvent): unknown {
  if (event.type !== "message_update") return event;
  const message = event.message;
  if (message.role !== "assistant") {
    throw new Error("message_update message is not an assistant message");
  }
  const ame = event.assistantMessageEvent as {
    type: string;
    contentIndex?: number;
    partial?: { content?: Array<{ type?: string; id?: string; name?: string }> };
    [key: string]: unknown;
  };
  let jsonAme: unknown;
  if (ame.type === "toolcall_start") {
    const toolCall = ame.partial?.content?.[ame.contentIndex ?? 0];
    if (toolCall?.type !== "toolCall") {
      throw new Error(`toolcall_start content at index ${ame.contentIndex} is not a tool call`);
    }
    const { partial: _partial, ...deltaEvent } = ame;
    jsonAme = { ...deltaEvent, id: toolCall.id, toolName: toolCall.name };
  } else if (ame && "partial" in ame) {
    const { partial: _partial, ...deltaEvent } = ame;
    jsonAme = deltaEvent;
  } else {
    jsonAme = ame;
  }
  return { type: "message_update", usage: (message as { usage?: unknown }).usage, assistantMessageEvent: jsonAme };
}

async function readRequest(): Promise<WorkerRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) throw new Error("empty request on stdin");
  return JSON.parse(text) as WorkerRequest;
}

/** Error text plus Pi's `cause` chain (synchronization failures hide the real
 * error there, e.g. an EACCES from the Landlock sandbox). stderr is persisted
 * as the task error by the runner. */
function describeError(error: unknown): string {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  const causes: string[] = [];
  let current: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
    if (current instanceof Error) {
      causes.push(current.message || current.name);
      current = current.cause;
    } else {
      causes.push(String(current));
      break;
    }
  }
  return causes.length > 0 ? `${text}\nCaused by: ${causes.join(": ")}` : text;
}

async function main(): Promise<number> {
  // Node 22 fetch aborts response-header waits after 300s; approvals may wait
  // up to MAX_APPROVAL_TIMEOUT_S (600s). Install a longer-timeout dispatcher
  // BEFORE any tool/MCP client is constructed.
  configureWorkerHttpDispatcher();
  const request = await readRequest();
  if (request.category) {
    // Additive JSONL event: report the category selected by the runner.
    process.stdout.write(`${JSON.stringify({ type: "category", id: request.category })}\n`);
  }
  const cwd = process.cwd();
  const agentDir = getAgentDir();
  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;

  // No on-disk credential store: tasks must never read (or create) an
  // auth.json. The API key arrives via the stdin request and is moved into
  // the runtime's in-memory credential overlay below.
  const modelRuntime = await ModelRuntime.create({
    credentials: {
      read: async () => undefined,
      list: async () => [],
      modify: async (_providerId, fn) => fn(undefined),
      delete: async () => {},
    },
    modelsPath: join(agentDir, "models.json"),
  });

  // The key travels in the stdin request, NOT the exec environment, so it is
  // absent from this process's /proc/self/environ (which reflects exec-time
  // env and is readable by in-worker tools). The env fallback is for direct /
  // dev invocation only. Capture the key into the ModelRuntime, then remove
  // any env copy BEFORE any tool or extension runs. Bash children are scrubbed
  // again via spawnHook (defense in depth). The task token/origin also arrive
  // via stdin now and are injected as literals into trusted MCP configs, so no
  // env copy is kept for Pi to expand.
  const openrouterKey = request.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (openrouterKey) {
    await modelRuntime.setRuntimeApiKey("openrouter", openrouterKey);
  }
  delete process.env.OPENROUTER_API_KEY;
  // Defense in depth for direct/dev invocation: the runner no longer sets
  // these, and nothing expands them now that trusted configs carry literals.
  delete process.env.ISIDORE_TASK_TOKEN;
  delete process.env.ISIDORE_TASK_ORIGIN;

  let model: ReturnType<typeof resolveCliModel>["model"];
  let thinkingLevel: ReturnType<typeof resolveCliModel>["thinkingLevel"];
  if (request.model) {
    const resolved = resolveCliModel({ cliModel: request.model, modelRuntime });
    if (resolved.error) throw new Error(resolved.error);
    model = resolved.model;
    thinkingLevel = resolved.thinkingLevel;
  }
  if (request.thinkingLevel) {
    thinkingLevel = request.thinkingLevel as typeof thinkingLevel;
  }

  // The CLI loads codemode, tool_search, and MCP as built-in extensions; the
  // SDK does not. Add them so MCP servers (browser + scheduler) still work.
  // The inline bash override re-registers the built-in bash tool with a
  // spawnHook that scrubs secrets from every command's environment.
  //
  // MCP servers come ONLY from the registry extension's pi.registerMcpServer
  // calls (Phase 2): loadConfig is overridden so neither the shared agent-dir
  // mcp.json nor a task-written <workspace>/.pi/mcp.json can shadow or add
  // servers. Human-authored extension tools (kind extension with an entry and
  // a tool-cache copy) load as regular extension modules.
  const tools = request.tools ?? [];
  // When the runner supplied a composed tool set, a category filter may have
  // removed built-in extensions; do not load codemode/tool_search unless they
  // survived in request.tools. When request.tools is absent (direct/dev
  // invocation) keep the legacy behaviour and load both.
  const toolsProvided = Array.isArray(request.tools);
  const hasResolvedTool = (name: string): boolean =>
    tools.some(
      (tool) =>
        tool.manifest.name === name ||
        tool.manifest.id === name ||
        tool.manifest.id === `builtin:${name}`,
    );
  const codemodeEnabled = !toolsProvided || hasResolvedTool("codemode");
  const toolSearchEnabled = !toolsProvided || hasResolvedTool("tool_search");
  // Optional sub-agent extension: present (and active) only when a human
  // enabled it through the web UI; disabled by default. Its factory shares
  // this worker's ModelRuntime so child sessions reuse the in-memory key
  // without exposing it to env or spawning a nested `pi` CLI.
  const subagentEnabled = tools.some(
    (tool) =>
      tool.manifest.id === "builtin:subagent" &&
      tool.manifest.kind === "extension" &&
      tool.manifest.status === "active",
  );
  // Defense in depth: only HUMAN-authored extension modules are loaded, on
  // top of validateToolInput's human-only gating at authoring time. The
  // builtin:subagent manifest has no extension.entry and is loaded via its
  // inline factory, never through additionalExtensionPaths.
  const additionalExtensionPaths = tools
    .filter(
      (tool) =>
        tool.manifest.kind === "extension" &&
        tool.manifest.status === "active" &&
        tool.manifest.provenance.origin === "human" &&
        tool.manifest.extension?.entry &&
        tool.cachePath &&
        existsSync(join(tool.cachePath, tool.manifest.extension.entry)),
    )
    .map((tool) => join(tool.cachePath!, tool.manifest.extension!.entry));
  // Phase 0 finding (codemode isolation), verified against the installed
  // @earendil-works/pi-coding-agent 1.5.0 (the version this lockfile pins);
  // the 1.7.0 global CLI install was checked too and agrees.
  // createCodemodeExtension() does NOT evaluate agent-authored JS in this
  // worker's main Node/V8 env, and does NOT spawn an OS process either. Each
  // script runs in a dedicated node:worker_threads Worker hosting a QuickJS
  // WebAssembly VM — a separate interpreter from V8, with no `process` global,
  // no Node builtins and no shared memory except an explicit postMessage
  // bridge. A fresh worker + VM is created per execution and terminated after.
  // Witnesses: dist/extensions/codemode/index.js (registers only the tool),
  // dist/extensions/codemode/execute.js (pi-codemode CodemodeSandbox; its
  // CODEMODE_MEMORY_LIMIT_BYTES comment notes "the worker shares pi's process",
  // the 256 MB cap existing because the worker lives in this OS process's
  // wasm32 address space), @earendil-works/pi-codemode/dist/runtime/host.js
  // (imports node:worker_threads Worker, NOT child_process), and
  // dist/runtime/vm.js (never references process.env or a Node builtin).
  // Design impact: codemode cannot read process.env (OPENROUTER_API_KEY,
  // ISIDORE_TASK_TOKEN/ORIGIN), which closes the ${VAR}-MCP-header exfiltration
  // path — MCP credentials must still go through the service-side proxy
  // (docs/briefs/tool-plan.md section 1.3.2). Isolation is thread + VM level,
  // not OS-process level, so it is defense in depth, not the security boundary.
  const credentialWarning = (warning: CredentialWarning): void => {
    // Additive JSONL record; the runner turns it into a task warning + audit.
    process.stdout.write(`${JSON.stringify({ type: "credential_warning", ...warning })}\n`);
  };
  // Additive JSONL record: the runner pauses ISIDORE_TASK_TIMEOUT while an
  // approval is pending, so a slow human never destroys in-flight work.
  const approvalWait = (event: ApprovalWaitEvent): void => {
    process.stdout.write(`${JSON.stringify({ type: "approval_wait", ...event })}\n`);
  };

  // A conversation keeps one session per workspace, keyed by the root task id.
  // Create it before loading extensions so subagents can persist their raw
  // transcripts and usage into this parent session while tools are running.
  let sessionManager: SessionManager;
  if (request.sessionId) {
    const existing = SessionManager.findById(cwd, request.sessionId, sessionDir);
    sessionManager = existing
      ? SessionManager.open(existing, sessionDir)
      : SessionManager.create(cwd, sessionDir, { id: request.sessionId });
  } else {
    sessionManager = SessionManager.create(cwd, sessionDir);
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    additionalExtensionPaths,
    appendSystemPrompt: request.appendSystemPrompt,
    extensionFactories: [
      ...(codemodeEnabled ? [createCodemodeExtension()] : []),
      ...(toolSearchEnabled ? [createToolSearchExtension()] : []),
      createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
      (pi) => {
        pi.registerTool(
          createBashToolDefinition(cwd, {
            spawnHook: (ctx) => ({ ...ctx, env: scrubEnv(ctx.env) }),
          }),
        );
      },
      ...(subagentEnabled
        ? [createSubagentExtension({ modelRuntime, defaultModel: model, defaultThinkingLevel: thinkingLevel, cwd, agentDir, parentSessionManager: sessionManager })]
        : []),
      createRegistryExtension({
        tools,
        cwd,
        toolCredentials: request.toolCredentials ?? {},
        onCredentialWarning: credentialWarning,
        workspaceScan: request.credentialWorkspaceScan ?? "warn",
        // Declarative approval gate: loopback URL + capability token over
        // stdin. Trusted builtin/proxy MCP headers receive the literal token.
        serviceUrl: request.serviceUrl ?? null,
        taskToken: request.taskToken ?? null,
        taskOrigin: request.taskOrigin ?? null,
        onApprovalWait: approvalWait,
      }),
    ],
  });
  await resourceLoader.reload();

  const settingsManager = SettingsManager.create(cwd, agentDir);

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel,
    resourceLoader,
    settingsManager,
    sessionManager,
  });

  activeSession = session;
  let unsubscribe: (() => void) | undefined;
  let exitCode = 0;
  let promptStarted = false;

  try {
    const header = session.sessionManager.getHeader();
    if (header) process.stdout.write(`${JSON.stringify(header)}\n`);
    unsubscribe = session.subscribe((event) => {
      process.stdout.write(`${JSON.stringify(toJsonEvent(event))}\n`);
    });

    await session.bindExtensions({});

    // Pi restores the transcript's loadout when the session is created. A tool
    // removed by an earlier, narrower turn is therefore still inactive even
    // though this turn registered it again. Re-assert the runner-composed set
    // after extensions have bound. Unknown names are ignored by Pi, so tools
    // filtered out of this turn (and thus never registered) stay inactive;
    // asynchronously registered MCP tools keep their existing restoration.
    if (toolsProvided) {
      const requestedToolNames = tools.flatMap((tool) =>
        tool.manifest.status === "active" && tool.manifest.kind !== "mcp" ? [tool.manifest.name] : [],
      );
      session.setActiveToolsByName([...new Set([...session.getActiveToolNames(), ...requestedToolNames])]);
    }

    if (!interruptRequested) {
      const images =
        Array.isArray(request.images) && request.images.length > 0
          ? request.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))
          : undefined;
      if (images) {
        const activeModel = session.model ?? model;
        if (!activeModel || !Array.isArray(activeModel.input) || !activeModel.input.includes("image")) {
          throw new Error(
            `Model ${activeModel?.id ?? request.model ?? "(default)"} does not support image inputs`,
          );
        }
      }

      promptStarted = true;
      await session.prompt(request.prompt, images ? { images } : undefined);
    }

    const messages = session.state.messages;
    const last = messages[messages.length - 1];
    const aborted = last?.role === "assistant" && last.stopReason === "aborted";
    if (interruptRequested && (!promptStarted || aborted)) {
      // Deliberate stop: clean exit, no stderr. The runner turns this event
      // into status "cancelled" while keeping the streamed partial output.
      process.stdout.write(`${JSON.stringify({ type: "interrupted" })}\n`);
    } else if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
      process.stderr.write(`${last.errorMessage || `Request ${last.stopReason}`}\n`);
      exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    exitCode = 1;
  } finally {
    activeSession = null;
    unsubscribe?.();
    try {
      session.dispose();
    } catch {
      // ignore disposal errors
    }
  }

  return exitCode;
}

// Diagnostics must not corrupt the JSONL stream on stdout.
console.log = (...args: unknown[]) => {
  console.error(...args);
};

process.on("uncaughtException", (error) => {
  process.stderr.write(`${describeError(error)}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`${describeError(reason)}\n`);
  process.exit(1);
});

const flush = (): Promise<void> => new Promise((resolve) => process.stdout.write("", () => resolve()));

main().then(
  async (code) => {
    await flush();
    process.exitCode = code;
    setTimeout(() => process.exit(code), 1000).unref();
  },
  async (error) => {
    process.stderr.write(`${describeError(error)}\n`);
    await flush();
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 1000).unref();
  },
);
