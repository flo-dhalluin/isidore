/**
 * Approval REST surface (Phase 2, docs/briefs/tool-plan.md section 2.3).
 *
 * Two trust levels on one resource:
 *
 *  - TASK-SCOPED (`resolveAuth` task or admin):
 *      POST /api/approvals          create a pending approval for the CALLER's
 *                                   task/root/origin — scope comes from the
 *                                   token ONLY, never from the body.
 *      GET  /api/approvals/:id/wait long-poll until resolved/expired/cancelled.
 *                                   Scoped to `auth.scope.taskId` (NOT rootId):
 *                                   a follow-up turn in the same conversation
 *                                   has no business consuming a previous turn's
 *                                   pending approval. Cross-task => 404, not
 *                                   403, so existence does not leak.
 *
 *  - ADMIN-ONLY (task tokens get 401, same gate as tools-api/credentials-api):
 *      GET  /api/approvals?status=&task_id=   list for the Web UI
 *      POST /api/approvals/:id/approve        { note? }
 *      POST /api/approvals/:id/deny           { reason? }
 *
 * The 401 on approve/deny is the single most important property of Part 2: a
 * task token that could resolve its own approval would make the gate theatre.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ApprovalLimitError,
  MAX_SUMMARY_LENGTH,
  isApprovalId,
  sanitizeApprovalText,
  type ApprovalRequest,
  type ApprovalStore,
  type ApprovalStatus,
  type SummarySource,
} from "./approvals.ts";
import { deny, resolveAuth } from "./auth.ts";
import type { TokenRegistry, TaskScope } from "./tokens.ts";
import type { ToolManifest, ToolRegistry } from "./tools.ts";

export interface ApprovalsApiOptions {
  approvals: ApprovalStore;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  /** Tool registry, used to VERIFY a task caller's `summary_source: "service"`. */
  registry?: ToolRegistry;
  /** Called once per created approval (Telegram / UI notification, Phase 3). */
  onCreated?: (approval: ApprovalRequest) => void;
}

const STATUSES: ReadonlySet<string> = new Set(["pending", "approved", "denied", "expired", "cancelled"]);
/** Body keys a task may set; scope/ownership keys are rejected outright. */
const SCOPE_KEYS: ReadonlySet<string> = new Set(["task_id", "root_id", "origin"]);
const CREATE_KEYS: ReadonlySet<string> = new Set([
  "summary",
  "details",
  "timeout_seconds",
  "summary_source",
  "tool_id",
  "tool_name",
  "tool_version",
  "args",
]);

/** Admin gate: task tokens and missing/invalid tokens alike get 401. */
function adminOnly(request: FastifyRequest, reply: FastifyReply, opts: ApprovalsApiOptions): boolean {
  const auth = resolveAuth(request, opts.adminToken, opts.tokens);
  if (auth?.kind !== "admin") {
    deny(reply);
    return false;
  }
  return true;
}

function notFound(reply: FastifyReply): void {
  reply.code(404).send({ error: "not found" });
}

/**
 * A task-token caller may only claim `summary_source: "service"` for a tool it
 * can actually see: the id/version must resolve to an ACTIVE, caller-visible
 * manifest that declares `requires_approval`. This is exactly what the
 * declarative gate in the worker sends; the agent-authored approvals MCP has no
 * registry-resolved tool id and can never qualify.
 */
function resolveServiceManifest(
  registry: ToolRegistry,
  scope: TaskScope,
  toolId: string,
  version: number,
): ToolManifest | null {
  const index = registry.getIndex(toolId);
  if (!index || index.status !== "active") return null;
  const visible =
    index.scope === "global" ||
    (index.scope === "conversation" && index.owner_root_id === scope.rootId) ||
    (index.scope === "task" && index.owner_task_id === scope.taskId);
  if (!visible) return null;
  const manifest = registry.get(toolId, version);
  if (!manifest || manifest.version !== version || manifest.requires_approval !== true) return null;
  return manifest;
}

export function registerApprovalsApi(app: FastifyInstance, opts: ApprovalsApiOptions): void {
  const { approvals } = opts;

  // Create. `task_id`/`root_id`/`origin` come from the token scope; a body
  // carrying them is rejected rather than silently ignored (an agent that
  // believes it can target another task must be told it cannot).
  app.post("/api/approvals", async (request, reply) => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);
    const body = request.body;
    if (body !== undefined && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const args = (body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(args)) {
      if (SCOPE_KEYS.has(key)) {
        return reply.code(400).send({ error: `${key} comes from the token scope and must not be sent in the body` });
      }
      if (!CREATE_KEYS.has(key)) return reply.code(400).send({ error: `unknown field: ${key}` });
    }
    // Approvals are requested BY the acting task. An admin token has no task
    // scope, so there is nothing a human could sensibly gate here.
    if (auth.kind !== "task") {
      return reply.code(400).send({ error: "approvals are created by the acting task token" });
    }
    const summary = sanitizeApprovalText(args.summary, MAX_SUMMARY_LENGTH);
    const toolVersion = args.tool_version;
    if (toolVersion !== undefined && (typeof toolVersion !== "number" || !Number.isInteger(toolVersion))) {
      return reply.code(400).send({ error: "tool_version must be an integer" });
    }
    let toolId = typeof args.tool_id === "string" && args.tool_id !== "" ? args.tool_id : null;
    let toolName = typeof args.tool_name === "string" ? args.tool_name : "tool";
    let resolvedSummary = summary;
    // "service" must be EARNED, never claimed. A task token may only set it
    // when tool_id/tool_version resolve to an active, caller-visible manifest
    // with requires_approval; summary/tool_name are then derived from that
    // manifest and the request body's values are ignored. Everything else —
    // notably the approvals MCP — is agent prose and is marked as such.
    const claimsService = args.summary_source === "service";
    let summarySource: SummarySource = "agent";
    if (claimsService) {
      const manifest =
        opts.registry && toolId && typeof toolVersion === "number"
          ? resolveServiceManifest(opts.registry, auth.scope, toolId, toolVersion)
          : null;
      if (!manifest) {
        return reply.code(403).send({
          error: 'summary_source "service" is reserved for an active, caller-visible tool manifest with requires_approval',
        });
      }
      summarySource = "service";
      toolId = manifest.id;
      toolName = manifest.name;
      resolvedSummary = sanitizeApprovalText(
        `${manifest.name} v${manifest.version}: ${manifest.description}`,
        MAX_SUMMARY_LENGTH,
      );
    }
    if (!resolvedSummary) return reply.code(400).send({ error: "summary is required" });
    // `details` is a convenience alias for agent callers; both are sanitized.
    const rawArgs = args.args ?? (args.details !== undefined ? { details: args.details } : undefined);
    try {
      const approval = approvals.create({
        task_id: auth.scope.taskId,
        root_id: auth.scope.rootId,
        origin: auth.scope.origin,
        tool_id: toolId,
        tool_name: toolName,
        tool_version: typeof toolVersion === "number" ? toolVersion : null,
        summary: resolvedSummary,
        summary_source: summarySource,
        args: rawArgs,
        timeout_seconds: args.timeout_seconds,
      });
      opts.onCreated?.(approval);
      return reply.code(201).send({ approval });
    } catch (error) {
      if (error instanceof ApprovalLimitError) {
        return reply.code(429).send({ error: error.message, scope: error.scope });
      }
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Long-poll. Ownership is checked against taskId; unknown and foreign ids
  // are indistinguishable (404).
  app.get("/api/approvals/:id/wait", async (request, reply) => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);
    const { id } = request.params as { id: string };
    if (!isApprovalId(id)) return notFound(reply);
    const approval = approvals.get(id);
    if (!approval) return notFound(reply);
    if (auth.kind === "task" && approval.task_id !== auth.scope.taskId) return notFound(reply);

    // Abort the wait when the client disconnects. The record stays pending:
    // disconnecting must not consume or expire somebody's approval.
    const controller = new AbortController();
    const onClose = (): void => controller.abort();
    reply.raw.on("close", onClose);
    try {
      const resolved = await approvals.waitForDecision(id, undefined, controller.signal);
      if (!resolved) return notFound(reply);
      return resolved;
    } finally {
      reply.raw.off("close", onClose);
    }
  });

  // Task-scoped cancellation for an ABORTED tool call. Unlike a long-poll
  // disconnect, an aborted `requestToolApproval` can never be resumed, so the
  // caller cancels it explicitly to free its MAX_PENDING_PER_TASK slot. Scoped
  // to the owning task; cross-task/unknown ids are indistinguishable (404).
  app.post("/api/approvals/:id/cancel", async (request, reply) => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);
    const { id } = request.params as { id: string };
    if (!isApprovalId(id)) return notFound(reply);
    const approval = approvals.get(id);
    if (!approval) return notFound(reply);
    if (auth.kind === "task" && approval.task_id !== auth.scope.taskId) return notFound(reply);
    const cancelled = approvals.cancel(id, "tool call aborted");
    if (!cancelled) return notFound(reply);
    return cancelled;
  });

  // Admin listing for the Web UI / Telegram catch-up.
  app.get("/api/approvals", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const query = request.query as { status?: string; task_id?: string; root_id?: string };
    if (query.status !== undefined && !STATUSES.has(query.status)) {
      return reply.code(400).send({ error: "status must be pending, approved, denied, expired or cancelled" });
    }
    const filter: { status?: ApprovalStatus; task_id?: string; root_id?: string } = {};
    if (query.status !== undefined) filter.status = query.status as ApprovalStatus;
    if (query.task_id !== undefined) filter.task_id = query.task_id;
    if (query.root_id !== undefined) filter.root_id = query.root_id;
    return { approvals: approvals.list(filter) };
  });

  app.post("/api/approvals/:id/approve", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const { id } = request.params as { id: string };
    const body = request.body;
    if (body !== undefined && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const note = (body as { note?: unknown } | undefined)?.note;
    if (note !== undefined && typeof note !== "string") return reply.code(400).send({ error: "note must be a string" });
    const existing = approvals.get(id);
    if (!existing) return notFound(reply);
    if (existing.status !== "pending") {
      return reply.code(409).send({ error: `approval ${id} is already ${existing.status}` });
    }
    const resolved = approvals.approve(id, { actor: "admin", note: note as string | undefined });
    if (!resolved) return notFound(reply);
    return resolved;
  });

  app.post("/api/approvals/:id/deny", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const { id } = request.params as { id: string };
    const body = request.body;
    if (body !== undefined && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const reason = (body as { reason?: unknown } | undefined)?.reason;
    if (reason !== undefined && typeof reason !== "string") {
      return reply.code(400).send({ error: "reason must be a string" });
    }
    const existing = approvals.get(id);
    if (!existing) return notFound(reply);
    if (existing.status !== "pending") {
      return reply.code(409).send({ error: `approval ${id} is already ${existing.status}` });
    }
    const resolved = approvals.deny(id, { actor: "admin", reason: reason as string | undefined });
    if (!resolved) return notFound(reply);
    return resolved;
  });
}