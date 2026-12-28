/**
 * Browser handoff bridge (Phase 2 of the extension-based browser MCP brief).
 *
 * The task's browser MCP (`/mcp/browser`) is reverse-proxied to the browser
 * container's `/mcp` front-end with the task's identity headers and the
 * loopback control secret. Two tools are intercepted locally:
 *
 *  - `browser_handoff` starts a human handoff upstream, creates a
 *    `browser_handoff` approval (shown in the UI / Telegram with a live-view
 *    link), waits for the human decision, then ends the upstream handoff,
 *    closes interactive VNC tunnels, and returns the resulting page state.
 *  - `browser_evaluate` requires an explicit human approval BEFORE the call
 *    is ever forwarded upstream.
 *
 * All other MCP traffic (initialize, tools/list, snapshot/click/...) passes
 * straight through, preserving `Mcp-Session-Id` so the browser front-end keeps
 * one agent identity per task.
 */
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  MAX_DETAILS_LENGTH,
  MAX_SUMMARY_LENGTH,
  normalizeApprovalTimeout,
  sanitizeApprovalText,
  type ApprovalRequest,
  type ApprovalStatus,
  type ApprovalStore,
} from "./approvals.ts";
import { deny, resolveAuth, type Auth } from "./auth.ts";
import type { LiveViewTokenRegistry } from "./live-view-tokens.ts";
import { rootId, type TaskStore } from "./store.ts";
import type { TaskScope, TokenRegistry } from "./tokens.ts";

export interface ActiveHandoff {
  approvalId: string;
  taskId: string;
  rootId: string;
  startedAtMs: number;
  reason: string;
  instructions?: string;
}

export interface BrowserHandoffAuditEntry {
  action: "browser_handoff";
  task_id: string;
  approval_id: string;
  status: ApprovalStatus | undefined;
  reason: string;
  duration_ms: number;
  url: string | null;
  title: string | null;
  before_screenshot_bytes: number;
  after_screenshot_bytes: number;
}

type UpstreamTarget =
  | ((taskId: string) => string | null)
  | string
  | undefined;

export interface BrowserHandoffManagerOptions {
  approvals: ApprovalStore;
  liveViewTokens?: LiveViewTokenRegistry;
  tokens?: TokenRegistry;
  adminToken?: string;
  controlSecret?: string;
  controlSecretFile?: string | null;
  isExtensionEnabledForTask?: (taskId: string, rootId: string) => boolean;
  getUpstreamUrl?: (taskId: string) => string | null;
  getUpstreamBase?: (taskId: string) => string | null;
  getUpstreamBaseUrl?: (taskId: string) => string | null;
  upstreamBase?: UpstreamTarget;
  upstreamBaseUrl?: UpstreamTarget;
  upstreamUrl?: UpstreamTarget;
  onApprovalCreated?: (approval: ApprovalRequest) => void;
  onCreated?: (approval: ApprovalRequest) => void;
  audit?: (entry: BrowserHandoffAuditEntry) => unknown;
  vncProxy?: { closeControlSockets?: (taskId: string) => void };
  closeControlSockets?: (taskId: string) => void;
  onCloseControlSockets?: (taskId: string) => void;
  store?: TaskStore;
  now?: () => number;
  fetch?: typeof fetch;
}

export interface BrowserHandoffRoutesOptions extends BrowserHandoffManagerOptions {
  manager?: BrowserHandoffManager;
}

interface TaskContext {
  taskId: string;
  rootId: string;
  origin: string;
}

interface UpstreamResponse {
  status: number;
  headers: Headers;
  text: string;
}

interface ParsedUpstreamResponse extends UpstreamResponse {
  body: unknown;
  bodyJson: Record<string, unknown> | null;
  ok: boolean;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

const HANDOFF_NOTE = "Call browser_snapshot before using any element refs.";
const HANDOFF_LIVE_VIEW_SUFFIX = "/browser/viewer";

function headerFirst(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function rpcResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(text: string, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function toolError(message: string): Record<string, unknown> {
  return toolResult(message, true);
}

function parseMaybeJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asBytes(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.startsWith("data:")) {
    const comma = value.indexOf(",");
    if (comma !== -1) {
      const meta = value.slice(0, comma);
      const data = value.slice(comma + 1);
      try {
        if (meta.includes(";base64")) return Buffer.from(data, "base64").length;
        return Buffer.byteLength(decodeURIComponent(data), "utf8");
      } catch {
        return Buffer.byteLength(data, "utf8");
      }
    }
  }
  return undefined;
}

function pickBytes(candidates: unknown[]): number {
  for (const candidate of candidates) {
    const bytes = asBytes(candidate);
    if (bytes !== undefined) return bytes;
  }
  return 0;
}

function extractError(item: ParsedUpstreamResponse | null): string {
  if (!item) return "browser upstream unavailable";
  const body = item.bodyJson;
  if (body && typeof body.error === "string" && body.error) return body.error;
  if (item.text.trim()) return item.text.trim().slice(0, 500);
  return `browser upstream returned HTTP ${item.status}`;
}

function isSpecialMessage(message: unknown): boolean {
  const msg = asRecord(message);
  if (!msg || msg.method !== "tools/call") return false;
  const params = asRecord(msg.params);
  return params?.name === "browser_handoff" || params?.name === "browser_evaluate";
}

export class BrowserHandoffManager {
  /** Active handoffs keyed by task id. Public for status/inspection/tests. */
  readonly activeHandoffs = new Map<string, ActiveHandoff>();
  readonly options: BrowserHandoffManagerOptions;
  readonly approvals: ApprovalStore;
  readonly liveViewTokens?: LiveViewTokenRegistry;
  readonly tokens?: TokenRegistry;
  readonly adminToken?: string;
  readonly controlSecret: string;
  readonly controlSecretFile: string | null;
  readonly store?: TaskStore;

  private readonly pendingHandoffs = new Set<string>();
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;

  constructor(options: BrowserHandoffManagerOptions) {
    this.options = options;
    this.approvals = options.approvals;
    this.liveViewTokens = options.liveViewTokens;
    this.tokens = options.tokens;
    this.adminToken = options.adminToken;
    this.controlSecret = options.controlSecret ?? "";
    this.controlSecretFile = options.controlSecretFile ?? null;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    const injectedFetch = options.fetch;
    this.fetchFn = injectedFetch
      ? (input, init) => injectedFetch(input, init)
      : (input, init) => fetch(input, init);
  }

  /**
   * Resolve the control secret per request: the explicit env/setting wins,
   * otherwise the shared file is read dynamically so isidore may start before
   * browser-extension generates it (compose shared volume, like scheduler-auth).
   */
  resolveControlSecret(): string {
    if (this.controlSecret) return this.controlSecret;
    if (this.controlSecretFile) {
      try {
        return readFileSync(this.controlSecretFile, "utf8").trim();
      } catch {
        return "";
      }
    }
    return "";
  }

  isHandoffActive(taskId: string): boolean {
    return this.activeHandoffs.has(taskId);
  }

  getActiveHandoff(taskId: string): ActiveHandoff | null {
    return this.activeHandoffs.get(taskId) ?? null;
  }

  /** Normalise the configured upstream base URL (without a trailing slash). */
  getUpstreamBase(taskId: string): string | null {
    const opts = this.options;
    let target: string | null = null;
    if (typofFn(opts.getUpstreamUrl)) target = opts.getUpstreamUrl(taskId);
    else if (typofFn(opts.getUpstreamBase)) target = opts.getUpstreamBase(taskId);
    else if (typofFn(opts.getUpstreamBaseUrl)) target = opts.getUpstreamBaseUrl(taskId);
    else if (typeof opts.upstreamBase === "function") target = opts.upstreamBase(taskId);
    else if (typeof opts.upstreamBase === "string") target = opts.upstreamBase;
    else if (typeof opts.upstreamBaseUrl === "function") target = opts.upstreamBaseUrl(taskId);
    else if (typeof opts.upstreamBaseUrl === "string") target = opts.upstreamBaseUrl;
    else if (typeof opts.upstreamUrl === "function") target = opts.upstreamUrl(taskId);
    else if (typeof opts.upstreamUrl === "string") target = opts.upstreamUrl;
    if (!target) return null;
    const trimmed = target.replace(/\/+$/, "");
    return trimmed || null;
  }

  private emitApproval(approval: ApprovalRequest): void {
    const callback = this.options.onApprovalCreated ?? this.options.onCreated;
    if (!callback) return;
    try {
      callback(approval);
    } catch {
      // A notification hook failure must never wedge the waiting tool call.
    }
  }

  private emitAudit(entry: BrowserHandoffAuditEntry): void {
    try {
      this.options.audit?.(entry);
    } catch {
      // Auditing failures are non-fatal.
    }
  }

  private closeControlVnc(taskId: string): void {
    try {
      if (this.options.onCloseControlSockets) {
        this.options.onCloseControlSockets(taskId);
      } else if (this.options.vncProxy?.closeControlSockets) {
        this.options.vncProxy.closeControlSockets(taskId);
      } else {
        this.options.closeControlSockets?.(taskId);
      }
    } catch {
      // best-effort teardown
    }
  }

  private resolveTaskContext(
    request: FastifyRequest,
    caller: Auth | null | undefined,
  ): TaskContext | null {
    const raw = caller as ({ kind?: string; scope?: TaskScope } & Partial<Auth>) | null | undefined;
    if (!raw) return null;
    const scope = raw.scope;
    if (raw.kind === "task") {
      if (!scope) return null;
      return { taskId: scope.taskId, rootId: scope.rootId, origin: scope.origin };
    }
    if (raw.kind === "admin") {
      const headerTask = headerFirst(request.headers["x-isidore-task-id"]);
      const headerRoot = headerFirst(request.headers["x-isidore-root-id"]);
      const taskId = scope?.taskId ?? headerTask ?? "admin";
      const rootIdValue = scope?.rootId ?? headerRoot ?? taskId;
      const origin = scope?.origin ?? "admin";
      return { taskId, rootId: rootIdValue, origin };
    }
    return null;
  }

  private async fetchRaw(
    url: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<UpstreamResponse> {
    const { timeoutMs = 30_000, signal: externalSignal, ...rest } = init;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref?.();
    const combinedSignal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const response = await this.fetchFn(url, {
        ...rest,
        redirect: "manual",
        signal: combinedSignal,
      });
      if (response.status >= 300 && response.status < 400) {
        try {
          await response.body?.cancel();
        } catch {
          // body already gone
        }
        throw new Error(`browser upstream redirect blocked (HTTP ${response.status})`);
      }
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fetch a noVNC static asset with redirects blocked and a short timeout. */
  async fetchNovnc(url: string, method: "GET" | "HEAD"): Promise<Response> {
    return this.fetchFn(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  }

  async controlRequest(
    taskId: string,
    path: string,
    init: { method?: string; json?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ParsedUpstreamResponse> {
    const base = this.getUpstreamBase(taskId);
    if (!base) throw new Error("browser upstream unavailable");
    const method = init.method ?? (init.json === undefined ? "GET" : "POST");
    const headers: Record<string, string> = {
      "X-Browser-Control-Secret": this.resolveControlSecret(),
    };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    const response = await this.fetchRaw(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      timeoutMs: init.timeoutMs ?? 15_000,
    });
    const bodyValue = parseMaybeJson(response.text);
    const bodyJson = asRecord(bodyValue);
    return {
      ...response,
      body: bodyValue,
      bodyJson,
      ok: response.status >= 200 && response.status < 300,
    };
  }

  private mcpHeaders(
    taskId: string,
    rootIdValue: string,
    request: FastifyRequest,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "X-Isidore-Task-Id": taskId,
      "X-Isidore-Root-Id": rootIdValue,
      "X-Browser-Control-Secret": this.resolveControlSecret(),
    };
    const session = headerFirst(request.headers["mcp-session-id"]);
    if (session) headers["Mcp-Session-Id"] = session;
    return headers;
  }

  private async forwardMcpRaw(
    base: string,
    method: string,
    payload: unknown,
    context: TaskContext,
    request: FastifyRequest,
    options: { signal?: AbortSignal; reply?: FastifyReply } = {},
  ): Promise<UpstreamResponse> {
    const headers = this.mcpHeaders(context.taskId, context.rootId, request);
    let body: string | undefined;
    if (payload !== undefined && method !== "DELETE") {
      headers["Content-Type"] = "application/json";
      body = typeof payload === "string" ? payload : JSON.stringify(payload);
    }
    const response = await this.fetchRaw(`${base}/mcp`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: 120_000,
    });
    const session = response.headers.get("mcp-session-id");
    if (session && options.reply) options.reply.header("Mcp-Session-Id", session);
    return response;
  }

  private sendUpstreamReply(reply: FastifyReply, response: UpstreamResponse): unknown {
    const session = response.headers.get("mcp-session-id");
    if (session) reply.header("Mcp-Session-Id", session);
    const contentType = response.headers.get("content-type");
    if (response.status === 204 || response.text === "") {
      return reply.code(response.status).send();
    }
    const trimmed = response.text.trim();
    if (
      (contentType && contentType.toLowerCase().includes("json")) ||
      trimmed.startsWith("{") ||
      trimmed.startsWith("[")
    ) {
      try {
        return reply
          .code(response.status)
          .type(contentType ?? "application/json")
          .send(JSON.parse(trimmed));
      } catch {
        // fall through to raw text
      }
    }
    if (contentType) reply.type(contentType);
    return reply.code(response.status).send(response.text);
  }

  async handleMcpRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    caller: Auth | null | undefined,
  ): Promise<unknown> {
    let auth = caller;
    if (auth === undefined && this.tokens && this.adminToken) {
      auth = resolveAuth(request, this.adminToken, this.tokens);
    }
    if (!auth) return deny(reply);

    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD") {
      reply.header("Allow", "POST, DELETE");
      return reply.code(405).send({ error: "method not allowed; use POST (streamable HTTP MCP)" });
    }
    if (method !== "POST" && method !== "DELETE") {
      reply.header("Allow", "POST, DELETE");
      return reply.code(405).send({ error: "method not allowed; use POST (streamable HTTP MCP)" });
    }

    const context = this.resolveTaskContext(request, auth);
    if (!context) return deny(reply);
    if (
      auth.kind === "task" &&
      this.options.isExtensionEnabledForTask &&
      !this.options.isExtensionEnabledForTask(context.taskId, context.rootId)
    ) {
      return reply.code(403).send({ error: "browser extension is not enabled for this task" });
    }
    const base = this.getUpstreamBase(context.taskId);
    if (!base) {
      if (method === "DELETE") return reply.code(503).send({ error: "browser upstream unavailable" });
      return reply.code(503).send(rpcError(null, -32000, "browser upstream unavailable"));
    }

    try {
      if (method === "DELETE") {
        const response = await this.forwardMcpRaw(base, "DELETE", undefined, context, request);
        return this.sendUpstreamReply(reply, response);
      }

      const body = request.body;
      if (body === undefined || body === null) {
        return reply.code(400).send(rpcError(null, -32700, "invalid request: missing body"));
      }

      const controller = new AbortController();
      const onClose = (): void => controller.abort();
      if (reply.raw && typeof reply.raw.on === "function") reply.raw.on("close", onClose);
      try {
        if (Array.isArray(body)) {
          if (body.length === 0) {
            return reply.code(400).send(rpcError(null, -32600, "invalid request: empty batch"));
          }
          if (!body.some((message) => isSpecialMessage(message))) {
            const response = await this.forwardMcpRaw(
              base,
              "POST",
              body,
              context,
              request,
              { signal: controller.signal, reply },
            );
            return this.sendUpstreamReply(reply, response);
          }
          const responses: unknown[] = [];
          for (const message of body) {
            if (controller.signal.aborted) break;
            const response = await this.handleRpcMessage(
              message,
              context,
              base,
              request,
              reply,
              controller.signal,
            );
            if (response !== null) responses.push(response);
          }
          if (responses.length === 0) return reply.code(202).send();
          return reply.type("application/json").send(responses);
        }

        if (!isSpecialMessage(body)) {
          const response = await this.forwardMcpRaw(
            base,
            "POST",
            body,
            context,
            request,
            { signal: controller.signal, reply },
          );
          return this.sendUpstreamReply(reply, response);
        }

        const response = await this.handleRpcMessage(
          body,
          context,
          base,
          request,
          reply,
          controller.signal,
        );
        if (response === null) return reply.code(202).send();
        return reply.type("application/json").send(response);
      } finally {
        if (reply.raw && typeof reply.raw.off === "function") reply.raw.off("close", onClose);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      request.log?.warn?.({ err: error }, "browser handoff: upstream request failed");
      if (method === "DELETE") return reply.code(502).send({ error: "browser upstream unreachable" });
      return reply.code(502).send(rpcError(null, -32000, `browser upstream unreachable: ${message}`));
    }
  }

  private async handleRpcMessage(
    message: unknown,
    context: TaskContext,
    base: string,
    request: FastifyRequest,
    reply: FastifyReply,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const msg = asRecord(message) as JsonRpcMessage | null;
    if (!msg) return rpcError(null, -32600, "invalid request");
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = (msg.id ?? null) as string | number | null;
    if (typeof msg.method !== "string") {
      return hasId ? rpcError(id, -32600, "invalid request") : null;
    }
    if (!hasId) {
      if (!isSpecialMessage(msg)) {
        try {
          await this.forwardMcpRaw(base, "POST", msg, context, request, { signal, reply });
        } catch {
          // notifications never produce a response
        }
      }
      return null;
    }

    if (msg.method === "tools/call") {
      const params = asRecord(msg.params);
      if (!params) return rpcError(id, -32602, "invalid params");
      const name = params.name;
      if (
        (name === "browser_handoff" || name === "browser_evaluate") &&
        params.arguments !== undefined
      ) {
        const rawArgs = params.arguments;
        if (
          typeof rawArgs !== "object" ||
          rawArgs === null ||
          Array.isArray(rawArgs)
        ) {
          return rpcError(id, -32602, "invalid arguments");
        }
      }
      const args = asRecord(params.arguments) ?? {};
      if (name === "browser_handoff") {
        const result = await this.runBrowserHandoff(context, args, signal);
        return rpcResult(id, result);
      }
      if (name === "browser_evaluate") {
        const approved = await this.approveEvaluate(context, args, signal);
        if (!approved.approved) {
          return rpcResult(id, toolError(approved.message));
        }
        const forwarded = await this.forwardMcpRaw(base, "POST", msg, context, request, {
          signal,
          reply,
        });
        if (forwarded.status === 202 || !forwarded.text.trim()) return null;
        const parsed = parseMaybeJson(forwarded.text);
        if (parsed && typeof parsed === "object") {
          if (forwarded.status >= 400) reply.code(forwarded.status);
          return parsed as Record<string, unknown>;
        }
        return rpcResult(id, toolError(forwarded.text || "browser upstream error"));
      }
    }

    const forwarded = await this.forwardMcpRaw(base, "POST", msg, context, request, {
      signal,
      reply,
    });
    if (forwarded.status === 202 || !forwarded.text.trim()) return null;
    const parsed = parseMaybeJson(forwarded.text);
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    return rpcError(id, -32603, forwarded.text || "browser upstream error");
  }

  private async approveEvaluate(
    context: TaskContext,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ approved: boolean; message: string }> {
    let approval: ApprovalRequest;
    try {
      approval = this.approvals.create({
        task_id: context.taskId,
        root_id: context.rootId,
        origin: context.origin,
        tool_id: null,
        tool_name: "browser_evaluate",
        tool_version: null,
        summary: "Evaluate JavaScript in browser page",
        summary_source: "agent",
        args: { script: args.script, ref: args.ref },
      });
    } catch (error) {
      return {
        approved: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    this.emitApproval(approval);
    let resolved = await this.approvals.waitForDecision(approval.id, undefined, signal);
    if (signal?.aborted && resolved?.status === "pending") {
      resolved = this.approvals.cancel(approval.id, "browser_evaluate client disconnected") ?? resolved;
    }
    if (resolved?.status === "approved") {
      return { approved: true, message: "approved" };
    }
    const status = resolved?.status ?? "cancelled";
    const reason = resolved?.reason ? ` (${resolved.reason})` : "";
    return {
      approved: false,
      message: `Evaluate JavaScript not approved: ${status}${reason}`,
    };
  }

  private async runBrowserHandoff(
    context: TaskContext,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { taskId, rootId: rootIdValue, origin } = context;
    if (this.activeHandoffs.has(taskId) || this.pendingHandoffs.has(taskId)) {
      return toolError("a browser handoff is already active for this task");
    }

    const rawReason = args.reason;
    if (typeof rawReason !== "string") {
      return toolError("reason is required and must be a non-empty string");
    }
    const reason = sanitizeApprovalText(rawReason, MAX_SUMMARY_LENGTH);
    if (!reason) {
      return toolError("reason is required and must be a non-empty string");
    }
    let instructions: string | undefined;
    if (args.instructions !== undefined && args.instructions !== null) {
      if (typeof args.instructions !== "string") {
        return toolError("instructions must be a string");
      }
      const cleaned = sanitizeApprovalText(args.instructions, MAX_DETAILS_LENGTH);
      if (cleaned) instructions = cleaned;
    }
    const rawTimeout = args.timeout;
    let timeout = 120;
    if (rawTimeout !== undefined && rawTimeout !== null) {
      try {
        timeout = normalizeApprovalTimeout(rawTimeout);
      } catch {
        return toolError("timeout must be a positive integer (seconds)");
      }
    }

    this.pendingHandoffs.add(taskId);
    let startedUpstream = false;
    let startedAtMs = this.now();
    let modeResponse: ParsedUpstreamResponse | null = null;
    let approval: ApprovalRequest | undefined;
    let resolved: ApprovalRequest | null = null;
    let failure: Error | undefined;
    let endBody: Record<string, unknown> | null = null;

    try {
      try {
        modeResponse = await this.controlRequest(taskId, "/control/mode", {
          method: "POST",
          json: {
            mode: "handoff",
            reason,
            ...(instructions !== undefined ? { instructions } : {}),
            timeout,
          },
        });
        if (!modeResponse.ok) {
          throw new Error(extractError(modeResponse));
        }
        startedUpstream = true;
        startedAtMs = this.now();

        const liveViewPath = `/api/tasks/${encodeURIComponent(taskId)}${HANDOFF_LIVE_VIEW_SUFFIX}`;
        approval = this.approvals.create({
          task_id: taskId,
          root_id: rootIdValue,
          origin,
          tool_id: null,
          tool_name: "browser_handoff",
          tool_version: null,
          summary: reason,
          summary_source: "agent",
          kind: "browser_handoff",
          handoff: {
            task_id: taskId,
            mode: "handoff",
            live_view_path: liveViewPath,
            ...(instructions !== undefined ? { instructions } : {}),
          },
          args: {
            reason,
            ...(instructions ? { instructions } : {}),
            live_view_path: liveViewPath,
          },
          timeout_seconds: timeout,
        });
        this.activeHandoffs.set(taskId, {
          approvalId: approval.id,
          taskId,
          rootId: rootIdValue,
          startedAtMs,
          reason,
          ...(instructions !== undefined ? { instructions } : {}),
        });
        this.emitApproval(approval);

        resolved = await this.approvals.waitForDecision(approval.id, undefined, signal);
        if (signal?.aborted && resolved?.status === "pending") {
          resolved = this.approvals.cancel(approval.id, "browser_handoff client disconnected") ?? resolved;
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }

      if (startedUpstream) {
        this.closeControlVnc(taskId);
        try {
          const endResponse = await this.controlRequest(taskId, "/control/handoff/end", {
            method: "POST",
            json: {
              completed: resolved?.status === "approved",
              reason: resolved?.reason,
            },
          });
          if (endResponse.ok) endBody = endResponse.bodyJson;
        } catch {
          // Best-effort end-of-handoff notification; the approval decision and
          // local cleanup still stand even if the browser container vanished.
        }
      }
    } finally {
      // Keep both locks held until /control/handoff/end has completed so a
      // racing browser_handoff cannot start while the upstream is still in
      // handoff mode.
      if (approval) this.activeHandoffs.delete(taskId);
      this.pendingHandoffs.delete(taskId);
    }

    if (!approval) {
      return toolError(failure?.message ?? "browser handoff failed");
    }

    const completed = resolved?.status === "approved";
    const endResult = asRecord(endBody?.result);
    const url =
      typeof endBody?.url === "string"
        ? endBody.url
        : typeof endResult?.url === "string"
          ? endResult.url
          : null;
    const title =
      typeof endBody?.title === "string"
        ? endBody.title
        : typeof endResult?.title === "string"
          ? endResult.title
          : null;
    const durationMs = Math.max(0, this.now() - startedAtMs);
    const modeHandoff = asRecord(asRecord(modeResponse?.body)?.handoff);
    const endAudit = asRecord(endBody?.audit);
    const beforeScreenshotBytes = pickBytes([
      endBody?.before_screenshot_bytes,
      endResult?.before_screenshot_bytes,
      endAudit?.before_screenshot_bytes,
      endBody?.beforeScreenshot,
      endResult?.beforeScreenshot,
      modeHandoff?.before_screenshot_bytes,
      modeHandoff?.beforeScreenshot,
      asRecord(modeResponse?.bodyJson)?.beforeScreenshot,
    ]);
    const afterScreenshotBytes = pickBytes([
      endBody?.after_screenshot_bytes,
      endResult?.after_screenshot_bytes,
      endAudit?.after_screenshot_bytes,
      endBody?.afterScreenshot,
      endResult?.afterScreenshot,
      endBody?.screenshot_bytes,
    ]);

    this.emitAudit({
      action: "browser_handoff",
      task_id: taskId,
      approval_id: approval.id,
      status: resolved?.status,
      reason,
      duration_ms: durationMs,
      url,
      title,
      before_screenshot_bytes: beforeScreenshotBytes,
      after_screenshot_bytes: afterScreenshotBytes,
    });

    if (failure) return toolError(failure.message);
    const payload = {
      completed,
      status: resolved?.status ?? null,
      url,
      title,
      note: HANDOFF_NOTE,
    };
    return toolResult(JSON.stringify(payload), !completed);
  }
}

// Small helper that avoids repeated typeof guards while narrowing callbacks.
function typofFn(value: unknown): value is (taskId: string) => string | null {
  return typeof value === "function";
}

// ---------------------------------------------------------------------------
// REST routes
// ---------------------------------------------------------------------------

export function registerBrowserHandoffRoutes(
  app: FastifyInstance,
  opts: BrowserHandoffRoutesOptions,
): BrowserHandoffManager {
  const manager = opts.manager ?? new BrowserHandoffManager(opts);
  const approvals = opts.approvals ?? manager.approvals;
  const liveViewTokens = opts.liveViewTokens ?? manager.liveViewTokens;
  const tokens = opts.tokens ?? manager.tokens;
  const adminToken = opts.adminToken ?? manager.adminToken;
  const store = opts.store ?? manager.store;

  const requireAdmin = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (!tokens || !adminToken) {
      deny(reply);
      return false;
    }
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") {
      deny(reply);
      return false;
    }
    return true;
  };

  const decodeTaskId = (request: FastifyRequest, reply: FastifyReply): string | null => {
    const { taskId: rawTaskId } = request.params as { taskId: string };
    try {
      return decodeURIComponent(rawTaskId);
    } catch {
      reply.code(400).send({ error: "invalid task id" });
      return null;
    }
  };

  const managerControlRequest = (
    taskId: string,
    path: string,
    init: { method?: string; json?: unknown } = {},
  ): Promise<ParsedUpstreamResponse> => manager.controlRequest(taskId, path, init);

  // --- /mcp/browser (JSON-RPC streamable HTTP) -----------------------------
  if (!app.hasRoute({ method: "POST", url: "/mcp/browser" })) {
    app.post("/mcp/browser", async (request, reply) => {
      if (!tokens || !adminToken) return deny(reply);
      const auth = resolveAuth(request, adminToken, tokens);
      if (!auth) return deny(reply);
      return manager.handleMcpRequest(request, reply, auth);
    });
  }
  if (!app.hasRoute({ method: "GET", url: "/mcp/browser" })) {
    app.get("/mcp/browser", async (_request, reply) =>
      reply.code(405).header("Allow", "POST, DELETE").send({
        error: "method not allowed; use POST (streamable HTTP MCP)",
      }),
    );
  }
  if (!app.hasRoute({ method: "DELETE", url: "/mcp/browser" })) {
    app.delete("/mcp/browser", async (request, reply) => {
      if (!tokens || !adminToken) return deny(reply);
      const auth = resolveAuth(request, adminToken, tokens);
      if (!auth) return deny(reply);
      return manager.handleMcpRequest(request, reply, auth);
    });
  }

  // --- GET /api/tasks/:taskId/browser/status -------------------------------
  app.get("/api/tasks/:taskId/browser/status", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const taskId = decodeTaskId(request, reply);
    if (taskId === null) return;
    let upstreamStatus: Record<string, unknown> | null = null;
    try {
      const upstream = await managerControlRequest(taskId, "/control/status", { method: "GET" });
      if (upstream.ok) upstreamStatus = upstream.bodyJson;
    } catch {
      // Fall back to local handoff state if the browser service is unreachable.
    }
    const handoff = manager.getActiveHandoff(taskId);
    const liveViewPath = `/api/tasks/${encodeURIComponent(taskId)}${HANDOFF_LIVE_VIEW_SUFFIX}`;
    const status: Record<string, unknown> = {
      ...(upstreamStatus ?? {}),
      ok: true,
      task_id: taskId,
      mode: upstreamStatus?.mode ?? (handoff ? "handoff" : "agent"),
      handoffActive: Boolean(handoff),
      handoff,
      activeHandoff: upstreamStatus?.activeHandoff ?? (handoff ? handoff : null),
      liveViewPath,
    };
    return status;
  });

  // --- POST /api/tasks/:taskId/browser/live-view-token ---------------------
  app.post("/api/tasks/:taskId/browser/live-view-token", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const taskId = decodeTaskId(request, reply);
    if (taskId === null) return;
    if (!liveViewTokens) return reply.code(503).send({ error: "live view tokens unavailable" });
    const body = request.body;
    if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const bodyObj = asRecord(body) ?? {};
    const modeRaw = bodyObj.mode === undefined ? "view" : bodyObj.mode;
    if (modeRaw !== "view" && modeRaw !== "control") {
      return reply.code(400).send({ error: 'mode must be "view" or "control"' });
    }
    const task = store?.get(taskId);
    if (store && !task) return reply.code(404).send({ error: "task not found" });
    if (modeRaw === "control" && !manager.isHandoffActive(taskId)) {
      return reply.code(409).send({ error: "control token requires an active handoff" });
    }
    const root = task
      ? rootId(task)
      : typeof bodyObj.rootId === "string"
        ? bodyObj.rootId
        : typeof bodyObj.root_id === "string"
          ? bodyObj.root_id
          : taskId;
    const ttlRaw = bodyObj.ttlSeconds ?? bodyObj.ttl_seconds;
    const ttlValue =
      typeof ttlRaw === "number"
        ? ttlRaw
        : typeof ttlRaw === "string" && ttlRaw.trim() !== ""
          ? Number(ttlRaw)
          : undefined;
    try {
      const issued = liveViewTokens.issue({
        taskId,
        rootId: root,
        mode: modeRaw,
        ...(ttlValue !== undefined && Number.isFinite(ttlValue) ? { ttlSeconds: ttlValue } : {}),
      });
      return { token: issued.token, expiresAt: issued.expiresAt, mode: modeRaw };
    } catch (error) {
      if (error instanceof Error && /control token requires an active handoff/.test(error.message)) {
        return reply.code(409).send({ error: error.message });
      }
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // --- POST /api/tasks/:taskId/browser/mode --------------------------------
  app.post("/api/tasks/:taskId/browser/mode", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const taskId = decodeTaskId(request, reply);
    if (taskId === null) return;
    const body = request.body;
    if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const bodyObj = asRecord(body) ?? {};
    if (bodyObj.mode !== "agent" && bodyObj.mode !== "watch") {
      return reply.code(400).send({ error: 'mode must be "agent" or "watch"' });
    }
    try {
      const upstream = await managerControlRequest(taskId, "/control/mode", {
        method: "POST",
        json: bodyObj,
      });
      if (upstream.status === 503 && !manager.getUpstreamBase(taskId)) {
        return reply.code(503).send({ error: "browser upstream unavailable" });
      }
      if (upstream.bodyJson) return reply.code(upstream.status).send(upstream.bodyJson);
      if (upstream.text) return reply.code(upstream.status).send(upstream.text);
      return reply.code(upstream.status).send();
    } catch (error) {
      return reply
        .code(/unavailable/.test(String(error)) ? 503 : 502)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // --- POST /api/tasks/:taskId/browser/handoff/done ------------------------
  app.post("/api/tasks/:taskId/browser/handoff/done", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const taskId = decodeTaskId(request, reply);
    if (taskId === null) return;
    if (!approvals) return reply.code(503).send({ error: "approvals unavailable" });
    const active = manager.getActiveHandoff(taskId);
    if (!active) return reply.code(404).send({ error: "no active handoff for this task" });
    const existing = approvals.get(active.approvalId);
    if (!existing) return reply.code(404).send({ error: "handoff approval not found" });
    if (existing.status !== "pending") {
      return reply.code(409).send({ error: `approval ${existing.id} is already ${existing.status}` });
    }
    const body = request.body;
    if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const bodyObj = asRecord(body) ?? {};
    const denyHandoff =
      bodyObj.completed === false ||
      bodyObj.cancel === true ||
      bodyObj.approve === false ||
      bodyObj.approved === false ||
      bodyObj.action === "cancel" ||
      bodyObj.action === "deny" ||
      bodyObj.action === "denied" ||
      bodyObj.decision === "deny" ||
      bodyObj.decision === "denied" ||
      bodyObj.status === "deny" ||
      bodyObj.status === "denied";
    const reasonText =
      typeof bodyObj.reason === "string"
        ? bodyObj.reason
        : typeof bodyObj.note === "string"
          ? bodyObj.note
          : undefined;
    const resolved = denyHandoff
      ? approvals.deny(active.approvalId, {
          actor: "admin",
          reason: reasonText ?? "handoff cancelled",
        })
      : approvals.approve(active.approvalId, {
          actor: "admin",
          note: reasonText,
        });
    if (!resolved) return reply.code(404).send({ error: "handoff approval not found" });
    return { ok: true, ...resolved, approval: resolved };
  });

  // --- POST /api/tasks/:taskId/browser/takeover/end ------------------------
  app.post("/api/tasks/:taskId/browser/takeover/end", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const taskId = decodeTaskId(request, reply);
    if (taskId === null) return;
    try {
      const upstream = await managerControlRequest(taskId, "/control/takeover/end", {
        method: "POST",
        json: asRecord(request.body) ?? {},
      });
      if (upstream.bodyJson) return reply.code(upstream.status).send(upstream.bodyJson);
      if (upstream.text) return reply.code(upstream.status).send(upstream.text);
      return reply.code(upstream.status).send();
    } catch (error) {
      return reply
        .code(/unavailable/.test(String(error)) ? 503 : 502)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // --- GET /api/tasks/:taskId/browser/viewer -------------------------------
  // Self-contained noVNC wrapper authenticated by a live-view ?token= or
  // admin auth. Never echoes an invalid/rejected token back in the body.
  app.get("/api/tasks/:taskId/browser/viewer", async (request, reply) => {
    const query = request.query as { token?: unknown };
    const queryToken = typeof query.token === "string" && query.token.length > 0 ? query.token : null;
    const adminAuth = tokens && adminToken ? resolveAuth(request, adminToken, tokens) : null;
    const isAdmin = adminAuth?.kind === "admin";
    // Authenticate before decoding the task id so malformed ids never throw
    // ahead of auth and an unauthenticated request cannot echo its token.
    if (!isAdmin && (!liveViewTokens || !queryToken)) return deny(reply);

    let taskId: string;
    try {
      taskId = decodeURIComponent((request.params as { taskId: string }).taskId);
    } catch {
      return reply.code(400).send({ error: "invalid task id" });
    }

    let mode: "view" | "control";
    let token: string | null = null;
    if (isAdmin) {
      const active = manager.isHandoffActive(taskId);
      mode = active ? "control" : "view";
      if (!liveViewTokens) return reply.code(503).send({ error: "live view tokens unavailable" });
      const task = store?.get(taskId);
      token = liveViewTokens.issue({
        taskId,
        rootId: task ? rootId(task) : taskId,
        mode,
      }).token;
    } else {
      const payload = liveViewTokens!.verify(queryToken!, taskId, { skipHandoffCheck: true });
      if (!payload) return deny(reply);
      if (payload.mode === "control" && !manager.isHandoffActive(taskId)) {
        return reply.code(403).send({ error: "forbidden" });
      }
      mode = payload.mode;
      token = queryToken!;
    }

    const viewOnly = mode === "view";
    const encodedTask = encodeURIComponent(taskId);
    const wsPath = `api/tasks/${encodedTask}/browser/vnc/ws?token=${encodeURIComponent(token ?? "")}`;
    const viewerSrc = `./lv/${encodeURIComponent(token ?? "")}/novnc/vnc.html?autoconnect=1&resize=scale&view_only=${viewOnly ? "true" : "false"}&path=${encodeURIComponent(wsPath)}`;
    const escapeAttr = (value: string): string =>
      value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>isidore · browser live view</title>
<style>
  html, body { margin: 0; height: 100%; background: #111; color: #eee; font: 13px ui-monospace, monospace; }
  #novnc-frame { border: 0; width: 100%; height: 100%; display: block; }
</style>
</head>
<body>
<iframe id="novnc-frame" title="Browser live view" sandbox="allow-scripts allow-same-origin" allow="clipboard-read; clipboard-write" src="${escapeAttr(viewerSrc)}"></iframe>
</body>
</html>`;
    return reply
      .type("text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'")
      .send(html);
  });

  // --- GET /api/tasks/:taskId/browser/novnc/* ------------------------------
  const NOVNC_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:";
  const NOVNC_SAFE_EXTENSIONS = new Set([
    ".html", ".js", ".mjs", ".css", ".svg", ".png", ".jpg", ".woff", ".woff2", ".json", ".ico",
  ]);
  const hasSafeNovncExtension = (rel: string): boolean => {
    const lower = rel.toLowerCase();
    const slash = lower.lastIndexOf("/");
    const name = slash === -1 ? lower : lower.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    return dot !== -1 && NOVNC_SAFE_EXTENSIONS.has(name.slice(dot));
  };
  const applyNovncSecurityHeaders = (reply: FastifyReply): void => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", NOVNC_CSP);
  };

  const novncHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
    mode: "admin-or-query" | "live-token",
  ): Promise<unknown> => {
    const { taskId: rawTaskId } = request.params as { taskId: string };
    const rawParams = request.params as Record<string, string | undefined>;
    let taskId: string | null = null;

    const decodeTaskId = (): string | null => {
      try {
        return decodeURIComponent(rawTaskId);
      } catch {
        reply.code(400).send({ error: "invalid task id" });
        return null;
      }
    };

    if (mode === "live-token") {
      taskId = decodeTaskId();
      if (taskId === null) return;
      let liveToken: string;
      try {
        liveToken = decodeURIComponent(rawParams.liveToken ?? "");
      } catch {
        return reply.code(400).send({ error: "invalid token" });
      }
      if (!liveViewTokens) return deny(reply);
      const payload = liveViewTokens.verify(liveToken, taskId, { skipHandoffCheck: true });
      if (!payload) return deny(reply);
      if (payload.mode === "control" && !manager.isHandoffActive(taskId)) {
        return reply.code(403).send({ error: "forbidden" });
      }
    } else {
      const adminAuth = tokens && adminToken ? resolveAuth(request, adminToken, tokens) : null;
      const isAdmin = adminAuth?.kind === "admin";
      const query = request.query as { token?: unknown };
      const hasQueryToken = typeof query.token === "string" && query.token.length > 0;
      // Authenticate before decoding the path so malformed task ids never throw
      // URIError ahead of the auth check. A query token is verified below once
      // the task id is decoded.
      if (!isAdmin && !(liveViewTokens && hasQueryToken)) return deny(reply);
      taskId = decodeTaskId();
      if (taskId === null) return;
      if (!isAdmin && liveViewTokens) {
        const payload = liveViewTokens.verify(query.token as string, taskId, { skipHandoffCheck: true });
        if (!payload) return deny(reply);
        if (payload.mode === "control" && !manager.isHandoffActive(taskId)) {
          return reply.code(403).send({ error: "forbidden" });
        }
      }
    }

    const rawRel = (rawParams["*"] ?? "").replace(/^\/+/, "");
    let decodedRel = rawRel;
    try {
      decodedRel = decodeURIComponent(rawRel);
    } catch {
      return reply.code(400).send({ error: "invalid path" });
    }
    for (const initial of [rawRel, decodedRel]) {
      let candidate = initial;
      for (let depth = 0; depth < 5; depth++) {
        if (candidate.includes("\0") || candidate.includes("\\")) {
          return reply.code(400).send({ error: "invalid path" });
        }
        const segments = candidate.split("/");
        if (segments.some((segment) => segment === ".." || segment === ".")) {
          return reply.code(403).send({ error: "forbidden path" });
        }
        let next: string;
        try {
          next = decodeURIComponent(candidate);
        } catch {
          return reply.code(400).send({ error: "invalid path" });
        }
        if (next === candidate) break;
        candidate = next;
      }
    }
    if (mode === "live-token" && !hasSafeNovncExtension(decodedRel)) {
      return reply.code(403).send({ error: "forbidden asset" });
    }
    applyNovncSecurityHeaders(reply);
    const safeRel = decodedRel
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const base = manager.getUpstreamBase(taskId!);
    if (!base) return reply.code(503).send({ error: "browser upstream unavailable" });
    const target = `${base}/novnc/${safeRel}`;
    try {
      const upstream = await manager.fetchNovnc(
        target,
        request.method === "HEAD" ? "HEAD" : "GET",
      );
      if (upstream.status >= 300 && upstream.status < 400) {
        try {
          await upstream.body?.cancel();
        } catch {
          // body already gone
        }
        return reply.code(502).send({ error: "browser upstream redirect blocked" });
      }
      reply.code(upstream.status);
      const contentType = upstream.headers.get("content-type");
      if (contentType) reply.type(contentType);
      const cacheControl = upstream.headers.get("cache-control");
      if (cacheControl) reply.header("cache-control", cacheControl);
      if (request.method === "HEAD") {
        await upstream.arrayBuffer().catch(() => undefined);
        return reply.send();
      }
      const buffer = Buffer.from(await upstream.arrayBuffer());
      return reply.send(buffer);
    } catch (error) {
      return reply
        .code(502)
        .send({ error: error instanceof Error ? error.message : "browser upstream unreachable" });
    }
  };
  app.get("/api/tasks/:taskId/browser/novnc", (request, reply) =>
    novncHandler(request, reply, "admin-or-query"),
  );
  app.get("/api/tasks/:taskId/browser/novnc/*", (request, reply) =>
    novncHandler(request, reply, "admin-or-query"),
  );
  app.get("/api/tasks/:taskId/browser/lv/:liveToken/novnc/*", (request, reply) =>
    novncHandler(request, reply, "live-token"),
  );

  return manager;
}
