/**
 * Out-of-band user approval store (Phase 2, docs/briefs/tool-plan.md section 2).
 *
 * A task/tool asks isidore for permission to do something consequential
 * ("create event", "open PR"); a HUMAN resolves it through the admin API, the
 * Web UI or Telegram. A task token can create an approval and wait on it — it
 * can never resolve one (`approvals-api.ts` is admin-only there), which is the
 * whole point of the primitive.
 *
 * Design notes that matter:
 *  - Approval ids are SHORT (12 lowercase hex chars). Telegram caps
 *    `callback_data` at 64 BYTES, and `approve_req:<id>` must fit, so ids are
 *    validated at construction (`approvalCallbackData`) instead of failing as a
 *    silent Bot API error.
 *  - A pending approval never wedges the service forever: every record carries
 *    an `expires_at` (default 120s, hard cap 600s) and `waitForDecision`
 *    resolves it as "expired". The worker slot cost is documented in the
 *    README; approval-wait time is excluded from ISIDORE_TASK_TIMEOUT by the
 *    runner (see the `approval_wait` JSONL event).
 *  - Agent-authored summaries are UNTRUSTED input: `sanitizeApprovalText` caps
 *    length and strips control/format characters before the text can reach
 *    Telegram message text or the UI, and the record keeps
 *    `summary_source: "agent"` so every surface can mark it as unverified.
 *  - Every transition is appended to the shared audit log (audit.jsonl via the
 *    injected sink) as `approval_created` / `approval_resolved`.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditEntry } from "./credentials.ts";
import { utcnow } from "./store.ts";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

/**
 * "service" summaries are derived by the SERVICE from the manifest (name,
 * version, validated params) and are trustworthy. "agent" summaries are prose
 * written by the agent through the approvals MCP; surfaces MUST render them as
 * unverified and show service-derived facts alongside.
 */
export type SummarySource = "service" | "agent";

/** Who resolved an approval: the admin API, a Telegram chat, or the service. */
export type ApprovalActor = "admin" | `telegram:${string}` | "system";

/** 12 lowercase hex chars = 48 bits: plenty for an ephemeral, task-scoped id. */
export const APPROVAL_ID_HEX_LENGTH = 12;
export const APPROVAL_ID_RE = /^[0-9a-f]{12}$/;

/** Hard Bot API cap for inline-keyboard `callback_data`, in BYTES. */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
/** Callback prefixes; each leaves 52 bytes of the 64 for the id. */
export const APPROVAL_CALLBACK_PREFIXES = { approve: "approve_req:", deny: "deny_req:" } as const;
export type ApprovalCallbackAction = keyof typeof APPROVAL_CALLBACK_PREFIXES;

export const DEFAULT_APPROVAL_TIMEOUT_S = 120;
export const MAX_APPROVAL_TIMEOUT_S = 600;
/** Pending approvals one task may hold at once (a looping agent must not flood). */
export const MAX_PENDING_PER_TASK = 8;
/** Pending approvals the whole service may hold at once. */
export const MAX_PENDING_GLOBAL = 64;
export const MAX_SUMMARY_LENGTH = 500;
export const MAX_DETAILS_LENGTH = 2_000;
export const MAX_APPROVAL_ARGS_BYTES = 4_000;
/** Resolved records kept in approvals.json (newest first); older ones are pruned. */
const MAX_RESOLVED_RECORDS = 256;

/**
 * Characters stripped from agent-authored text: C0/C1 controls (minus \t/\n),
 * zero-width and bidi-override format characters. They would let a summary
 * reorder or hide text in Telegram/HTML, or smuggle terminal escapes into logs.
 */
const CONTROL_CHARS_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/g;

/** Strip control characters, normalise newlines, trim and cap (in code points). */
export function sanitizeApprovalText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_RE, "").trim();
  const points = Array.from(cleaned);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : cleaned;
}

/** Validate a short approval id (also used by the API route before lookup). */
export function isApprovalId(value: unknown): value is string {
  return typeof value === "string" && APPROVAL_ID_RE.test(value);
}

export function assertApprovalId(value: unknown): string {
  if (!isApprovalId(value)) {
    throw new Error(`approval id must match ${APPROVAL_ID_RE} (short lowercase hex)`);
  }
  return value;
}

/**
 * Build the Telegram inline-keyboard payload for a decision, validating the
 * 64-byte Bot API cap AT CONSTRUCTION (a too-long id must never reach Telegram
 * as a silent API error).
 */
export function approvalCallbackData(action: ApprovalCallbackAction, id: string): string {
  const data = `${APPROVAL_CALLBACK_PREFIXES[action]}${id}`;
  const bytes = Buffer.byteLength(data, "utf8");
  if (bytes > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
    throw new Error(
      `callback_data "${data}" is ${bytes} bytes, over the Telegram cap of ${TELEGRAM_CALLBACK_DATA_MAX_BYTES}`,
    );
  }
  return data;
}

/** Parse `approve_req:<id>` / `deny_req:<id>`; null for anything else. */
export function parseApprovalCallback(
  data: unknown,
): { action: ApprovalCallbackAction; id: string } | null {
  if (typeof data !== "string") return null;
  for (const action of Object.keys(APPROVAL_CALLBACK_PREFIXES) as ApprovalCallbackAction[]) {
    const prefix = APPROVAL_CALLBACK_PREFIXES[action];
    if (data.startsWith(prefix)) {
      const id = data.slice(prefix.length);
      return isApprovalId(id) ? { action, id } : null;
    }
  }
  return null;
}

/** Clamp/normalise `approval_timeout_seconds`; throws on anything that is not a positive integer. */
export function normalizeApprovalTimeout(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_APPROVAL_TIMEOUT_S;
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    // Strict integer strings only: `Number.parseInt("10abc")` would accept
    // trailing garbage; booleans/objects/arrays/empty strings are refused.
    parsed = Number(value.trim());
  } else {
    throw new Error("timeout_seconds must be a positive integer");
  }
  // Check the INTEGER value, not a pre-floor float: `0.5` used to floor to `0`
  // and create an already-expired approval.
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error("timeout_seconds must be a positive integer");
  }
  return Math.min(parsed, MAX_APPROVAL_TIMEOUT_S);
}

const MAX_ARG_DEPTH = 4;
const MAX_ARG_KEYS = 64;
const MAX_ARG_ITEMS = 32;

/** Recursively sanitize an args/details value (strings only; depth/size bounded). */
function sanitizeArgValue(value: unknown, depth: number): unknown {
  if (depth > MAX_ARG_DEPTH) return "[truncated]";
  if (typeof value === "string") return sanitizeApprovalText(value, MAX_DETAILS_LENGTH);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, MAX_ARG_ITEMS).map((item) => sanitizeArgValue(item, depth + 1));
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_ARG_KEYS);
    return Object.fromEntries(entries.map(([key, item]) => [sanitizeApprovalText(key, 64), sanitizeArgValue(item, depth + 1)]));
  }
  if (value === undefined) return null;
  return sanitizeApprovalText(String(value), MAX_DETAILS_LENGTH);
}

/**
 * Sanitize the parameters shown next to a pending approval. Anything larger
 * than MAX_APPROVAL_ARGS_BYTES is replaced by a bounded preview: the surface
 * must stay readable, and the args are advisory context, not the gate.
 */
export function sanitizeApprovalArgs(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    return { value: sanitizeArgValue(value, 0) };
  }
  const scrubbed = sanitizeArgValue(value, 0) as Record<string, unknown>;
  const serialized = JSON.stringify(scrubbed);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_APPROVAL_ARGS_BYTES) return scrubbed;
  return { _truncated: serialized.slice(0, MAX_APPROVAL_ARGS_BYTES) };
}

/** A pending-approval cap was hit (API answers 429). */
export class ApprovalLimitError extends Error {
  readonly scope: "task" | "global";

  constructor(message: string, scope: "task" | "global") {
    super(message);
    this.name = "ApprovalLimitError";
    this.scope = scope;
  }
}

export type ApprovalKind = "approval" | "browser_handoff";

export interface BrowserHandoffMeta {
  task_id: string;
  mode?: string;
  live_view_path?: string;
  instructions?: string;
}

export interface ApprovalRequest {
  /** Short lowercase hex (see APPROVAL_ID_RE); never carries token material. */
  id: string;
  /** Owning task; the wait route is scoped to this, NOT to root_id. */
  task_id: string;
  root_id: string;
  origin: string;
  tool_id: string | null;
  tool_name: string;
  tool_version: number | null;
  summary: string;
  summary_source: SummarySource;
  /** Sanitized, bounded parameters. The declarative path never includes secrets. */
  args: Record<string, unknown>;
  /** Optional approval flavour; absent on ordinary approvals. */
  kind?: ApprovalKind;
  /** Browser handoff metadata; only present for kind "browser_handoff". */
  handoff?: BrowserHandoffMeta;
  status: ApprovalStatus;
  created_at: string;
  /** created_at + timeout; the wait resolves "expired" at this point. */
  expires_at: string;
  resolved_at?: string;
  reason?: string;
  resolved_by?: ApprovalActor;
}

export interface ApprovalCreateInput {
  task_id: string;
  root_id: string;
  origin: string;
  tool_id?: string | null;
  tool_name?: string;
  tool_version?: number | null;
  summary?: string;
  summary_source?: SummarySource;
  args?: unknown;
  timeout_seconds?: unknown;
  kind?: ApprovalKind;
  handoff?: BrowserHandoffMeta;
}

export interface ApprovalStoreOptions {
  /** Append-only audit sink (CredentialStore.audit in the service). */
  audit?: (entry: Omit<AuditEntry, "at"> & { at?: string }) => unknown;
  /** Clock injection for tests (ms since epoch). */
  now?: () => number;
}

/** `ISO-8601` with microsecond precision for an arbitrary epoch-ms timestamp. */
function isoMicros(ms: number): string {
  const date = new Date(ms).toISOString();
  return `${date.slice(0, 10)}T${date.slice(11, 19)}.${String(ms % 1000).padStart(3, "0")}000+00:00`;
}

/**
 * In-memory approval records backed by `<stateDir>/approvals.json` (0600).
 *
 * Persistence is for review ("what was pending when the service restarted")
 * and for the Web UI after a restart — never for resumption: a worker blocked
 * in `waitForDecision` dies with the process, so pending records loaded at
 * startup are settled as "cancelled" ("service restarted") instead of lingering
 * as ghosts a human could still approve.
 */
export class ApprovalStore {
  private readonly path: string;
  private readonly records = new Map<string, ApprovalRequest>();
  private readonly waiters = new Map<string, Set<(record: ApprovalRequest) => void>>();
  private readonly auditSink?: ApprovalStoreOptions["audit"];
  private readonly clock: () => number;

  constructor(stateDir: string, options: ApprovalStoreOptions = {}) {
    mkdirSync(stateDir, { recursive: true });
    this.path = join(stateDir, "approvals.json");
    this.auditSink = options.audit;
    this.clock = options.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        const record = value as Partial<ApprovalRequest>;
        if (!record || !isApprovalId(record.id) || typeof record.task_id !== "string") continue;
        this.records.set(record.id, record as ApprovalRequest);
      }
    } catch (error) {
      console.error(
        `isidore: approvals: failed to load ${this.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    // A restart killed every worker: nothing is really still waiting.
    for (const record of this.records.values()) {
      if (record.status !== "pending") continue;
      record.status = "cancelled";
      record.resolved_at = utcnow();
      record.resolved_by = "system";
      record.reason = "service restarted";
    }
    this.prune();
    this.persist();
  }

  private persist(): void {
    const ordered = [...this.records.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(ordered.map((record) => [record.id, record])), null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    chmodSync(this.path, 0o600);
  }

  /** Keep the newest MAX_RESOLVED_RECORDS resolved records (pending always kept). */
  private prune(): void {
    const resolved = [...this.records.values()]
      .filter((record) => record.status !== "pending")
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    for (const record of resolved.slice(MAX_RESOLVED_RECORDS)) this.records.delete(record.id);
  }

  private newId(): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = randomBytes(APPROVAL_ID_HEX_LENGTH / 2).toString("hex");
      if (!this.records.has(id)) return id;
    }
    throw new Error("could not generate a unique approval id");
  }

  private emitAudit(entry: Omit<AuditEntry, "at"> & { at?: string }): void {
    try {
      this.auditSink?.(entry);
    } catch {
      // An audit sink failure must never lose the approval itself.
    }
  }

  private notify(record: ApprovalRequest): void {
    const set = this.waiters.get(record.id);
    if (!set) return;
    this.waiters.delete(record.id);
    for (const waiter of set) waiter(record);
  }

  /** Settle exactly one pending record; returns null when it was not pending. */
  private settle(
    record: ApprovalRequest,
    status: Exclude<ApprovalStatus, "pending">,
    actor: ApprovalActor,
    reason?: string,
  ): ApprovalRequest {
    record.status = status;
    record.resolved_at = utcnow();
    record.resolved_by = actor;
    const note = reason === undefined ? "" : sanitizeApprovalText(reason, MAX_DETAILS_LENGTH);
    if (note) record.reason = note;
    this.prune();
    this.persist();
    this.emitAudit({
      kind: "approval_resolved",
      actor,
      approval_id: record.id,
      ...(record.tool_id ? { tool_id: record.tool_id } : {}),
      ...(record.tool_version !== null ? { tool_version: record.tool_version } : {}),
      decision: status,
      ...(note ? { note } : {}),
    });
    this.notify(record);
    return record;
  }

  /** Lazily settle pending approvals whose deadline passed. */
  expireOverdue(): void {
    const now = this.clock();
    for (const record of [...this.records.values()]) {
      if (record.status !== "pending") continue;
      if (Date.parse(record.expires_at) > now) continue;
      this.settle(record, "expired", "system", `no decision within the approval timeout`);
    }
  }

  pendingCount(): number {
    this.expireOverdue();
    let count = 0;
    for (const record of this.records.values()) if (record.status === "pending") count++;
    return count;
  }

  pendingCountForTask(taskId: string): number {
    this.expireOverdue();
    let count = 0;
    for (const record of this.records.values()) {
      if (record.status === "pending" && record.task_id === taskId) count++;
    }
    return count;
  }

  create(input: ApprovalCreateInput): ApprovalRequest {
    if (typeof input.task_id !== "string" || input.task_id === "") throw new Error("task_id is required");
    if (typeof input.root_id !== "string" || input.root_id === "") throw new Error("root_id is required");
    const timeout = normalizeApprovalTimeout(input.timeout_seconds);
    this.expireOverdue();
    const taskPending = this.pendingCountForTask(input.task_id);
    if (taskPending >= MAX_PENDING_PER_TASK) {
      throw new ApprovalLimitError(
        `task ${input.task_id} already has ${MAX_PENDING_PER_TASK} pending approvals; resolve or wait for them first`,
        "task",
      );
    }
    if (this.pendingCount() >= MAX_PENDING_GLOBAL) {
      throw new ApprovalLimitError(`isidore already has ${MAX_PENDING_GLOBAL} pending approvals`, "global");
    }
    const summary = sanitizeApprovalText(input.summary, MAX_SUMMARY_LENGTH);
    if (!summary) throw new Error("summary is required");
    const source: SummarySource = input.summary_source === "service" ? "service" : "agent";
    const now = this.clock();
    const record: ApprovalRequest = {
      id: this.newId(),
      task_id: input.task_id,
      root_id: input.root_id,
      origin: typeof input.origin === "string" && input.origin !== "" ? input.origin : "web",
      tool_id: input.tool_id ?? null,
      tool_name: sanitizeApprovalText(input.tool_name, 64) || "tool",
      tool_version: Number.isInteger(input.tool_version) ? (input.tool_version as number) : null,
      summary,
      summary_source: source,
      args: sanitizeApprovalArgs(input.args),
      status: "pending",
      created_at: utcnow(),
      expires_at: isoMicros(now + timeout * 1000),
    };
    // Only attach the optional fields when supplied so ordinary approval
    // records (and existing deepEqual expectations) remain byte-identical.
    if (input.kind !== undefined) record.kind = input.kind;
    if (input.handoff !== undefined) record.handoff = input.handoff;
    this.records.set(record.id, record);
    this.persist();
    this.emitAudit({
      kind: "approval_created",
      actor: "system",
      approval_id: record.id,
      ...(record.tool_id ? { tool_id: record.tool_id } : {}),
      ...(record.tool_version !== null ? { tool_version: record.tool_version } : {}),
      note: `task=${record.task_id} source=${record.summary_source} timeout=${timeout}s`,
    });
    return record;
  }

  get(id: string): ApprovalRequest | undefined {
    if (!isApprovalId(id)) return undefined;
    this.expireOverdue();
    return this.records.get(id);
  }

  list(filter: { status?: ApprovalStatus; task_id?: string; root_id?: string } = {}): ApprovalRequest[] {
    this.expireOverdue();
    return [...this.records.values()]
      .filter(
        (record) =>
          (filter.status === undefined || record.status === filter.status) &&
          (filter.task_id === undefined || record.task_id === filter.task_id) &&
          (filter.root_id === undefined || record.root_id === filter.root_id),
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  /** Approve a pending approval. Null when unknown, false-y settlement when not pending. */
  approve(id: string, opts: { actor?: ApprovalActor; note?: string } = {}): ApprovalRequest | null {
    const record = this.get(id);
    if (!record) return null;
    if (record.status !== "pending") return record;
    return this.settle(record, "approved", opts.actor ?? "admin", opts.note);
  }

  deny(id: string, opts: { actor?: ApprovalActor; reason?: string } = {}): ApprovalRequest | null {
    const record = this.get(id);
    if (!record) return null;
    if (record.status !== "pending") return record;
    return this.settle(record, "denied", opts.actor ?? "admin", opts.reason);
  }

  /**
   * Abort every pending approval of a task (Runner.cancel / task finalised):
   * a waiter blocked in `waitForDecision` resolves immediately as "cancelled"
   * instead of holding its worker slot until the timeout.
   */
  cancelForTask(taskId: string, reason = "task cancelled"): number {
    let cancelled = 0;
    for (const record of [...this.records.values()]) {
      if (record.status !== "pending" || record.task_id !== taskId) continue;
      this.settle(record, "cancelled", "system", reason);
      cancelled++;
    }
    return cancelled;
  }

  /**
   * Cancel a single pending approval (task-scoped abort of a tool call). The
   * waiting call resolves immediately as "cancelled" instead of lingering until
   * `expires_at` and consuming a MAX_PENDING_PER_TASK slot. Null when unknown.
   */
  cancel(id: string, reason = "approval cancelled"): ApprovalRequest | null {
    const record = this.get(id);
    if (!record) return null;
    if (record.status !== "pending") return record;
    return this.settle(record, "cancelled", "system", reason);
  }

  /**
   * Long-poll one approval. Resolves with the current record when a human
   * decides, when it expires, when the task is cancelled, when `signal` aborts
   * (client disconnect: the record stays pending) — never hangs past the
   * record's own `expires_at`. `null` for an unknown id.
   *
   * `timeoutMs` is an OPTIONAL caller poll bound: omitted means wait until the
   * record's own `expires_at` (bounded by `MAX_APPROVAL_TIMEOUT_S` at creation
   * time), NOT `DEFAULT_APPROVAL_TIMEOUT_S`. A caller-supplied shorter bound
   * returns the still-pending record when it elapses; it must never force an
   * early expiry of an approval whose own timeout is longer.
   */
  waitForDecision(
    id: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ApprovalRequest | null> {
    const record = this.get(id);
    if (!record) return Promise.resolve(null);
    if (record.status !== "pending") return Promise.resolve(record);
    return new Promise<ApprovalRequest | null>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (value: ApprovalRequest | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.waiters.get(id);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(id);
        }
        resolve(value);
      };
      const waiter = (value: ApprovalRequest): void => finish(value);
      const onAbort = (): void => finish(this.records.get(id) ?? null);
      // (Re)arm the poll. When `waitingForExpiry`, setTimeout jitter at
      // `expires_at` re-arms instead of settling early; a shorter caller bound
      // settles with the still-pending record rather than expiring it.
      const schedule = (): void => {
        const current = this.records.get(id);
        if (!current) {
          finish(null);
          return;
        }
        if (current.status !== "pending") {
          finish(current);
          return;
        }
        const remainingToExpiry = Date.parse(current.expires_at) - this.clock();
        const waitingForExpiry = timeoutMs === undefined || timeoutMs >= remainingToExpiry;
        const waitMs = waitingForExpiry
          ? Math.max(0, remainingToExpiry)
          : Math.max(0, Math.min(timeoutMs as number, remainingToExpiry));
        timer = setTimeout(() => {
          const now = this.records.get(id);
          if (!now) {
            finish(null);
            return;
          }
          if (now.status !== "pending") {
            finish(now);
            return;
          }
          if (Date.parse(now.expires_at) - this.clock() > 0) {
            // Still before the record's own deadline.
            if (waitingForExpiry) {
              schedule(); // timer fired ~1ms early: re-arm for the sliver
              return;
            }
            finish(now); // caller's poll elapsed; record stays pending
            return;
          }
          finish(this.expireNow(id) ?? now);
        }, waitMs);
      };
      if (signal) {
        if (signal.aborted) {
          finish(record);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const set = this.waiters.get(id) ?? new Set<(value: ApprovalRequest) => void>();
      set.add(waiter);
      this.waiters.set(id, set);
      schedule();
    });
  }

  private expireNow(id: string): ApprovalRequest | null {
    const record = this.records.get(id);
    if (!record || record.status !== "pending") return record ?? null;
    return this.settle(record, "expired", "system", "no decision within the approval timeout");
  }
}