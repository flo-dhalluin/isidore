import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CategorySource } from "./categories.ts";
import { normalizeOptionalExtensions } from "./optional-extensions.ts";

export type Status = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timeout";

/** One tool invocation the agent made during a turn. */
export interface ToolCall {
  id: string;
  name: string;
  /** JSON of the call arguments, formatted for display by the task UI. */
  args: string;
  status: "running" | "ok" | "error";
  duration_ms?: number;
}

/** A file the agent published from its workspace for the user to download. */
export interface Artifact {
  /** "a_"+12hex; also the filename in the service-only artifact store. */
  id: string;
  /** Suggested download filename (sanitized). */
  name: string;
  /** Optional one-line note shown next to the link. */
  description: string | null;
  size: number;
  content_type: string;
  created_at: string;
}

/**
 * A file uploaded by the user as part of a prompt turn. `kind: "image"`
 * (the default, also for legacy records without the field) is a vision
 * upload shipped to the model as base64; `kind: "file"` is an arbitrary
 * workspace attachment (CSV, Excel, office document, ...) the runner copies
 * into `<workspace>/uploads/` before the worker starts.
 */
export interface Upload {
  /** "u_"+12hex; also the filename in the service-only upload store. */
  id: string;
  /** Suggested filename (sanitized). */
  name: string;
  size: number;
  content_type: string;
  created_at: string;
  /** Absent on legacy image records; treat undefined as "image". */
  kind?: "image" | "file";
}

export const TERMINAL_STATUSES: ReadonlySet<Status> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timeout",
]);

export interface Task {
  prompt: string;
  id: string;
  status: Status;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  output: string;
  error: string | null;
  origin: string;
  model: string | null;
  /** Model resolved for this turn, including category selection; null until dispatch. */
  effective_model: string | null;
  /** Selected task category id, or null when categories are off / not yet assigned. */
  category: string | null;
  /** How the current category was chosen; null when unset. */
  category_source: CategorySource | null;
  /** Candidate category awaiting hysteresis before switching (Wave 2/3). */
  category_candidate?: string | null;
  /** Consecutive classifier votes for category_candidate (Wave 2/3). */
  category_streak?: number;
  schedule_id: string | null;
  parent_id: string | null;
  thread_id: string | null;
  /**
   * Lineage (Phase 3): the parent conversation this task was spawned from
   * (admin/scheduler POST /api/tasks with conversation_id). The child keeps
   * its OWN root/workspace (parent_id/thread_id stay null); only the tools
   * are inherited, pinned at spawn in inherited_tools.
   */
  inherited_from: string | null;
  /** Pinned {id,version} snapshot of the parent conversation's active tools at spawn. */
  inherited_tools: Array<{ id: string; version: number }> | null;
  /**
   * Optional built-in Pi extensions enabled for this task/conversation (e.g.
   * "subagent"). Empty by default; the root task's list is the conversation
   * setting inherited by future turns, while each task spawns with its own
   * snapshot.
   */
  extensions: string[];
  workspace: string | null;
  tool_calls: ToolCall[];
  /** Files published with the files MCP (send_file), newest last. */
  artifacts: Artifact[];
  /** Images and workspace files uploaded by the user for this turn, newest last. */
  uploads: Upload[];
  /**
   * Loud, non-fatal service warnings surfaced on the task (Phase 1):
   * `credential_binding_stale` when a bound tool version moved, and
   * `credential_leaked_to_workspace` when the post-run scan finds a secret.
   * Never carries secret values.
   */
  warnings: string[];
}

export type PublicTask = Task & { done: boolean };

/**
 * ISO-8601 with microsecond precision, UTC, matching the Python records.
 * Monotonic within the process, so records created in the same millisecond
 * still sort in creation order.
 */
let lastMicros = 0n;
export function utcnow(): string {
  const nowMicros = BigInt(Date.now()) * 1000n;
  const micros = nowMicros > lastMicros ? nowMicros : lastMicros + 1n;
  lastMicros = micros;
  const iso = new Date(Number(micros / 1000000n) * 1000).toISOString();
  const fraction = String(micros % 1000000n).padStart(6, "0");
  return `${iso.slice(0, 10)}T${iso.slice(11, 19)}.${fraction}+00:00`;
}

export const newId = (prefix = "t"): string => `${prefix}_${randomBytes(6).toString("hex")}`;
export const rootId = (task: Task): string => task.thread_id ?? task.id;
export const isDone = (task: Task): boolean => TERMINAL_STATUSES.has(task.status);
// Invariant: a Task (and therefore publicTask) must NEVER carry token material.
// Per-task capability tokens live only in the in-memory TokenRegistry (as a
// SHA-256 hash) and in the worker's ISIDORE_TASK_TOKEN env var — never in the
// persisted task JSON or any API response.
export const publicTask = (task: Task): PublicTask => ({ ...task, done: isDone(task) });

export function createTask(prompt: string, overrides: Partial<Task> = {}): Task {
  const task: Task = {
    prompt,
    id: newId(),
    status: "queued",
    created_at: utcnow(),
    started_at: null,
    finished_at: null,
    exit_code: null,
    output: "",
    error: null,
    origin: "web",
    model: null,
    effective_model: null,
    category: null,
    category_source: null,
    category_candidate: null,
    category_streak: 0,
    schedule_id: null,
    parent_id: null,
    thread_id: null,
    inherited_from: null,
    inherited_tools: null,
    extensions: [],
    workspace: null,
    tool_calls: [],
    artifacts: [],
    uploads: [],
    warnings: [],
    ...overrides,
  };
  task.extensions = normalizeOptionalExtensions(task.extensions);
  return task;
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "prompt",
  "id",
  "status",
  "created_at",
  "started_at",
  "finished_at",
  "exit_code",
  "output",
  "error",
  "origin",
  "model",
  "effective_model",
  "category",
  "category_source",
  "category_candidate",
  "category_streak",
  "schedule_id",
  "parent_id",
  "thread_id",
  "inherited_from",
  "inherited_tools",
  "extensions",
  "workspace",
  "tool_calls",
  "artifacts",
  "uploads",
  "warnings",
]);

const CATEGORY_SOURCES: ReadonlySet<string> = new Set(["user", "classifier", "default", "inherited"]);

function fromDict(data: Record<string, unknown>): Task {
  const task = createTask(String(data.prompt ?? ""));
  const target = task as unknown as Record<string, unknown>;
  for (const key of KNOWN_FIELDS) {
    if (key in data) target[key] = data[key];
  }
  // Tolerate a hand-edited/corrupt record without letting it break the API or
  // the artifact writer (both assume an array).
  if (!Array.isArray(task.artifacts)) task.artifacts = [];
  if (!Array.isArray(task.uploads)) task.uploads = [];
  if (!Array.isArray(task.tool_calls)) task.tool_calls = [];
  if (!Array.isArray(task.warnings)) task.warnings = [];
  // Category and resolved-model fields are also sanitized so corrupt types
  // cannot leak into routing logic or API responses.
  task.effective_model = typeof task.effective_model === "string" ? task.effective_model : null;
  task.category = typeof task.category === "string" ? task.category : null;
  task.category_candidate =
    typeof task.category_candidate === "string" ? task.category_candidate : null;
  task.category_source =
    typeof task.category_source === "string" && CATEGORY_SOURCES.has(task.category_source)
      ? (task.category_source as CategorySource)
      : null;
  task.category_streak =
    typeof task.category_streak === "number" && Number.isFinite(task.category_streak)
      ? task.category_streak
      : 0;
  task.extensions = normalizeOptionalExtensions(task.extensions);
  return task;
}

/** In-memory index over on-disk task records, one JSON file per task. */
export class TaskStore {
  private readonly root: string;
  private readonly maxOutput: number;
  private readonly tasks = new Map<string, Task>();

  constructor(root: string, maxOutput = 200_000) {
    this.root = root;
    this.maxOutput = maxOutput;
    mkdirSync(this.root, { recursive: true });
    this.load();
  }

  private path(id: string): string {
    return join(this.root, `${id}.json`);
  }

  private load(): void {
    for (const file of readdirSync(this.root).sort()) {
      if (!file.startsWith("t_") || !file.endsWith(".json")) continue;
      try {
        const data = JSON.parse(readFileSync(join(this.root, file), "utf8")) as Record<string, unknown>;
        const task = fromDict(data);
        this.tasks.set(task.id, task);
      } catch {
        // unreadable/corrupt record: skip rather than fail startup
      }
    }
  }

  private write(task: Task): void {
    const path = this.path(task.id);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(task, null, 2));
    renameSync(tmp, path);
  }

  private clip(text: string): string {
    if (text.length <= this.maxOutput) return text;
    const half = Math.floor(this.maxOutput / 2);
    const dropped = text.length - this.maxOutput;
    return `${text.slice(0, half)}\n… (${dropped} chars truncated) …\n${text.slice(-half)}`;
  }

  add(task: Task): Task {
    this.tasks.set(task.id, task);
    this.write(task);
    return task;
  }

  update(task: Task): Task {
    task.output = this.clip(task.output);
    this.tasks.set(task.id, task);
    this.write(task);
    return task;
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  remove(id: string): boolean {
    if (!this.tasks.delete(id)) return false;
    try {
      unlinkSync(this.path(id));
    } catch {
      // already gone
    }
    return true;
  }

  list(limit = 100, status?: string | null): Task[] {
    let tasks = [...this.tasks.values()];
    if (status) tasks = tasks.filter((task) => task.status === status);
    tasks.sort((a, b) =>
      a.created_at === b.created_at ? b.id.localeCompare(a.id) : b.created_at.localeCompare(a.created_at),
    );
    return tasks.slice(0, limit);
  }

  thread(root: string): Task[] {
    return [...this.tasks.values()]
      .filter((task) => rootId(task) === root)
      .sort((a, b) =>
        a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at),
      );
  }

  count(): number {
    return this.tasks.size;
  }
}
