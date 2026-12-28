import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { filterTools, findCategory, normalizeCategoriesProvider, type CategoriesConfig, type CategoriesProvider, type CategorySource } from "./categories.ts";
import { buildHistoryExcerpt, classifyTurn, type HistoryTurn } from "./classifier.ts";
import type { CollectionRegistry } from "./collections.ts";
import type { CredentialStore, ToolCredentialValue, ToolCredentials } from "./credentials.ts";
import { MAX_APPROVAL_TIMEOUT_S, type ApprovalStore } from "./approvals.ts";
import type { ModelCapabilities } from "./model-capabilities.ts";
import { createTask, isDone, rootId, type Task, type TaskStore, utcnow } from "./store.ts";
import { stageToolCache } from "./tool-cache.ts";
import { TokenRegistry } from "./tokens.ts";
import { builtinManifests, type ResolvedTool, type ToolManifest, type ToolRegistry } from "./tools.ts";
import { materializeFileUploads, uploadPath, type AttachedFile } from "./uploads.ts";
import { MAX_EVENT_TEXT } from "./limits.ts";

/** Input to the category classifier (structural compatibility with classifier.ts). */
export interface ClassifierInput {
  prompt: string;
  history: HistoryTurn[];
  currentCategory: string | null;
  categories: CategoriesConfig;
  apiKey: string | null;
  imageCount: number;
}

/** Result of classifying one turn; a fallback carries `warning` and source "default". */
export interface ClassifierResult {
  category: string;
  confidence: number;
  source?: string;
  warning?: string;
}

export type ClassifierFn = (input: ClassifierInput) => Promise<ClassifierResult>;

export interface RunnerOptions {
  store: TaskStore;
  workspaceRoot: string;
  workerScript: string;
  workerBin: string;
  maxWorkers: number;
  timeout: number | null;
  model: string | null;
  mode: "print" | "json";
  baseEnv?: NodeJS.ProcessEnv;
  onChange?: (task: Task) => void | Promise<void>;
  /** Per-task capability tokens; minted at spawn, revoked at finalise (Worker A). */
  tokens?: TokenRegistry;
  /** Landlock launcher binary; missing => fail closed unless unsafeNoSandbox (Worker A). */
  sandboxBin?: string | null;
  /** Run workers without the launcher; logged loudly (Worker A). */
  unsafeNoSandbox?: boolean;
  /** Shared Pi agent dir; defaults to baseEnv.PI_CODING_AGENT_DIR ?? "/state/pi" (Worker A). */
  agentDir?: string;
  /** Tool registry; when set, execute() composes the task's tools at spawn (Phase 2). */
  registry?: ToolRegistry;
  /**
   * Root of the per-conversation read-only tool cache. Defaults to
   * <ISIDORE_STATE ?? /state>/tool-cache (config.ts toolCacheDir semantics);
   * createApp passes toolCacheDir(settings) explicitly. Injectable for tests.
   */
  toolCacheRoot?: string;
  /**
   * Tools authoring MCP URL (settings.toolsUrl / ISIDORE_TOOLS_URL) for the
   * no-registry builtin fallback; with a registry configured the URL comes
   * from the registry's env/port instead.
   */
  toolsUrl?: string | null;
  /** Root of the service-only upload store; defaults to <ISIDORE_STATE ?? /state>/uploads. */
  uploadsRoot?: string;
  /**
   * Credential/config store (Phase 1). When set, execute() resolves each
   * command tool's binding fail-closed and ships the values to the worker over
   * stdin; without it no credentials are injected.
   */
  credentials?: CredentialStore;
  /** Collection registry; used to resolve collection-level credential_defaults. */
  collections?: CollectionRegistry;
  /**
   * Loopback base URL of this app (e.g. `http://127.0.0.1:8920`) for the MCP
   * credential proxy (Phase 1b). When set, a bound MCP tool's `mcp.url` is
   * rewritten at resolve time to `${base}/mcp/proxy/<toolId>`. Null disables
   * rewriting (no credentials are shipped to MCP tools either way).
   */
  mcpProxyBaseUrl?: string | null;
  /**
   * Out-of-band approval store (Phase 2). Used to abort a task's pending
   * approvals when the task is cancelled or finishes, so a blocked worker
   * never holds its slot until the approval timeout.
   */
  approvals?: ApprovalStore | null;
  /**
   * Grace period (ms) for a graceful interrupt (issue #36) before falling
   * back to a hard cancel. The worker traps SIGUSR2 and aborts the agent
   * loop; a wedged worker (or one without the handler) is killed after this
   * budget. Defaults to 15s; injectable for tests.
   */
  interruptGraceMs?: number;
  /** Categories config (static) or live provider (web-UI editor); null/undefined disables category dispatch. */
  categories?: CategoriesConfig | null | CategoriesProvider;
  /** Classifier implementation; defaults to classifier.ts classifyTurn. */
  classifier?: ClassifierFn;
  /** Model vision capability source; when set, image turns fail closed if unknown/unsupported. */
  capabilities?: ModelCapabilities;
}

export interface WorkerImage {
  data: string;
  mimeType: string;
}

/**
 * Annotate the prompt with the workspace paths of file attachments (kind
 * "file" uploads). The files themselves are copied into <workspace>/uploads/
 * by materializeFileUploads BEFORE spawn; this note is how the agent learns
 * they exist. Only the worker request carries the annotation — task.prompt
 * (and the UI) keep the user's original text.
 */
export function withAttachedFilesNote(prompt: string, files: readonly AttachedFile[]): string {
  if (files.length === 0) return prompt;
  const lines = files.map((file) => `- ${file.path} (${file.content_type}, ${file.size} bytes)`);
  return (
    `${prompt}\n\n[isidore: the user attached ${files.length} file${files.length === 1 ? "" : "s"} to this message; ` +
    `${files.length === 1 ? "it is" : "they are"} saved in your working directory:\n${lines.join("\n")}]`
  );
}

export interface WorkerRequest {
  prompt: string;
  model: string | null;
  sessionId: string;
  /** Explicit thinking level override from the selected category. */
  thinkingLevel?: string | null;
  /** Extra system-prompt sections (category prompt_append). */
  appendSystemPrompt?: string[];
  /** Selected category id, for the additive `category` JSONL event. */
  category?: string | null;
  /**
   * OpenRouter key, delivered via stdin instead of the exec environment:
   * /proc/self/environ reflects the EXEC-time env, so a key passed in env
   * would stay readable by in-worker tools even after the worker deletes it
   * from process.env. Additive field; the JSONL output contract is untouched.
   */
  apiKey?: string | null;
  /** Resolved tool set composed at spawn (Phase 2); additive, JSONL untouched. */
  tools?: ResolvedTool[];
  /** Uploaded images for this turn, base64-encoded via stdin; never on disk in workspace. */
  images?: WorkerImage[];
  /**
   * Bound credential/config env, keyed by tool id then env name, delivered via
   * stdin (never the exec env). Additive; the JSONL output contract is
   * untouched. A stale/removed/unbound tool simply has no entry.
   */
  toolCredentials?: ToolCredentials;
  /** Post-run workspace secret-scan mode; service reads ISIDORE_CREDENTIAL_WORKSPACE_SCAN. */
  credentialWorkspaceScan?: "warn" | "off";
  /**
   * Loopback base URL of the isidore app, used by the worker's declarative
   * approval gate to create/wait on an approval. Additive; null disables the
   * gate (a tool declaring requires_approval then fails closed).
   */
  serviceUrl?: string | null;
  taskToken?: string | null;
  taskOrigin?: string | null;
}

export interface WorkerRequestExtras {
  thinkingLevel?: string | null;
  appendSystemPrompt?: string[];
  category?: string | null;
}

export function buildWorkerRequest(
  task: Task,
  model: string | null,
  apiKey: string | null = null,
  tools?: ResolvedTool[],
  images?: WorkerImage[],
  toolCredentials?: ToolCredentials,
  credentialWorkspaceScan?: "warn" | "off",
  serviceUrl?: string | null,
  taskToken?: string | null,
  taskOrigin?: string | null,
  thinkingLevelOrExtras?: string | null | WorkerRequestExtras,
  appendSystemPrompt?: string[],
  category?: string | null,
): WorkerRequest {
  const extras: WorkerRequestExtras =
    thinkingLevelOrExtras !== null &&
    typeof thinkingLevelOrExtras === "object"
      ? thinkingLevelOrExtras
      : {
          ...(thinkingLevelOrExtras !== undefined ? { thinkingLevel: thinkingLevelOrExtras } : {}),
          ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
          ...(category !== undefined ? { category } : {}),
        };
  return {
    prompt: task.prompt,
    model: task.model ?? model,
    sessionId: rootId(task),
    apiKey,
    ...(tools ? { tools } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(toolCredentials && Object.keys(toolCredentials).length > 0 ? { toolCredentials } : {}),
    ...(credentialWorkspaceScan ? { credentialWorkspaceScan } : {}),
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(taskToken ? { taskToken } : {}),
    ...(taskOrigin ? { taskOrigin } : {}),
    ...(extras.thinkingLevel !== undefined ? { thinkingLevel: extras.thinkingLevel } : {}),
    ...(extras.appendSystemPrompt !== undefined ? { appendSystemPrompt: extras.appendSystemPrompt } : {}),
    ...(extras.category !== undefined ? { category: extras.category } : {}),
  };
}

/**
 * Landlock allow-list for a task worker (deny everything else).
 *
 * `agentDirTargets` are the resolved targets of the per-task `.pi` symlinks
 * (Landlock checks symlink targets, not the links themselves).
 *
 * /proc is deliberately NARROW, not a wholesale --ro /proc: Landlock has no
 * ptrace scope (the kernel only scopes abstract unix sockets and signals,
 * ABI 6), so a broad /proc rule would leave /proc/<other-pid>/environ and
 * /proc/<other-pid>/mem readable (same uid; Yama cannot be relied on in
 * containers, and tasks are descendants of the service, which Yama scope 1
 * would ALLOW to ptrace it). Landlock cannot deny single files under an
 * allowed hierarchy, and per-child /proc/<pid> rules cannot be added
 * statically. Instead we allow:
 *  - /proc/self: resolved to the launcher's pid dir BEFORE exec; execv keeps
 *    the pid, so the worker itself keeps full access to its own /proc files.
 *  - global, non-sensitive proc files that node/libuv/git need.
 * Cross-pid environ/mem reads are denied by Landlock itself (tested).
 *
 * DECISION (empirically verified on kernel 7.1 / ABI 9, see sandbox.test.ts
 * case 5): child processes have different pids, so their /proc/self resolves
 * outside the allow-list and reads fail. We ACCEPT this breakage because
 * real workloads still work: the node worker itself (exec keeps the pid)
 * reads /proc/self fine (memoryUsage, cmdline), git init/add/commit/status/
 * log all succeed, and bash runs normal commands (process substitution uses
 * pipe fds, not proc paths). Known residual: explicit /proc/self reads in
 * CHILDREN fail, and process.memoryUsage() in node CHILD processes throws
 * EACCES (uv_resident_set_memory). The alternative (--ro /proc wholesale)
 * would leak the service's environ to every task — unacceptable.
 */
export function buildSandboxArgs(workspace: string, agentDirTargets: string[], toolCacheDirs: string[] = []): string[] {
  const args: string[] = ["--rw", workspace];
  for (const path of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt/isidore"]) {
    args.push("--rx", path);
  }
  for (const path of [
    "/proc/self",
    "/proc/meminfo",
    "/proc/cpuinfo",
    "/proc/stat",
    "/proc/version",
    "/proc/uptime",
    "/proc/loadavg",
    "/proc/filesystems",
    "/proc/mounts",
    "/proc/sys",
    "/sys",
  ]) {
    args.push("--ro", path);
  }
  for (const target of agentDirTargets) args.push("--ro", target);
  // Per-conversation tool-cache copies (Phase 2): read + execute, NO write.
  // The copies are service-written and immutable to the task, so execute is
  // security-neutral (the workspace is already rw+exec) and lets command
  // tools run shebang scripts directly. /state/tools itself is NEVER listed:
  // the registry stays service-only, workers read the cache.
  for (const path of toolCacheDirs) args.push("--rx", path);
  for (const path of ["/dev/null", "/dev/urandom", "/dev/zero", "/dev/tty"]) {
    args.push("--rw", path);
  }
  return args;
}

/** Shared agent-dir entries a task must never see (secrets, other sessions, state). */
const AGENT_DIR_DENYLIST = new Set(["auth.json", "sessions", "web-search-cache", ".seed", "tmp", "mcp.json"]);
/**
 * Small config files copied per task (writable); everything else is symlinked
 * read-only.
 *
 * models-store.json must be a copy, not a symlink: Pi >= 1.5.2 locks the
 * resolved store file (proper-lockfile no longer gets `realpath: false`), so a
 * symlink makes the runtime create `<shared>/models-store.json.lock` next to
 * the read-only target. Landlock denies that, which aborts setRuntimeApiKey.
 */
const AGENT_DIR_COPIES = new Set(["models.json", "models-store.json", "mcp.json", "settings.json"]);

/**
 * Build the per-task agent dir `<workspace>/.pi` from the shared Pi dir.
 * Returns the symlink TARGETS (under the shared dir) for the Landlock --ro
 * rules. Idempotent: copies are refreshed and symlinks re-pointed on every
 * call, so followups pick up shared-config changes.
 */
export function prepareAgentDir(workspace: string, sharedAgentDir: string): string[] {
  const dir = join(workspace, ".pi");
  mkdirSync(dir, { recursive: true });
  // MCP servers are registered per worker by the registry extension (Phase 2);
  // a shared mcp.json is neither copied nor linked. Drop stale per-task copies
  // left over from earlier spawns so they cannot shadow builtin servers.
  rmSync(join(dir, "mcp.json"), { force: true });
  // Pi writes search results here at runtime; give each task its own.
  mkdirSync(join(dir, "web-search-cache"), { recursive: true });
  const targets: string[] = [];
  let entries;
  try {
    entries = readdirSync(sharedAgentDir, { withFileTypes: true });
  } catch {
    return targets; // no shared dir (bare dev setup): nothing to link
  }
  for (const entry of entries) {
    const name = entry.name;
    if (AGENT_DIR_DENYLIST.has(name) || name.endsWith(".lock")) continue;
    const source = join(sharedAgentDir, name);
    const dest = join(dir, name);
    if (AGENT_DIR_COPIES.has(name)) {
      if (entry.isFile()) {
        // Replace any previous entry, including a symlink left by an older
        // workspace, so a copy never writes through a link into the shared dir.
        rmSync(dest, { recursive: true, force: true });
        copyFileSync(source, dest);
      }
      continue;
    }
    // Symlink everything else (npm/, extensions/, themes/, ...). Refresh on
    // followups: replace whatever is there (except a correct existing link).
    // The target always needs a --ro rule, even when the link already exists.
    targets.push(source);
    try {
      if (realpathSync(dest) === realpathSync(source)) continue;
    } catch {
      // dest or source missing: fall through and (re)create the link
    }
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(source, dest);
  }
  return targets;
}

/** Flatten a Pi message `content` value into plain text. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && (block as { type?: string }).type === "text"
        ? String((block as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
}

function stringifyArgs(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value ?? "");
  } catch {
    return String(value);
  }
}

/** Extract streamed assistant text from a JSON-mode record. */
export function summariseEvent(record: Record<string, unknown>): string | null {
  if (record.type !== "message_update") return null;
  const event = (record.assistantMessageEvent ?? {}) as Record<string, unknown>;
  return event.type === "text_delta" ? ((event.delta as string) ?? null) : null;
}

/**
 * All descendant pids of `pid` (children, grandchildren, ...) via
 * /proc/<p>/task/<p>/children. The service runs UNSANDBOXED, so it can walk
 * /proc even though workers cannot. Linux-only: where the file is missing
 * (non-Linux, or a process that exited mid-walk) the read is skipped and the
 * caller falls back to the plain group kill. The visited set bounds the walk
 * even if pids are recycled underneath us.
 */
function descendants(pid: number): number[] {
  const seen = new Set<number>();
  const stack = [pid];
  const found: number[] = [];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    let children: number[];
    try {
      children = readFileSync(`/proc/${current}/task/${current}/children`, "utf8")
        .split(/\s+/)
        .map((entry) => Number.parseInt(entry, 10))
        .filter((child) => Number.isInteger(child) && child > 0 && !seen.has(child));
    } catch {
      continue; // unreadable (exited mid-walk or no /proc): skip this branch
    }
    for (const child of children) {
      seen.add(child);
      found.push(child);
      stack.push(child);
    }
  }
  return found;
}

function kill(proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  // Command tools spawn detached (their OWN process groups), so killing the
  // worker's group alone leaves them — and any daemonized grandchildren —
  // alive. The service is unsandboxed and can read /proc: enumerate the whole
  // tree FIRST, while the worker is still alive (once it dies its children
  // reparent to pid 1 and the /proc tree link is lost), then kill the worker
  // group, then sweep every collected pid individually plus any detached
  // group it leads. On non-Linux descendants() is [] and this degrades to the
  // original group kill.
  const tree = descendants(proc.pid);
  try {
    // The worker is a process-group leader (detached), so this kills its group.
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ESRCH/EINVAL/EPERM: already gone or unreachable
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // not a group leader / already gone
    }
  }
}

/**
 * One tool's fail-closed credential grant after resolution. For a direct
 * per-tool binding this mirrors the stored `CredentialBinding`; for a
 * collection-sourced grant it carries the MEMBER pin (`version` +
 * `source_sha256`) plus the collection id/revision for the audit trail, so the
 * worker's existing re-check and the stale-drop audit keep working unchanged.
 * `env` maps env name -> credential key (never values).
 */
interface ResolvedBinding {
  version: number;
  source_sha256: string;
  env: Record<string, string>;
  collection_id?: string;
  collection_revision?: number;
}

/** Queue, run and cancel isolated worker tasks. */
export class Runner {
  private readonly store: TaskStore;
  private readonly workspaceRoot: string;
  private readonly workerScript: string;
  private readonly workerBin: string;
  private readonly maxWorkers: number;
  private readonly timeout: number | null;
  private readonly model: string | null;
  private readonly mode: "print" | "json";
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onChange?: (task: Task) => void | Promise<void>;
  private readonly tokens: TokenRegistry;
  private readonly sandboxBin: string | null;
  private readonly unsafeNoSandbox: boolean;
  private readonly agentDir: string;
  private readonly registry: ToolRegistry | null;
  private readonly toolCacheRoot: string;
  private readonly toolsUrl: string | null;
  private readonly uploadsRoot: string;
  private readonly credentials: CredentialStore | null;
  private readonly collections: CollectionRegistry | null;
  private readonly mcpProxyBaseUrl: string | null;
  private readonly approvals: ApprovalStore | null;
  private readonly interruptGraceMs: number;
  private readonly categories: CategoriesProvider;
  private readonly classifier: ClassifierFn;
  private readonly capabilities: ModelCapabilities | null;
  private readonly procs = new Map<string, ChildProcess>();
  /** Tasks with an interrupt in flight (SIGUSR2 sent, worker settling). */
  private readonly interrupts = new Set<string>();
  private readonly interruptTimers = new Map<string, NodeJS.Timeout>();
  private readonly jobs = new Set<Promise<void>>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private closing = false;

  constructor(options: RunnerOptions) {
    this.store = options.store;
    this.workspaceRoot = options.workspaceRoot;
    this.workerScript = options.workerScript;
    this.workerBin = options.workerBin;
    this.maxWorkers = Math.max(1, options.maxWorkers);
    this.timeout = options.timeout;
    this.model = options.model;
    this.mode = options.mode;
    this.baseEnv = options.baseEnv ?? process.env;
    this.onChange = options.onChange;
    this.tokens = options.tokens ?? new TokenRegistry();
    this.sandboxBin = options.sandboxBin ?? null;
    this.unsafeNoSandbox = options.unsafeNoSandbox ?? false;
    this.agentDir = options.agentDir ?? this.baseEnv.PI_CODING_AGENT_DIR ?? "/state/pi";
    this.registry = options.registry ?? null;
    this.toolCacheRoot = options.toolCacheRoot ?? join(this.baseEnv.ISIDORE_STATE ?? "/state", "tool-cache");
    this.toolsUrl = options.toolsUrl ?? this.baseEnv.ISIDORE_TOOLS_URL ?? null;
    this.uploadsRoot = options.uploadsRoot ?? join(this.baseEnv.ISIDORE_STATE ?? "/state", "uploads");
    this.credentials = options.credentials ?? null;
    this.collections = options.collections ?? null;
    this.mcpProxyBaseUrl = options.mcpProxyBaseUrl ?? null;
    this.approvals = options.approvals ?? null;
    this.interruptGraceMs = options.interruptGraceMs ?? 15_000;
    this.categories = normalizeCategoriesProvider(options.categories);
    this.classifier = options.classifier ?? (classifyTurn as unknown as ClassifierFn);
    this.capabilities = options.capabilities ?? null;
    this.sweepToolCacheStaging();
    if (this.unsafeNoSandbox) {
      console.error("======================================================================");
      console.error("isidore: ISIDORE_UNSAFE_NO_SANDBOX=1 — workers run WITHOUT the");
      console.error("isidore: Landlock launcher. Tasks can read/write the whole state");
      console.error("isidore: dir, secrets and other tasks' data. NEVER use in production.");
      console.error("======================================================================");
    } else if (!this.sandboxBin || !existsSync(this.sandboxBin)) {
      console.error(
        `isidore: sandbox binary ${this.sandboxBin ?? "(unset)"} not found — tasks will FAIL CLOSED until it exists (or ISIDORE_UNSAFE_NO_SANDBOX=1).`,
      );
    }
  }

  /**
   * Sweep crash-orphaned .tmp-* staging dirs in the tool-cache (a crash between
   * mkdir and rename in stageToolCache). Scoped to the cache's staging layout
   * <toolCacheRoot>/<rootId>/<toolId>/.tmp-*; immutable version dirs are never
   * touched. One cheap pass at startup so orphans neither accumulate nor trip
   * the --rx cache rule.
   */
  private sweepToolCacheStaging(): void {
    let conversations: string[];
    try {
      conversations = readdirSync(this.toolCacheRoot);
    } catch {
      return; // no cache root yet: nothing to sweep
    }
    for (const conversation of conversations) {
      const conversationDir = join(this.toolCacheRoot, conversation);
      let toolIds: string[];
      try {
        toolIds = readdirSync(conversationDir);
      } catch {
        continue;
      }
      for (const toolId of toolIds) {
        const toolDir = join(conversationDir, toolId);
        let entries: string[];
        try {
          entries = readdirSync(toolDir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.startsWith(".tmp-")) rmSync(join(toolDir, entry), { recursive: true, force: true });
        }
      }
    }
  }

  submit(task: Task): Task {
    this.store.add(task);
    this.notify(task);
    const job = this.run(task);
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job));
    return task;
  }

  create(prompt: string, overrides: Partial<Task> = {}): Task {
    return this.submit(createTask(prompt, overrides));
  }

  cancel(id: string): boolean {
    const task = this.store.get(id);
    if (!task || isDone(task)) return false;
    task.status = "cancelled";
    task.finished_at = utcnow();
    this.store.update(task);
    this.notify(task);
    // A hard cancel supersedes any interrupt in flight.
    this.clearInterrupt(id);
    // Release a worker blocked in waitForDecision BEFORE killing it: the wait
    // resolves as "cancelled" instead of lingering until the approval timeout.
    this.approvals?.cancelForTask(id, "task cancelled");
    const proc = this.procs.get(id);
    if (proc && proc.exitCode === null && proc.signalCode === null) kill(proc);
    return true;
  }

  /**
   * Gracefully stop a RUNNING turn (issue #36): SIGUSR2 makes the worker
   * abort the agent loop, persist the partial output/session and exit
   * cleanly (the turn ends "cancelled", exit 0, and the conversation can
   * continue with a follow-up). Pending approvals are released first so a
   * worker blocked in waitForDecision settles immediately. A worker that
   * does not finish within interruptGraceMs is hard-cancelled (whole tree).
   * Returns false unless the task is running with a live worker — queued
   * tasks have nothing to interrupt (use cancel).
   */
  interrupt(id: string): boolean {
    const task = this.store.get(id);
    if (!task || task.status !== "running") return false;
    const proc = this.procs.get(id);
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return false;
    this.approvals?.cancelForTask(id, "task interrupted");
    try {
      // Signal the worker only (never the group): its tool children are
      // aborted through the SDK's abort signals, not by stray signals.
      proc.kill("SIGUSR2");
    } catch {
      return false;
    }
    this.interrupts.add(id);
    const previous = this.interruptTimers.get(id);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.interruptTimers.delete(id);
      if (!isDone(task)) this.cancel(id);
    }, this.interruptGraceMs);
    timer.unref();
    this.interruptTimers.set(id, timer);
    return true;
  }

  private clearInterrupt(id: string): void {
    const timer = this.interruptTimers.get(id);
    if (timer) clearTimeout(timer);
    this.interruptTimers.delete(id);
    this.interrupts.delete(id);
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of [...this.procs.keys()]) this.cancel(id);
    await Promise.allSettled([...this.jobs]);
  }

  workspaceFor(task: Task): string {
    return join(this.workspaceRoot, rootId(task));
  }

  /**
   * Compose the task's tool set at spawn (Phase 2): registry resolution
   * (active globals + conversation + task tools, pinned inherited versions,
   * builtins) or just the builtins when no registry is configured.
   */
  private resolveTools(task: Task): ResolvedTool[] {
    const extensions = Array.isArray(task.extensions) ? task.extensions : [];
    const env = this.toolsUrl ? { ...this.baseEnv, ISIDORE_TOOLS_URL: this.toolsUrl } : this.baseEnv;
    if (!this.registry) {
      const builtinEnv = this.mcpProxyBaseUrl
        ? { ...env, ISIDORE_BROWSER_PROXY_URL: this.mcpProxyBaseUrl }
        : env;
      return builtinManifests(builtinEnv, undefined, { enabledExtensions: new Set(extensions) }).map((manifest) => ({
        manifest,
        cachePath: null,
      }));
    }
    // Lineage (Phase 3): admin/scheduler spawns pin the parent conversation's
    // tools at spawn time (Task.inherited_tools); resolveFor honors the pins.
    // Optional built-in extensions come from this task's own snapshot.
    const inherited = task.inherited_tools ?? undefined;
    const warnings: string[] = [];
    const resolved = this.registry.resolveFor(
      { rootId: rootId(task), taskId: task.id, inherited, extensions, env },
      warnings,
    );
    for (const warning of warnings) console.error(`isidore: tool resolution: ${warning}`);
    return resolved;
  }

  /** Post-run workspace scan mode; off only when explicitly set to "off". */
  private workspaceScanMode(): "warn" | "off" {
    return this.baseEnv.ISIDORE_CREDENTIAL_WORKSPACE_SCAN === "off" ? "off" : "warn";
  }

  /** Whether the reclassify policy wants a classifier call on this 1-based turn. */
  private shouldClassifyTurn(config: CategoriesConfig, turn: number): boolean {
    if (config.classifier.reclassify === "first-turn") return turn === 1;
    if (config.classifier.reclassify === "every-n-turns") {
      const every = Math.max(1, Math.trunc(config.classifier.n_turns || 1));
      return (turn - 1) % every === 0;
    }
    return true; // every-turn
  }

  /** Find an inherited category on a parent conversation/lineage task. */
  private findInheritedCategory(config: CategoriesConfig, parentId: string): string | null {
    let id: string | null = parentId;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent = this.store.get(id);
      if (!parent) break;
      if (parent.category && findCategory(config, parent.category)) return parent.category;
      const latest = [...this.store.thread(rootId(parent))]
        .reverse()
        .find((turn) => turn.id !== parent.id && turn.category && findCategory(config, turn.category));
      if (latest?.category && findCategory(config, latest.category)) return latest.category;
      id = parent.inherited_from;
    }
    return null;
  }

  /** Cross-conversation parent link (task.parent_id when not a same-thread followup). */
  private crossThreadParentId(task: Task): string | null {
    if (!task.parent_id) return null;
    if (task.parent_id === rootId(task)) return null;
    const parent = this.store.get(task.parent_id);
    if (!parent) return null;
    if (rootId(parent) === rootId(task)) return null;
    return parent.id;
  }

  /** Build the minimal prior-turn history passed to the classifier. */
  private buildHistory(prior: Task[], maxChars: number): HistoryTurn[] {
    const turns: HistoryTurn[] = prior.map((turn) => ({
      prompt: turn.prompt,
      output: turn.output,
      imageCount: (Array.isArray(turn.uploads) ? turn.uploads : []).filter(
        (upload) => upload.kind !== "file",
      ).length,
    }));
    // Keep the array genuinely bounded, not just the rendered excerpt: drop
    // the oldest turns until their full (untruncated) transcript fits the
    // configured character budget. Never send unbounded history to an
    // injected classifier.
    const trimmed = [...turns];
    const fullLength = (items: HistoryTurn[]): number =>
      buildHistoryExcerpt(items, Number.MAX_SAFE_INTEGER).length;
    while (trimmed.length > 0 && fullLength(trimmed) > maxChars) {
      trimmed.shift();
    }
    return trimmed;
  }

  /**
   * Category dispatch for one turn (Wave 2): user override > lineage inheritance >
   * classifier (subject to the reclassify policy and switch hysteresis) > default.
   * Persists task.category/category_source and appends fallback warnings.
   */
  private async dispatchCategory(task: Task): Promise<void> {
    const config = this.categories();
    if (!config) return;
    const valid = (id: string | null | undefined): id is string =>
      typeof id === "string" && findCategory(config, id) !== undefined;
    const persist = (category: string, source: CategorySource): void => {
      task.category = category;
      task.category_source = source;
      this.store.update(task);
      this.notify(task);
    };

    // 1. Explicit user selection is authoritative and never reclassified.
    if (task.category && task.category_source === "user") return;

    // 2. Lineage inheritance: a cross-conversation child (admin/scheduler
    //    `conversation_id` or a cross-thread parent) inherits its parent's
    //    category. Same-thread followups are NOT authoritative inherited
    //    tasks: they run the reclassify policy below.
    const lineageParentId = task.inherited_from || this.crossThreadParentId(task);
    if (valid(task.category) && task.category_source === "inherited" && lineageParentId) return;
    if (lineageParentId) {
      const inherited = this.findInheritedCategory(config, lineageParentId);
      if (inherited) {
        persist(inherited, "inherited");
        return;
      }
    }

    const prior = this.store.thread(rootId(task)).filter((entry) => entry.id !== task.id);
    const turn = prior.length + 1;
    const priorCategorized = [...prior].reverse().find((entry) => valid(entry.category));
    const currentCategory = valid(task.category)
      ? task.category
      : priorCategorized?.category && valid(priorCategorized.category)
        ? priorCategorized.category
        : null;
    const currentSource: CategorySource | null = valid(task.category)
      ? task.category_source
      : priorCategorized?.category_source ?? null;

    if (!this.shouldClassifyTurn(config, turn)) {
      if (currentCategory) persist(currentCategory, "inherited");
      else persist(config.default_category, "default");
      return;
    }

    const history = this.buildHistory(prior, config.classifier.max_context_chars);
    const imageCount = (Array.isArray(task.uploads) ? task.uploads : []).filter(
      (upload) => upload.kind !== "file",
    ).length;
    // Retaining the current category never manufactures "user" provenance:
    // explicit user selection is already handled in step 1, so any "user"
    // inherited from a prior turn becomes "inherited" here.
    const retainSource = (raw: CategorySource | null | undefined): CategorySource =>
      raw === "classifier" || raw === "default" || raw === "inherited"
        ? raw
        : raw === "user"
          ? "inherited"
          : "classifier";
    let result: ClassifierResult;
    try {
      result = await this.classifier({
        prompt: task.prompt,
        history,
        currentCategory,
        categories: config,
        apiKey: this.baseEnv.OPENROUTER_API_KEY ?? null,
        imageCount,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        category: currentCategory ?? config.default_category,
        confidence: 0,
        source: currentCategory ? retainSource(currentSource) : "default",
        warning: `classifier_error: ${message}`,
      };
    }

    const warnings: string[] = [];
    const rawCategory = result && typeof result.category === "string" ? result.category : "";
    const confidence =
      result && typeof result.confidence === "number" && Number.isFinite(result.confidence)
        ? result.confidence
        : 0;
    let suggested = rawCategory;
    // A classifier (including an injected ClassifierFn) may only produce
    // classifier/default/inherited provenance — never "user".
    let source: CategorySource =
      result?.source === "fallback"
        ? "default"
        : result?.source === "default" || result?.source === "inherited"
          ? result.source
          : "classifier";
    if (result?.warning) warnings.push(String(result.warning));
    if (!valid(suggested)) {
      const fallback = currentCategory ?? config.default_category;
      warnings.push(
        `classifier_fallback: unknown category ${JSON.stringify(rawCategory)}; using ${fallback}`,
      );
      suggested = fallback;
      source = "default";
    }

    // Hysteresis: keep the current category unless a different one clears the
    // configured switch threshold.
    let chosen = suggested;
    let chosenSource: CategorySource = source;
    if (currentCategory && suggested !== currentCategory) {
      if (confidence >= config.classifier.switch_threshold) {
        chosen = suggested;
        chosenSource = source;
      } else {
        chosen = currentCategory;
        chosenSource = retainSource(currentSource);
      }
    }
    if (source === "default" && !result?.warning) {
      warnings.push(`classifier_fallback: using ${chosen} (confidence ${confidence})`);
    }
    for (const warning of warnings) {
      task.warnings.push(warning);
      console.error(`isidore: ${warning}`);
    }
    persist(chosen, chosenSource);
  }

  /**
   * Validate one tool's human binding fail-closed (§1.2.2). A direct per-tool
   * binding is checked FIRST (backwards compatible, behavior unchanged).
   * Otherwise, when the tool belongs to a collection (`index.collection_id`),
   * the collection binding is used: its reviewed member snapshot is the
   * runtime invariant, so a newly added or updated member receives NO
   * credentials until a human re-binds, while untouched members keep working.
   * The binding's `revision` is deliberately NOT compared against the live
   * collection revision — that pin is the review-time TOCTOU guard; the
   * per-member (version, source_sha256) pins are what execution enforces.
   *
   * Any mismatch — moved version, changed source hash, tool no longer active,
   * missing referenced credential — yields a `{binding, reason}` to be dropped,
   * never a partial grant. Returns null when the tool has no binding at all.
   */
  private resolveBinding(
    manifest: ToolManifest,
  ): { binding: ResolvedBinding; values: Record<string, ToolCredentialValue> } | { binding: ResolvedBinding; reason: string; incomplete?: boolean } | null {
    if (!this.credentials) return null;
    const credentials = this.credentials;
    const index = this.registry?.getIndex(manifest.id);
    // 1. Direct per-tool binding first: identical to the pre-collections path.
    const direct = credentials.getBinding(manifest.id);
    if (direct) {
      if (!this.registry || !index || index.status !== "active") {
        return { binding: direct, reason: "tool is not active in the registry" };
      }
      if (direct.version !== manifest.version) {
        return { binding: direct, reason: `bound to v${direct.version} but resolved v${manifest.version}` };
      }
      if (direct.source_sha256 !== manifest.provenance.sha256) {
        return { binding: direct, reason: "source hash no longer matches the reviewed version" };
      }
      return this.buildValues(direct, credentials, manifest);
    }
    // 2. Collection fallback: only for a member of a collection.
    if (!index?.collection_id) return null;
    const collectionRecord = this.collections?.get(index.collection_id);
    const defaults = collectionRecord?.credential_defaults;
    const collection = credentials.getCollectionBinding(index.collection_id);
    if (!collection) {
      // No human binding yet: if the collection provides defaults for EVERY
      // variable the tool requires (or the tool requires none and defaults are
      // configured), inject those non-secret defaults directly.
      if (!defaults || Object.keys(defaults).length === 0) return null;
      if (!this.registry || index.status !== "active") return null;
      const missing = (manifest.required_credentials ?? []).filter((name) => !(name in defaults));
      if (missing.length > 0) return null;
      const values: Record<string, ToolCredentialValue> = {};
      for (const [name, value] of Object.entries(defaults)) {
        values[name] = { value, kind: "config" };
      }
      return {
        binding: {
          version: manifest.version,
          source_sha256: manifest.provenance.sha256,
          env: {},
          collection_id: index.collection_id,
        },
        values,
      };
    }
    const grant: ResolvedBinding = {
      // Default to the resolved version/hash; replaced by the member pin below.
      version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      env: collection.env,
      collection_id: collection.collection_id,
      collection_revision: collection.revision,
    };
    if (!this.registry || index.status !== "active") {
      return { binding: grant, reason: "tool is not active in the registry" };
    }
    const pinned = collection.members[manifest.id];
    if (!pinned) {
      return { binding: grant, reason: "not pinned in the reviewed collection snapshot" };
    }
    if (pinned.version !== manifest.version) {
      return { binding: grant, reason: `pinned v${pinned.version} but resolved v${manifest.version}` };
    }
    if (pinned.source_sha256 !== manifest.provenance.sha256) {
      return { binding: grant, reason: "source hash no longer matches the reviewed collection snapshot" };
    }
    // Ship the MEMBER pin, not the live manifest, so the worker's re-check
    // keeps its exact-version invariant.
    grant.version = pinned.version;
    grant.source_sha256 = pinned.source_sha256;
    return this.buildValues(grant, credentials, manifest, defaults);
  }

  /**
   * Build the env values for a resolved grant, fail-closed on a missing key.
   * Coverage check first (issue #42): a grant that omits an env name the tool
   * declares in required_credentials is INCOMPLETE — dropped with a reason
   * naming every gap, never shipped as a silently partial environment. This
   * applies to direct per-tool bindings and collection grants alike: the
   * member manifest's declaration is the invariant, not the collection's
   * (possibly under-declared) required_credentials list.
   */
  private buildValues(
    binding: ResolvedBinding,
    credentials: CredentialStore,
    manifest: ToolManifest,
    defaults?: Record<string, string>,
  ): { binding: ResolvedBinding; values: Record<string, ToolCredentialValue> } | { binding: ResolvedBinding; reason: string; incomplete?: boolean } {
    const missing = (manifest.required_credentials ?? []).filter(
      (name) => !(name in binding.env) && !(defaults && name in defaults),
    );
    if (missing.length > 0) {
      return { binding, reason: `grant does not cover required env: ${missing.join(", ")}`, incomplete: true };
    }
    const values: Record<string, ToolCredentialValue> = {};
    if (defaults) {
      for (const [name, value] of Object.entries(defaults)) {
        values[name] = { value, kind: "config" };
      }
    }
    for (const [name, key] of Object.entries(binding.env)) {
      const record = credentials.get(key);
      if (!record) return { binding, reason: `references missing credential "${key}"` };
      values[name] = { value: record.value, kind: record.kind };
    }
    return { binding, values };
  }

  /**
   * Loud fail-closed drop: task warning + append-only audit entry. A
   * collection-sourced drop also records the collection id + reviewed revision
   * (never values), so the audit shows which grant went stale. An INCOMPLETE
   * grant (issue #42: the env map omits a declared required name) gets its own
   * kind so operators can tell "stale" from "under-declared".
   */
  private dropBinding(
    binding: ResolvedBinding,
    manifest: ToolManifest,
    reason: string,
    warnings: string[],
    incomplete = false,
  ): void {
    const label = incomplete ? "credential_binding_incomplete" : "credential_binding_stale";
    warnings.push(
      `${label}: ${manifest.name} (${manifest.id}) v${manifest.version} — ${reason}; credentials dropped`,
    );
    this.credentials?.audit({
      kind: incomplete ? "binding_incomplete_drop" : "binding_stale_drop",
      actor: "system",
      tool_id: manifest.id,
      tool_version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      credential_keys: Object.values(binding.env),
      ...(binding.collection_id ? { collection_id: binding.collection_id } : {}),
      ...(binding.collection_revision !== undefined ? { collection_revision: binding.collection_revision } : {}),
      note: reason,
    });
  }

  /**
   * Resolve each command tool's human binding fail-closed (§1.2.2) — a direct
   * per-tool binding, else the parent collection binding's member pin — and
   * return the env map shipped to the worker over stdin, keyed by tool id. MCP
   * credentials never travel here — they go via the service-side proxy.
   */
  private resolveToolCredentials(resolved: ResolvedTool[], warnings: string[]): ToolCredentials {
    const credentials: ToolCredentials = {};
    if (!this.credentials) return credentials;
    for (const tool of resolved) {
      const manifest = tool.manifest;
      // Only command tools receive env injection; MCP credentials go via the
      // service-side proxy (Phase 1b) and extension modules get nothing here.
      if (manifest.kind !== "command") continue;
      const resolvedBinding = this.resolveBinding(manifest);
      if (!resolvedBinding) continue;
      if ("reason" in resolvedBinding) {
        this.dropBinding(resolvedBinding.binding, manifest, resolvedBinding.reason, warnings, resolvedBinding.incomplete === true);
        continue;
      }
      if (Object.keys(resolvedBinding.values).length > 0) {
        credentials[manifest.id] = {
          version: resolvedBinding.binding.version,
          source_sha256: resolvedBinding.binding.source_sha256,
          env: resolvedBinding.values,
        };
      }
    }
    return credentials;
  }

  /**
   * Rewrite each bound MCP tool's `mcp.url` to the loopback credential proxy
   * (§1.3.2) and replace its bound `${ENV}` header templates with the task
   * token header. The real upstream URL and the credential headers stay
   * service-side (registry + binding): the worker only ever holds a
   * task-scoped loopback URL that is worthless off-box and dies with the
   * token. A stale binding is dropped (not proxied), so the tool fails loudly
   * rather than running with a loosened header set.
   */
  private rewriteMcpProxies(resolved: ResolvedTool[], warnings: string[]): void {
    if (!this.credentials || !this.mcpProxyBaseUrl) return;
    const base = this.mcpProxyBaseUrl.replace(/\/$/, "");
    for (const tool of resolved) {
      const manifest = tool.manifest;
      if (manifest.kind !== "mcp" || !manifest.mcp) continue;
      const resolvedBinding = this.resolveBinding(manifest);
      if (!resolvedBinding) continue;
      if ("reason" in resolvedBinding) {
        this.dropBinding(resolvedBinding.binding, manifest, resolvedBinding.reason, warnings, resolvedBinding.incomplete === true);
        continue;
      }
      const boundNames = new Set([
        ...Object.keys(resolvedBinding.binding.env),
        ...Object.keys(resolvedBinding.values),
      ]);
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(manifest.mcp.headers ?? {})) {
        // Drop any header that interpolates a bound env name; the proxy injects
        // the real value upstream. Unbound templates (e.g. origin) pass through.
        const referencesBound = [...value.matchAll(/\$\{([A-Z][A-Z0-9_]{0,62})\}/g)].some((match) =>
          boundNames.has(match[1]),
        );
        if (referencesBound) continue;
        // Never let a manifest-supplied case-variant "authorization" header
        // collide with (or concatenate onto) the task-token Authorization set
        // below; fetch/Headers would send both.
        if (name.toLowerCase() === "authorization") continue;
        headers[name] = value;
      }
      // Authenticates the caller to the proxy; stripped before the upstream
      // call, where the reviewed credential headers are injected instead.
      headers.Authorization = "Bearer ${ISIDORE_TASK_TOKEN}";
      manifest.mcp = { ...manifest.mcp, url: `${base}/mcp/proxy/${manifest.id}`, headers };
    }
  }

  private notify(task: Task): void {
    if (!this.onChange) return;
    try {
      const result = this.onChange(task);
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      // a notifier must never break a task
    }
  }

  private env(workspace: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    // Keep Pi's config/credentials, but isolate the process home and cwd.
    env.HOME = workspace;
    env.TMPDIR = join(workspace, "tmp");
    mkdirSync(env.TMPDIR, { recursive: true });
    // Keep this conversation's Pi session inside its workspace.
    env.PI_CODING_AGENT_SESSION_DIR = join(workspace, "sessions");
    mkdirSync(env.PI_CODING_AGENT_SESSION_DIR, { recursive: true });
    // Do not hand the service's own credentials to the agent. OPENROUTER_API_KEY
    // is removed here too: /proc/self/environ reflects the EXEC-time env, so
    // deleting it inside the worker would be too late — the key travels to the
    // worker via the stdin JSON request (WorkerRequest.apiKey) instead.
    for (const key of Object.keys(env)) {
      if (key.startsWith("ISIDORE_") || key.startsWith("SCHEDULER_") || key.startsWith("PI_SANDBOX_")) {
        delete env[key];
      }
    }
    delete env.OPENROUTER_API_KEY;
    // Per-task agent dir (copies of models/mcp/settings, symlinks to the rest).
    env.PI_CODING_AGENT_DIR = join(workspace, ".pi");
    // The per-task HOME has no git config; mirror the author identity.
    for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL"]) {
      if (env[key]) env[key.replace("AUTHOR", "COMMITTER")] ??= env[key];
    }
    return env;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxWorkers) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }

  private async run(task: Task): Promise<void> {
    try {
      await this.acquire();
      try {
        if (task.status === "cancelled" || this.closing) return;
        await this.execute(task);
      } finally {
        this.release();
      }
    } catch (error) {
      if (!isDone(task)) {
        task.status = "failed";
        task.error = `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`;
        task.finished_at = utcnow();
        this.store.update(task);
        this.notify(task);
      }
    }
  }

  private async execute(task: Task): Promise<void> {
    const workspace = this.workspaceFor(task);
    mkdirSync(join(workspace, "tmp"), { recursive: true });
    mkdirSync(join(workspace, "sessions"), { recursive: true });
    task.workspace = workspace;
    task.status = "running";
    task.started_at = utcnow();
    this.store.update(task);
    this.notify(task);

    // Category dispatch must run before tool/model selection so the chosen
    // category drives filtering, model, thinking level and prompt append.
    await this.dispatchCategory(task);
    if (isDone(task)) return;
    const categories = this.categories();
    const categoryDef = categories ? findCategory(categories, task.category) : undefined;
    const effectiveModel = task.model ?? categoryDef?.model ?? this.model;
    // Keep the explicit override in task.model unchanged: follow-ups inherit
    // that field, while this snapshot records what the current turn actually used.
    task.effective_model = effectiveModel;
    this.store.update(task);
    this.notify(task);
    const uploads = Array.isArray(task.uploads) ? task.uploads : [];
    // Vision gating happens service-side, before any token is minted or worker
    // spawned; unknown/unavailable capabilities fail closed (null or false).
    if (uploads.some((upload) => upload.kind !== "file") && this.capabilities) {
      await this.capabilities.ensureFresh();
      const vision = this.capabilities.supportsVision(effectiveModel);
      if (vision === false) {
        throw new Error(`Model ${effectiveModel ?? "(default)"} does not support image inputs`);
      }
      if (vision === null) {
        throw new Error(
          `Cannot verify image support for ${effectiveModel ?? "(default)"} right now (model capabilities unavailable)`,
        );
      }
    }
    // Category tool filtering shrinks the resolved set BEFORE credential
    // resolution, MCP proxy rewriting and tool-cache staging, so filtered-out
    // tools never receive credentials or cache copies.
    const resolved = filterTools(this.resolveTools(task), categoryDef, this.collections ?? undefined);
    const credentialWarnings: string[] = [];
    const toolCredentials = this.resolveToolCredentials(resolved, credentialWarnings);
    this.rewriteMcpProxies(resolved, credentialWarnings);
    task.warnings.push(...credentialWarnings);
    for (const warning of credentialWarnings) console.error(`isidore: ${warning}`);
    stageToolCache(this.registry, this.toolCacheRoot, rootId(task), resolved, new Set(Object.keys(toolCredentials)));
    // File attachments (kind "file") are copied into <workspace>/uploads/
    // service-side, before the sandbox starts; the prompt is annotated with
    // their paths. Images keep the base64-over-stdin path (never on disk in
    // the workspace).
    const attachedFiles = materializeFileUploads(this.uploadsRoot, rootId(task), workspace, uploads);
    const images: WorkerImage[] = uploads
      .filter((upload) => upload.kind !== "file")
      .map((upload) => ({
        data: readFileSync(uploadPath(this.uploadsRoot, rootId(task), upload.id)).toString("base64"),
        mimeType: upload.content_type,
      }));
    // Per-task capability token: minted at spawn, revoked in finalise() — or
    // immediately below if anything before/including spawn throws, so a
    // fail-closed task never leaks a live token into the registry. It travels
    // to the worker via stdin (WorkerRequest.taskToken), NOT the exec env, so
    // an agent-authored MCP header can never exfiltrate it via Pi expansion.
    const token = this.tokens.issue(task);
    const taskOrigin = task.origin || "web";
    const request = buildWorkerRequest(
      attachedFiles.length > 0 ? { ...task, prompt: withAttachedFilesNote(task.prompt, attachedFiles) } : task,
      effectiveModel,
      this.baseEnv.OPENROUTER_API_KEY ?? null,
      resolved,
      images,
      toolCredentials,
      this.workspaceScanMode(),
      // The worker's approval gate talks to THIS app over loopback (never the
      // exec env, so a bash child cannot reach it: it lacks the task token).
      this.mcpProxyBaseUrl,
      token,
      taskOrigin,
      {
        thinkingLevel: categoryDef?.thinking_level ?? null,
        appendSystemPrompt: categoryDef?.prompt_append ? [categoryDef.prompt_append] : undefined,
        category: categoryDef?.id ?? null,
      },
    );
    // In dev the worker is TypeScript; Node runs it with type stripping.
    const workerArgs = this.workerScript.endsWith(".ts")
      ? ["--experimental-strip-types", this.workerScript]
      : [this.workerScript];
    let proc: ChildProcess;
    try {
      const env: NodeJS.ProcessEnv = this.env(workspace);
      let bin = this.workerBin;
      let args = workerArgs;
      if (!this.unsafeNoSandbox) {
        if (!this.sandboxBin || !existsSync(this.sandboxBin)) {
          throw new Error(
            `sandbox binary not found: ${this.sandboxBin ?? "(unset)"} — refusing to run unsandboxed (set ISIDORE_SANDBOX_BIN, or ISIDORE_UNSAFE_NO_SANDBOX=1 to override)`,
          );
        }
        const targets = prepareAgentDir(workspace, this.agentDir);
        // The conversation's tool-cache dir is readable/executable when it
        // holds copies; /state/tools itself stays unlisted (deny-by-default).
        const cacheDir = join(this.toolCacheRoot, rootId(task));
        const toolCacheDirs =
          existsSync(cacheDir) && readdirSync(cacheDir).length > 0 ? [cacheDir] : [];
        bin = this.sandboxBin;
        args = [
          ...buildSandboxArgs(workspace, targets, toolCacheDirs),
          // The worker script itself must be readable/executable (in production
          // this is /opt/isidore/dist, already covered; in tests it is a tmpdir).
          // NOTE: this grants read to the WHOLE script directory, so never
          // co-locate secrets with the worker script in dev/test layouts.
          "--rx",
          dirname(this.workerScript),
          "--",
          this.workerBin,
          ...workerArgs,
        ];
      }
      proc = spawn(bin, args, {
        cwd: workspace,
        // The task's origin, interpolated into the scheduler MCP headers
        // (X-Isidore-Origin) so schedules it creates can report back to it.
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group: cancelling a task kills its whole tree.
        detached: true,
      });
    } catch (error) {
      this.tokens.revoke(task.id);
      throw error;
    }
    this.procs.set(task.id, proc);
    proc.stdin?.on("error", () => undefined);
    proc.stdin?.end(JSON.stringify(request));

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    // Deadline-based task timeout so approval waits can PAUSE it (section
    // 2.1.1): a slow human must not destroy the in-flight task, and a stuck
    // approval must not wedge the worker slot forever either.
    let deadline = this.timeout === null ? null : Date.now() + this.timeout * 1000;
    let approvalWaitStartedAt: number | null = null;
    // Multiple command tools can block on approvals concurrently; the task
    // deadline stays paused until EVERY one of them has emitted its end event.
    const activeApprovalWaits = new Set<string>();
    let approvalWatchdog: NodeJS.Timeout | undefined;
    const armTaskTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (deadline === null) return;
      timer = setTimeout(() => {
        timedOut = true;
        task.error = `timed out after ${this.timeout}s`;
        kill(proc);
      }, Math.max(0, deadline - Date.now()));
    };
    const onApprovalWait = (phase: "start" | "end", approvalId: string): void => {
      if (this.timeout === null) return;
      if (phase === "start") {
        activeApprovalWaits.add(approvalId);
        // Keep one continuous paused window: only the first start records the
        // timestamp, so overlapping waits are not double-counted.
        if (approvalWaitStartedAt === null) approvalWaitStartedAt = Date.now();
        // Pause the deadline clock, but never forever: the approval itself is
        // capped at MAX_APPROVAL_TIMEOUT_S, so a missing "end" event means the
        // worker is wedged and the task must die.
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        // Re-arm so the watchdog budget covers the latest pending approval.
        if (approvalWatchdog) {
          clearTimeout(approvalWatchdog);
          approvalWatchdog = undefined;
        }
        approvalWatchdog = setTimeout(() => {
          timedOut = true;
          task.error = `approval wait exceeded ${MAX_APPROVAL_TIMEOUT_S}s`;
          kill(proc);
        }, MAX_APPROVAL_TIMEOUT_S * 1000 + 60_000);
        return;
      }
      activeApprovalWaits.delete(approvalId);
      if (activeApprovalWaits.size > 0) return; // another approval is still pending
      if (approvalWaitStartedAt === null) return;
      const waited = Date.now() - approvalWaitStartedAt;
      approvalWaitStartedAt = null;
      if (approvalWatchdog) {
        clearTimeout(approvalWatchdog);
        approvalWatchdog = undefined;
      }
      // Give the time back: approval-wait duration is excluded from the task
      // deadline, so a human who takes 90s does not consume the work budget.
      if (deadline !== null) deadline += waited;
      armTaskTimer();
    };
    armTaskTimer();

    let workerInterrupted = false;
    try {
      await this.consumeJson(task, proc, onApprovalWait, () => {
        workerInterrupted = true;
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (approvalWatchdog) clearTimeout(approvalWatchdog);
      const interruptTimer = this.interruptTimers.get(task.id);
      if (interruptTimer) clearTimeout(interruptTimer);
      this.interruptTimers.delete(task.id);
      this.procs.delete(task.id);
      // Any approval still pending for this task can never be consumed now.
      this.approvals?.cancelForTask(task.id, "task finished");
      this.finalise(task, proc.exitCode, proc.signalCode, timedOut, workerInterrupted);
      this.interrupts.delete(task.id);
    }
  }

  /**
   * Parse the worker's JSONL event stream. Tool calls are collected as
   * structured records; the transcript is built from streamed text. In print
   * mode the transcript is replaced by the final assistant answer.
   */
  private consumeJson(
    task: Task,
    proc: ChildProcess,
    onApprovalWait?: (phase: "start" | "end", approvalId: string) => void,
    onInterrupted?: () => void,
  ): Promise<void> {
    return new Promise((resolve) => {
      let buffer = "";
      let lastSave = 0;
      let sawTextDelta = false;
      let lastAssistantText = "";
      const err: Buffer[] = [];

      const persist = (force: boolean): void => {
        const now = Date.now();
        if (!force && now - lastSave < 500) return;
        this.store.update(task);
        this.notify(task);
        lastSave = now;
      };

      const handle = (record: Record<string, unknown>): void => {
        const kind = record.type;
        // Additive category event: { type: "category", id, confidence, source }.
        // The category was already dispatched and persisted by the runner;
        // worker stdout is untrusted, so ignore `source` entirely and only
        // accept an echo of the already-dispatched category. Never let the
        // worker overwrite category/provenance (or inject one when disabled).
        if (kind === "category") {
          // Categories disabled -> ignore entirely. Enabled -> only an echo of
          // the already-dispatched category would be acceptable, and even then
          // there is nothing to change (category_source stays server-owned).
          return;
        }
        // Additive worker event (not a Pi session event): a bound command tool
        // left a secret under the workspace. Detection only; the secret is
        // treated as compromised and must be rotated, never silently scrubbed.
        if (kind === "credential_warning") {
          const warning = String(record.warning ?? "credential_warning");
          const toolId = typeof record.toolId === "string" ? record.toolId : "";
          const toolName = String(record.toolName ?? "tool");
          const files = Array.isArray(record.files) ? record.files.map((entry) => String(entry)) : [];
          const envNames = Array.isArray(record.envNames) ? record.envNames.map((entry) => String(entry)) : [];
          task.warnings.push(
            `${warning}: ${toolName} (${toolId}) left ${envNames.join(", ") || "a bound secret"} in ${files.join(", ") || "the workspace"} — rotate it`,
          );
          this.credentials?.audit({
            kind: "credential_leaked_to_workspace",
            actor: "system",
            tool_id: toolId,
            ...(typeof record.toolVersion === "number" ? { tool_version: record.toolVersion } : {}),
            credential_keys: envNames,
            ...(files.length > 0 ? { note: files.join(", ") } : {}),
          });
          persist(true);
          return;
        }
        if (kind === "approval_wait") {
          // Additive worker event (section 2.1.1): the worker began/ended a
          // declarative approval wait. The runner pauses ISIDORE_TASK_TIMEOUT
          // for the duration instead of killing in-flight work mid-approval.
          const phase = record.phase === "start" ? "start" : record.phase === "end" ? "end" : null;
          if (!phase) return;
          const toolName = typeof record.toolName === "string" ? record.toolName : "tool";
          task.warnings = task.warnings.filter(
            (warning) => warning !== `awaiting_approval: ${toolName}`,
          );
          if (phase === "start") task.warnings.push(`awaiting_approval: ${toolName}`);
          // Older/mocked workers may omit approvalId; a single sentinel keeps
          // start/end paired so the deadline still pauses correctly.
          const approvalId =
            typeof record.approvalId === "string" && record.approvalId ? record.approvalId : "__default__";
          onApprovalWait?.(phase, approvalId);
          persist(true);
          return;
        }
        if (kind === "interrupted") {
          // Additive worker event (issue #36): the agent loop was aborted by
          // a graceful interrupt. Partial output and the session transcript
          // are already persisted. Defer the terminal status to finalise()
          // so `done` never becomes observable before exit_code is recorded
          // (and a worker that emits this then hangs still hits the grace
          // timer instead of looking already-cancelled).
          onInterrupted?.();
          return;
        }
        if (kind === "tool_execution_start") {
          task.tool_calls.push({
            id: String(record.toolCallId ?? ""),
            name: String(record.toolName ?? "tool"),
            args: stringifyArgs(record.args),
            status: "running",
          });
          persist(true);
          return;
        }
        if (kind === "tool_execution_end") {
          const call = task.tool_calls.find((entry) => entry.id === String(record.toolCallId ?? ""));
          if (call) {
            call.status = record.isError ? "error" : "ok";
            if (typeof record.durationMs === "number") call.duration_ms = record.durationMs;
          }
          persist(true);
          return;
        }
        if (kind === "message_start") {
          sawTextDelta = false;
          return;
        }
        if (kind === "message_end") {
          const message = (record.message ?? {}) as Record<string, unknown>;
          if (message.role !== "assistant") return;
          const text = textOf(message.content);
          if (text) lastAssistantText = text;
          // The streamed deltas already produced this text; keep only a separator.
          task.output += sawTextDelta ? "\n" : text ? `\n${text}\n` : "";
          persist(true);
          return;
        }
        const text = summariseEvent(record);
        if (!text) return;
        if (kind === "message_update") sawTextDelta = true;
        task.output += text;
        persist(kind !== "message_update");
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let index: number;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let record: Record<string, unknown>;
          try {
            record = JSON.parse(line) as Record<string, unknown>;
          } catch {
            task.output += `${line}\n`;
            persist(false);
            continue;
          }
          handle(record);
        }
      });

      proc.stderr?.on("data", (chunk: Buffer) => err.push(chunk));

      proc.on("close", () => {
        if (buffer.trim()) {
          try {
            handle(JSON.parse(buffer.trim()) as Record<string, unknown>);
          } catch {
            task.output += `${buffer.trim()}\n`;
          }
        }
        if (this.mode === "print" && lastAssistantText) task.output = lastAssistantText;
        const stderr = Buffer.concat(err).toString("utf8").trim();
        if (stderr) task.error = stderr.slice(-MAX_EVENT_TEXT);
        resolve();
      });
    });
  }

  private finalise(
    task: Task,
    exitCode: number | null,
    signalCode: NodeJS.Signals | null,
    timedOut: boolean,
    workerInterrupted = false,
  ): void {
    this.tokens.revoke(task.id);
    task.exit_code = exitCode;
    if (!task.finished_at) task.finished_at = utcnow();
    if (task.status === "cancelled") {
      // keep
    } else if (
      workerInterrupted ||
      (this.interrupts.has(task.id) && (exitCode === 0 || signalCode === "SIGUSR2"))
    ) {
      // Interrupted turn: the worker exited cleanly (or died from SIGUSR2
      // without a handler — an older worker). Either way the user stopped
      // it; that is a cancellation, not a failure.
      task.status = "cancelled";
    } else if (timedOut) {
      task.status = "timeout";
    } else if (exitCode === 0) {
      task.status = "succeeded";
    } else {
      task.status = "failed";
    }
    this.store.update(task);
    this.notify(task);
  }
}
