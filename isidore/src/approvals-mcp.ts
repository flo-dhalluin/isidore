/**
 * Builtin approvals MCP (Phase 2, docs/briefs/tool-plan.md section 2.2.2):
 * a minimal STATELESS streamable-HTTP JSON-RPC endpoint at POST /mcp/approvals,
 * mounted on the isidore app next to /mcp/tools and /mcp/files.
 *
 * It exposes one operation — `request_approval({ summary, details?,
 * timeout_seconds? })` — for an `extension` tool or a multi-step tool that
 * needs a human decision for ONE sub-action ("create_event needs approval,
 * list_events does not"). The request BLOCKS until a human resolves it or the
 * approval times out (default 120s, cap 600s).
 *
 * Trust model (section 2.2.3): the summary here is agent-authored prose gating
 * a real action, so every request is stored with `summary_source: "agent"` and
 * every surface must render it as unverified, next to the service-derived
 * facts (tool name, origin, task id). The declarative path
 * (`requires_approval` on a command manifest) is the trustworthy one; this MCP
 * is ADVISORY, for sub-action gating inside a tool a human already reviewed.
 *
 * Auth: `resolveAuth` (task Bearer token, like builtin:tools/builtin:files).
 * Scope — task_id/root_id/origin — comes ONLY from the token, never arguments.
 * Resolving an approval is NOT possible here: approve/deny are admin-only REST
 * routes, so a task token cannot self-approve.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  ApprovalLimitError,
  MAX_SUMMARY_LENGTH,
  sanitizeApprovalText,
  type ApprovalRequest,
  type ApprovalStore,
} from "./approvals.ts";
import { deny, resolveAuth, type Auth } from "./auth.ts";
import type { TokenRegistry } from "./tokens.ts";

export interface ApprovalsMcpOptions {
  approvals: ApprovalStore;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  /** Called once per created approval (Telegram / UI notification, Phase 3). */
  onCreated?: (approval: ApprovalRequest) => void;
}

type Caller = NonNullable<Auth>;

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "isidore-approvals", version: "0.1.0" };

const REQUEST_KEYS: ReadonlySet<string> = new Set(["summary", "details", "timeout_seconds"]);

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function rpcResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function assertArgs(args: unknown, allowed: ReadonlySet<string>, required: string[] = []): Record<string, unknown> {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be an object");
  const record = args as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    // task_id/root_id/origin (and anything else) can never be smuggled in here.
    if (!allowed.has(key)) throw new Error(`unknown argument: ${key}`);
  }
  for (const key of required) {
    if (record[key] === undefined) throw new Error(`missing required argument: ${key}`);
  }
  return record;
}

/** Human-readable outcome text for the tool result, never HTML/markdown. */
function decisionText(approval: ApprovalRequest): string {
  switch (approval.status) {
    case "approved":
      return `Approved by ${approval.resolved_by ?? "a human"}${approval.reason ? `: ${approval.reason}` : ""}`;
    case "denied":
      return `Action denied by user${approval.reason ? `: ${approval.reason}` : ""}`;
    case "cancelled":
      return `Approval cancelled${approval.reason ? `: ${approval.reason}` : ""}`;
    case "expired":
      return `Approval expired without a decision${approval.reason ? ` (${approval.reason})` : ""} — ask the user, then retry`;
    default:
      return `Approval is still ${approval.status}`;
  }
}

const TOOL_DEFINITIONS = [
  {
    name: "request_approval",
    description:
      "Ask a human to approve a specific action before you perform it. Blocks until a human resolves it or the approval expires (default 120s, max 600s). Your summary is shown as an UNVERIFIED agent description: state what will actually happen. Returns the decision; do NOT perform the action if it was not approved.",
    inputSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "What you are asking approval for, e.g. \"Create event 'Dentist' on 2026-11-25 14:00\"",
        },
        details: {
          type: "object",
          description: "Optional structured details of the action (parameters, target), shown next to the summary",
        },
        timeout_seconds: {
          type: "integer",
          description: "How long to wait for a human decision (default 120, max 600)",
        },
      },
      required: ["summary"],
    },
  },
];

async function requestApproval(
  opts: ApprovalsMcpOptions,
  args: Record<string, unknown>,
  caller: Caller,
  signal?: AbortSignal,
): Promise<{ approval: ApprovalRequest; text: string; isError: boolean }> {
  if (caller.kind !== "task") throw new Error("approvals are requested by the acting task token");
  const summary = sanitizeApprovalText(args.summary, MAX_SUMMARY_LENGTH);
  if (!summary) throw new Error("summary is required");
  const details = args.details;
  if (details !== undefined && (typeof details !== "object" || details === null || Array.isArray(details))) {
    throw new Error("details must be an object");
  }
  const approval = opts.approvals.create({
    task_id: caller.scope.taskId,
    root_id: caller.scope.rootId,
    origin: caller.scope.origin,
    // No tool identity: the agent is asking on its own behalf, and claiming a
    // tool name would let it impersonate a reviewed tool's authority.
    tool_id: null,
    tool_name: "approvals",
    tool_version: null,
    summary,
    summary_source: "agent",
    args: details === undefined ? undefined : { details },
    timeout_seconds: args.timeout_seconds,
  });
  opts.onCreated?.(approval);
  let resolved = (await opts.approvals.waitForDecision(approval.id, undefined, signal)) ?? approval;
  // This RPC is stateless and non-resumable: a client disconnect aborts the
  // wait, so cancel the record instead of leaving it pending until expiry.
  if (signal?.aborted && resolved.status === "pending") {
    resolved = opts.approvals.cancel(approval.id, "request_approval client disconnected") ?? resolved;
  }
  return { approval: resolved, text: decisionText(resolved), isError: resolved.status !== "approved" };
}

// --- JSON-RPC dispatch -------------------------------------------------------

async function callTool(
  opts: ApprovalsMcpOptions,
  name: unknown,
  rawArgs: unknown,
  caller: Caller,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let payload: unknown;
  let isError = false;
  switch (name) {
    case "request_approval": {
      const outcome = await requestApproval(opts, assertArgs(rawArgs, REQUEST_KEYS, ["summary"]), caller, signal);
      payload = { approval: outcome.approval, decision: outcome.approval.status, message: outcome.text };
      isError = outcome.isError;
      break;
    }
    default:
      // Unknown tool name is a protocol error per the MCP spec.
      return rpcError(null, -32602, `unknown tool: ${String(name)}`);
  }
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

/** Handle one JSON-RPC message; null means "notification, acknowledge with 202". */
async function handleMessage(
  opts: ApprovalsMcpOptions,
  message: unknown,
  caller: Caller,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "invalid request");
  }
  const msg = message as JsonRpcMessage;
  const isRequest = "id" in msg;
  const id = (msg.id ?? null) as string | number | null;
  if (typeof msg.method !== "string") {
    return isRequest ? rpcError(id, -32600, "invalid request") : null;
  }
  if (!isRequest) return null; // notifications/initialized, notifications/cancelled, ...
  switch (msg.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOL_DEFINITIONS });
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params !== "object" || params === null) return rpcError(id, -32602, "invalid params");
      try {
        const result = await callTool(opts, params.name, params.arguments, caller, signal);
        // callTool returns a JSON-RPC error object for unknown names.
        if ("error" in result) return { ...result, id };
        return rpcResult(id, result);
      } catch (error) {
        // Execution errors are MCP results with isError, not protocol errors.
        const message = error instanceof Error ? error.message : String(error);
        return rpcResult(id, {
          content: [{ type: "text", text: message }],
          isError: true,
          ...(error instanceof ApprovalLimitError ? { structuredContent: { error: message, scope: error.scope } } : {}),
        });
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${msg.method}`);
  }
}

/**
 * Register the stateless approvals MCP on the isidore app. Called by createApp
 * after the approval store exists; workers reach it through the builtin
 * `approvals` manifest with their ISIDORE_TASK_TOKEN as the Bearer.
 */
export function registerApprovalsMcp(app: FastifyInstance, opts: ApprovalsMcpOptions): void {
  const methodNotAllowed = (_request: unknown, reply: FastifyReply): void => {
    reply.code(405).header("Allow", "POST").send({ error: "method not allowed; use POST (stateless streamable HTTP)" });
  };
  app.get("/mcp/approvals", methodNotAllowed);
  app.delete("/mcp/approvals", methodNotAllowed);

  app.post("/mcp/approvals", async (request, reply) => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);
    // Mcp-Session-Id (if any) is deliberately ignored: the endpoint is stateless.
    const body = request.body;
    reply.type("application/json");
    // A client disconnect must abort `waitForDecision` and cancel the pending
    // record: the stateless RPC cannot resume, so leaving it pending would
    // consume a slot until expiry.
    const controller = new AbortController();
    const onClose = (): void => controller.abort();
    reply.raw.on("close", onClose);
    try {
      if (Array.isArray(body)) {
        if (body.length === 0) return rpcError(null, -32600, "invalid request: empty batch");
        const responses: Record<string, unknown>[] = [];
        for (const message of body) {
          const response = await handleMessage(opts, message, auth, controller.signal);
          if (response) responses.push(response);
        }
        if (responses.length === 0) return reply.code(202).send();
        return responses;
      }
      const response = await handleMessage(opts, body, auth, controller.signal);
      if (!response) return reply.code(202).send();
      return response;
    } finally {
      reply.raw.off("close", onClose);
    }
  });
}