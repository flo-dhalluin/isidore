import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { ApprovalStore, type ApprovalRequest } from "../src/approvals.ts";
import { registerApprovalsApi } from "../src/approvals-api.ts";
import {
  BrowserHandoffManager,
  registerBrowserHandoffRoutes,
  type BrowserHandoffAuditEntry,
} from "../src/browser-handoff.ts";
import { LiveViewTokenRegistry } from "../src/live-view-tokens.ts";
import { createTask, rootId } from "../src/store.ts";
import { TaskStore } from "../src/store.ts";
import { TokenRegistry } from "../src/tokens.ts";

const ADMIN = "browser-admin-token";
const CONTROL_SECRET = "browser-control-secret";

async function waitFor<T>(
  predicate: () => T | undefined | null | false,
  timeoutMs = 3000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value as T;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met in time");
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

interface UpstreamState {
  port: number;
  mode: string;
  activeHandoff: unknown;
  controlCalls: Array<{ path: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }>;
  mcpRequests: Array<{ method: string; headers: http.IncomingHttpHeaders; body: unknown }>;
  novncRequests: string[];
  handoffEndDelayMs: number;
  novncRedirect: boolean;
  close: () => Promise<void>;
}

async function startUpstream(): Promise<UpstreamState> {
  const state: UpstreamState = {
    port: 0,
    mode: "agent",
    activeHandoff: null,
    controlCalls: [],
    mcpRequests: [],
    novncRequests: [],
    handoffEndDelayMs: 0,
    novncRedirect: false,
    close: async () => {},
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const raw = await readBody(req);
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (url.pathname.startsWith("/control/")) {
      state.controlCalls.push({
        path: url.pathname,
        body: parsed as Record<string, unknown>,
        headers: req.headers,
      });
      if (url.pathname === "/control/status") {
        sendJson(res, 200, {
          ok: true,
          mode: state.mode,
          activeHandoff: state.activeHandoff,
          viewOnly: state.mode !== "handoff",
        });
        return;
      }
      if (url.pathname === "/control/mode") {
        const mode = String((parsed as { mode?: unknown }).mode ?? "");
        if (mode === "handoff") {
          state.mode = "handoff";
          state.activeHandoff = {
            id: "handoff_test",
            reason: (parsed as { reason?: string }).reason,
          };
          sendJson(res, 200, {
            ok: true,
            mode: state.mode,
            handoff: {
              id: "handoff_test",
              beforeScreenshot: "data:image/png;base64,QUJD",
            },
          });
          return;
        }
        state.mode = mode;
        sendJson(res, 200, { ok: true, mode: state.mode, activeHandoff: null });
        return;
      }
      if (url.pathname === "/control/handoff/end") {
        if (state.handoffEndDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.handoffEndDelayMs));
        }
        state.mode = "agent";
        state.activeHandoff = null;
        sendJson(res, 200, {
          ok: true,
          mode: "agent",
          completed: (parsed as { completed?: boolean }).completed !== false,
          url: "https://example.com/done",
          title: "Done",
          after_screenshot_bytes: 4,
        });
        return;
      }
      if (url.pathname === "/control/takeover/end") {
        sendJson(res, 200, { ok: true, mode: state.mode, takeoverPaused: false });
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }
    if (url.pathname.startsWith("/novnc/") || url.pathname === "/novnc") {
      state.novncRequests.push(req.url ?? "");
      if (state.novncRedirect) {
        res.writeHead(302, { location: "/novnc/vnc.html" });
        res.end();
        return;
      }
      if (url.pathname === "/novnc/" || url.pathname === "/novnc/vnc.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>noVNC</html>");
        return;
      }
      if (url.pathname.endsWith(".js")) {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end("console.log('novnc');");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (url.pathname === "/mcp") {
      if (req.method === "DELETE") {
        state.mcpRequests.push({ method: "DELETE", headers: req.headers, body: parsed });
        const session = req.headers["mcp-session-id"];
        res.writeHead(204, {
          ...(typeof session === "string" ? { "Mcp-Session-Id": session } : {}),
        });
        res.end();
        return;
      }
      const message = parsed as { id?: string | number; method?: string; params?: { name?: string } };
      state.mcpRequests.push({ method: req.method ?? "", headers: req.headers, body: parsed });
      if (message.method === "initialize") {
        const task = String(req.headers["x-isidore-task-id"] ?? "none");
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: message.id,
            result: { serverInfo: { name: "browser", version: "0.1.0" }, capabilities: { tools: {} } },
          },
          { "Mcp-Session-Id": `session-${task}` },
        );
        return;
      }
      if (message.method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: [{ name: "browser_snapshot" }] },
        });
        return;
      }
      if (message.method === "tools/call") {
        const name = message.params?.name;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              {
                type: "text",
                text: name === "browser_evaluate" ? "eval-ok" : `called:${String(name)}`,
              },
            ],
          },
        });
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    sendJson(res, 404, { ok: false, error: "not found" });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  state.port = (server.address() as AddressInfo).port;
  state.close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  return state;
}

interface Harness {
  app: ReturnType<typeof Fastify>;
  baseUrl: string;
  dir: string;
  manager: BrowserHandoffManager;
  approvals: ApprovalStore;
  audit: BrowserHandoffAuditEntry[];
  created: ApprovalRequest[];
  tokens: TokenRegistry;
  liveViewTokens: LiveViewTokenRegistry;
  store: TaskStore;
  upstream: UpstreamState;
  cleanup: () => Promise<void>;
}

interface HarnessOptions {
  controlSecret?: string;
  controlSecretFile?: string | null;
  isExtensionEnabledForTask?: (taskId: string, rootId: string) => boolean;
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "isidore-browser-handoff-"));
  const stateDir = join(dir, "state");
  const tasksDir = join(dir, "tasks");
  const upstream = await startUpstream();
  const audit: BrowserHandoffAuditEntry[] = [];
  const created: ApprovalRequest[] = [];
  const approvals = new ApprovalStore(stateDir);
  const tokens = new TokenRegistry();
  const store = new TaskStore(tasksDir, 10_000);
  const controlSecret = options.controlSecret ?? CONTROL_SECRET;

  let manager!: BrowserHandoffManager;
  const liveViewTokens = new LiveViewTokenRegistry({
    secret: "live-view-secret",
    isHandoffActive: (taskId) => manager.isHandoffActive(taskId),
  });
  manager = new BrowserHandoffManager({
    approvals,
    liveViewTokens,
    tokens,
    adminToken: ADMIN,
    controlSecret,
    ...(options.controlSecretFile !== undefined ? { controlSecretFile: options.controlSecretFile } : {}),
    ...(options.isExtensionEnabledForTask
      ? { isExtensionEnabledForTask: options.isExtensionEnabledForTask }
      : {}),
    getUpstreamUrl: () => `http://127.0.0.1:${upstream.port}`,
    store,
    onApprovalCreated: (approval) => created.push(approval),
    audit: (entry) => audit.push(entry),
  });

  const app = Fastify({ routerOptions: { maxParamLength: 2048 } });
  registerApprovalsApi(app, { approvals, tokens, adminToken: ADMIN });
  registerBrowserHandoffRoutes(app, {
    manager,
    approvals,
    tokens,
    adminToken: ADMIN,
    liveViewTokens,
    getUpstreamUrl: () => `http://127.0.0.1:${upstream.port}`,
    controlSecret,
    ...(options.controlSecretFile !== undefined ? { controlSecretFile: options.controlSecretFile } : {}),
    store,
    onApprovalCreated: (approval) => created.push(approval),
    audit: (entry) => audit.push(entry),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    dir,
    manager,
    approvals,
    audit,
    created,
    tokens,
    liveViewTokens,
    store,
    upstream,
    cleanup: async () => {
      await app.close();
      await upstream.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function addTask(h: Harness, origin = "web") {
  const task = createTask("browser task", { origin });
  h.store.add(task);
  return { task, token: h.tokens.issue(task) };
}

const rpc = (method: string, params?: unknown, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params !== undefined ? { params } : {}),
});

async function mcpPost(
  baseUrl: string,
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: any; text: string }> {
  const res = await fetch(`${baseUrl}/mcp/browser`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, json, text };
}

test("/mcp/browser forwards JSON-RPC with distinct task headers and Mcp-Session-Id", async () => {
  const h = await makeHarness();
  try {
    const a = addTask(h);
    const b = addTask(h, "telegram:42");

    const initA = await mcpPost(h.baseUrl, a.token, rpc("initialize", { protocolVersion: "2025-03-26" }, 1));
    assert.equal(initA.status, 200);
    assert.equal(initA.headers.get("mcp-session-id"), `session-${a.task.id}`);
    const initB = await mcpPost(h.baseUrl, b.token, rpc("initialize", { protocolVersion: "2025-03-26" }, 2));
    assert.equal(initB.status, 200);
    assert.equal(initB.headers.get("mcp-session-id"), `session-${b.task.id}`);

    const seenA = h.upstream.mcpRequests.at(-2)!;
    const seenB = h.upstream.mcpRequests.at(-1)!;
    assert.equal(seenA.headers["x-isidore-task-id"], a.task.id);
    assert.equal(seenA.headers["x-isidore-root-id"], rootId(a.task));
    assert.equal(seenA.headers["x-browser-control-secret"], CONTROL_SECRET);
    assert.equal(seenB.headers["x-isidore-task-id"], b.task.id);
    assert.equal(seenB.headers["x-isidore-root-id"], rootId(b.task));
    assert.notEqual(seenA.headers["x-isidore-task-id"], seenB.headers["x-isidore-task-id"]);

    const list = await mcpPost(
      h.baseUrl,
      a.token,
      rpc("tools/list", {}, 3),
      { "mcp-session-id": initA.headers.get("mcp-session-id")! },
    );
    assert.equal(list.status, 200);
    assert.equal(list.json.result.tools[0].name, "browser_snapshot");
    assert.equal(h.upstream.mcpRequests.at(-1)!.headers["mcp-session-id"], `session-${a.task.id}`);

    const unauth = await fetch(`${h.baseUrl}/mcp/browser`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc("ping", {}, 4)),
    });
    assert.equal(unauth.status, 401);
    const get = await fetch(`${h.baseUrl}/mcp/browser`);
    assert.equal(get.status, 405);
  } finally {
    await h.cleanup();
  }
});

test("browser_handoff runs end to end through /handoff/done, ends upstream and audits", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    const promise = mcpPost(h.baseUrl, token, rpc("tools/call", {
      name: "browser_handoff",
      arguments: { reason: "Complete 2FA", instructions: "Enter the SMS code", timeout: 30 },
    }, 10));

    const approval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_handoff"),
    );
    assert.equal(h.manager.isHandoffActive(task.id), true);
    assert.equal(h.manager.getActiveHandoff(task.id)?.approvalId, approval.id);
    assert.equal(approval.kind, "browser_handoff");
    assert.equal(approval.summary_source, "agent");
    assert.equal(approval.summary, "Complete 2FA");
    const liveViewPath = `/api/tasks/${encodeURIComponent(task.id)}/browser/viewer`;
    assert.equal(approval.handoff?.task_id, task.id);
    assert.equal(approval.handoff?.live_view_path, liveViewPath);
    assert.equal(approval.handoff?.instructions, "Enter the SMS code");
    assert.equal(approval.args.live_view_path, liveViewPath);
    assert.ok(h.created.some((item) => item.id === approval.id));

    const modeCall = h.upstream.controlCalls.find((call) => call.path === "/control/mode");
    assert.ok(modeCall);
    assert.equal(modeCall.body.mode, "handoff");
    assert.equal(modeCall.body.reason, "Complete 2FA");
    assert.equal(modeCall.body.instructions, "Enter the SMS code");
    assert.equal(modeCall.body.timeout, 30);
    assert.equal(Object.prototype.hasOwnProperty.call(modeCall.body, "timeoutMs"), false);
    assert.equal(modeCall.headers["x-browser-control-secret"], CONTROL_SECRET);

    // A concurrent handoff is rejected before touching upstream again.
    const concurrent = await mcpPost(h.baseUrl, token, rpc("tools/call", {
      name: "browser_handoff",
      arguments: { reason: "Another handoff" },
    }, 11));
    assert.equal(concurrent.json.result.isError, true);
    assert.equal(h.upstream.controlCalls.filter((call) => call.path === "/control/mode").length, 1);

    const done = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/handoff/done`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ completed: true }),
    });
    assert.equal(done.status, 200);
    const doneBody = (await done.json()) as { status: string; approval: ApprovalRequest };
    assert.equal(doneBody.status, "approved");
    assert.equal(doneBody.approval.status, "approved");

    const result = await promise;
    assert.equal(result.status, 200);
    const payload = JSON.parse(result.json.result.content[0].text);
    assert.equal(payload.completed, true);
    assert.equal(payload.status, "approved");
    assert.equal(payload.url, "https://example.com/done");
    assert.equal(payload.title, "Done");
    assert.equal(payload.note, "Call browser_snapshot before using any element refs.");
    assert.equal(result.json.result.isError, undefined);

    assert.equal(h.manager.isHandoffActive(task.id), false);
    assert.equal(h.manager.getActiveHandoff(task.id), null);
    const endCall = h.upstream.controlCalls.find((call) => call.path === "/control/handoff/end");
    assert.ok(endCall);
    assert.equal(endCall.body.completed, true);
    assert.equal(h.upstream.mode, "agent");

    assert.equal(h.audit.length, 1);
    const entry = h.audit[0];
    assert.equal(entry.action, "browser_handoff");
    assert.equal(entry.task_id, task.id);
    assert.equal(entry.approval_id, approval.id);
    assert.equal(entry.status, "approved");
    assert.equal(entry.reason, "Complete 2FA");
    assert.equal(entry.url, "https://example.com/done");
    assert.equal(entry.title, "Done");
    assert.equal(entry.before_screenshot_bytes, 3);
    assert.equal(entry.after_screenshot_bytes, 4);
    assert.ok(entry.duration_ms >= 0);

    const status = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { mode: string; handoffActive: boolean };
    assert.equal(statusBody.handoffActive, false);
    assert.equal(statusBody.mode, "agent");
  } finally {
    await h.cleanup();
  }
});

test("browser_evaluate is blocked when denied and forwarded only when approved", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);

    const deniedPromise = mcpPost(h.baseUrl, token, rpc("tools/call", {
      name: "browser_evaluate",
      arguments: { script: "return document.title", ref: "e1" },
    }, 20));
    const deniedApproval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_evaluate"),
    );
    assert.equal(deniedApproval.summary, "Evaluate JavaScript in browser page");
    assert.equal(deniedApproval.summary_source, "agent");
    assert.equal(deniedApproval.args.script, "return document.title");
    const deniedApi = await fetch(`${h.baseUrl}/api/approvals/${deniedApproval.id}/deny`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ reason: "not needed" }),
    });
    assert.equal(deniedApi.status, 200);
    const denied = await deniedPromise;
    assert.equal(denied.status, 200);
    assert.equal(denied.json.result.isError, true);
    assert.match(denied.json.result.content[0].text, /denied|not approved/i);
    assert.equal(
      h.upstream.mcpRequests.filter(
        (req) => (req.body as { method?: string; params?: { name?: string } }).params?.name === "browser_evaluate",
      ).length,
      0,
      "denied evaluate never reaches upstream",
    );

    const approvedPromise = mcpPost(h.baseUrl, token, rpc("tools/call", {
      name: "browser_evaluate",
      arguments: { script: "return 1 + 1" },
    }, 21));
    const approvedApproval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_evaluate"),
    );
    const approveApi = await fetch(`${h.baseUrl}/api/approvals/${approvedApproval.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "ok" }),
    });
    assert.equal(approveApi.status, 200);
    const approved = await approvedPromise;
    assert.equal(approved.status, 200);
    assert.equal(approved.json.result.content[0].text, "eval-ok");
    assert.equal(approved.json.result.isError, undefined);
    const forwarded = h.upstream.mcpRequests.find(
      (req) => (req.body as { params?: { name?: string } }).params?.name === "browser_evaluate",
    );
    assert.ok(forwarded);
    assert.equal(forwarded.headers["x-isidore-task-id"], task.id);
  } finally {
    await h.cleanup();
  }
});

test("live-view-token requires admin, validates task, and rejects control outside handoff with 409", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    const url = `${h.baseUrl}/api/tasks/${task.id}/browser/live-view-token`;

    const unauth = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "view" }),
    });
    assert.equal(unauth.status, 401);
    const taskCaller = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "view" }),
    });
    assert.equal(taskCaller.status, 401);

    const view = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "view", ttlSeconds: 60 }),
    });
    assert.equal(view.status, 200);
    const viewBody = (await view.json()) as { token: string; mode: string; expiresAt: number };
    assert.equal(viewBody.mode, "view");
    const viewPayload = h.liveViewTokens.verify(viewBody.token, task.id);
    assert.equal(viewPayload?.mode, "view");
    assert.equal(viewPayload?.rootId, rootId(task));
    assert.ok(viewBody.expiresAt > Date.now());

    const control = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "control" }),
    });
    assert.equal(control.status, 409);

    const missingTask = await fetch(`${h.baseUrl}/api/tasks/t_missing/browser/live-view-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "view" }),
    });
    assert.equal(missingTask.status, 404);
  } finally {
    await h.cleanup();
  }
});

test("mode/takeover routes forward to upstream and noVNC proxy enforces auth and safe paths", async () => {
  const h = await makeHarness();
  try {
    const { task } = addTask(h);
    const headers = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
    const mode = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "watch" }),
    });
    assert.equal(mode.status, 200);
    assert.equal(h.upstream.mode, "watch");
    assert.equal((await mode.json()).mode, "watch");

    const takeover = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/takeover/end`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(takeover.status, 200);
    assert.equal(h.upstream.controlCalls.at(-1)!.path, "/control/takeover/end");

    const unauthNovnc = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/novnc/vnc.html`);
    assert.equal(unauthNovnc.status, 401);
    const adminNovnc = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/novnc/vnc.html`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(adminNovnc.status, 200);
    assert.match(await adminNovnc.text(), /noVNC/);

    const viewToken = h.liveViewTokens.issue({ taskId: task.id, rootId: task.id, mode: "view" }).token;
    const tokenNovnc = await fetch(
      `${h.baseUrl}/api/tasks/${task.id}/browser/novnc/vnc.html?token=${encodeURIComponent(viewToken)}`,
    );
    assert.equal(tokenNovnc.status, 200);

    const before = h.upstream.novncRequests.length;
    const traversal = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${h.baseUrl}/api/tasks/${task.id}/browser/novnc/%252e%252e%252fsecret.txt`,
        { headers: { authorization: `Bearer ${ADMIN}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.ok(traversal === 403 || traversal === 400 || traversal === 404, `got ${traversal}`);
    assert.equal(h.upstream.novncRequests.length, before, "traversal never reaches upstream");
    void h;
  } finally {
    await h.cleanup();
  }
});


test("browser_handoff rejects invalid timeouts and forwards timeout seconds", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    for (const bad of ["", 0, -5, 2.5, "3.5"]) {
      const res = await mcpPost(
        h.baseUrl,
        token,
        rpc("tools/call", {
          name: "browser_handoff",
          arguments: { reason: "bad timeout", timeout: bad },
        }, 30),
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.result.isError, true);
      assert.match(res.json.result.content[0].text, /timeout/i);
    }
    assert.equal(
      h.upstream.controlCalls.filter((call) => call.path === "/control/mode").length,
      0,
      "invalid timeout never reaches upstream",
    );

    const promise = mcpPost(
      h.baseUrl,
      token,
      rpc("tools/call", {
        name: "browser_handoff",
        arguments: { reason: "valid timeout", timeout: "45" },
      }, 31),
    );
    const approval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_handoff"),
    );
    const modeCall = h.upstream.controlCalls.find((call) => call.path === "/control/mode");
    assert.ok(modeCall);
    assert.equal(modeCall.body.timeout, 45);
    assert.equal(Object.prototype.hasOwnProperty.call(modeCall.body, "timeoutMs"), false);
    assert.equal(approval.status, "pending");
    await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/handoff/done`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ completed: true }),
    });
    await promise;
  } finally {
    await h.cleanup();
  }
});

test("pendingHandoffs lock stays held across /control/handoff/end", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    const promise = mcpPost(
      h.baseUrl,
      token,
      rpc("tools/call", {
        name: "browser_handoff",
        arguments: { reason: "slow end" },
      }, 40),
    );
    await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_handoff"),
    );
    h.upstream.handoffEndDelayMs = 250;
    const done = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/handoff/done`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ completed: true }),
    });
    assert.equal(done.status, 200);
    await waitFor(() => h.upstream.controlCalls.some((call) => call.path === "/control/handoff/end"));

    const concurrent = await mcpPost(
      h.baseUrl,
      token,
      rpc("tools/call", {
        name: "browser_handoff",
        arguments: { reason: "raced during end" },
      }, 41),
    );
    assert.equal(concurrent.status, 200);
    assert.equal(concurrent.json.result.isError, true);
    assert.match(concurrent.json.result.content[0].text, /already active/i);
    assert.equal(
      h.upstream.controlCalls.filter((call) => call.path === "/control/mode").length,
      1,
      "concurrent handoff never starts a second upstream handoff",
    );
    const status = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    const statusBody = (await status.json()) as { handoffActive: boolean };
    assert.equal(statusBody.handoffActive, true, "status remains active while end is in flight");

    const result = await promise;
    assert.equal(result.status, 200);
    assert.equal(result.json.result.isError, undefined);
    assert.equal(h.manager.isHandoffActive(task.id), false);
  } finally {
    await h.cleanup();
  }
});

test("ApprovalLimitError becomes an MCP toolError for evaluate and handoff", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    for (let i = 0; i < 8; i++) {
      h.approvals.create({
        task_id: task.id,
        root_id: rootId(task),
        origin: "web",
        tool_name: "other",
        summary: `pending ${i}`,
        timeout_seconds: 600,
      });
    }
    const evalRes = await mcpPost(
      h.baseUrl,
      token,
      rpc("tools/call", {
        name: "browser_evaluate",
        arguments: { script: "return 1" },
      }, 50),
    );
    assert.equal(evalRes.status, 200);
    assert.equal(evalRes.json.result.isError, true);
    assert.match(evalRes.json.result.content[0].text, /pending approvals/i);
    assert.equal(
      h.upstream.mcpRequests.filter(
        (req) => (req.body as { params?: { name?: string } }).params?.name === "browser_evaluate",
      ).length,
      0,
    );

    const handoffRes = await mcpPost(
      h.baseUrl,
      token,
      rpc("tools/call", {
        name: "browser_handoff",
        arguments: { reason: "limit reached" },
      }, 51),
    );
    assert.equal(handoffRes.status, 200);
    assert.equal(handoffRes.json.result.isError, true);
    assert.match(handoffRes.json.result.content[0].text, /pending approvals/i);
    assert.equal(h.manager.isHandoffActive(task.id), false);
    assert.ok(h.upstream.controlCalls.some((call) => call.path === "/control/handoff/end"));
  } finally {
    await h.cleanup();
  }
});

test("JSON-RPC batches intercept browser_evaluate and browser_handoff, dropping notifications", async () => {
  const h = await makeHarness();
  try {
    const a = addTask(h);
    const evalPromise = mcpPost(h.baseUrl, a.token, [
      rpc("tools/list", {}, 60),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      rpc("tools/call", { name: "browser_evaluate", arguments: { script: "return 2" } }, 61),
    ]);
    const evalApproval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_evaluate"),
    );
    await waitFor(() =>
      h.upstream.mcpRequests.some(
        (req) => (req.body as { method?: string }).method === "tools/list",
      ),
    );
    await fetch(`${h.baseUrl}/api/approvals/${evalApproval.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const evalRes = await evalPromise;
    assert.equal(evalRes.status, 200);
    assert.ok(Array.isArray(evalRes.json));
    assert.equal(evalRes.json.length, 2);
    assert.equal(evalRes.json.find((r: any) => r.id === 60).result.tools[0].name, "browser_snapshot");
    assert.equal(
      evalRes.json.find((r: any) => r.id === 61).result.content[0].text,
      "eval-ok",
    );

    const b = addTask(h);
    const handoffPromise = mcpPost(h.baseUrl, b.token, [
      rpc("tools/list", {}, 62),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      rpc("tools/call", { name: "browser_handoff", arguments: { reason: "Batch handoff" } }, 63),
    ]);
    await waitFor(() =>
      h.approvals
        .list({ status: "pending" })
        .find((item) => item.tool_name === "browser_handoff" && item.task_id === b.task.id),
    );
    await fetch(`${h.baseUrl}/api/tasks/${b.task.id}/browser/handoff/done`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    const handoffRes = await handoffPromise;
    assert.equal(handoffRes.status, 200);
    assert.ok(Array.isArray(handoffRes.json));
    assert.equal(handoffRes.json.length, 2);
    const handoffPayload = JSON.parse(
      handoffRes.json.find((r: any) => r.id === 63).result.content[0].text,
    );
    assert.equal(handoffPayload.completed, true);
  } finally {
    await h.cleanup();
  }
});

test("browser tools reject non-object arguments with JSON-RPC -32602", async () => {
  const h = await makeHarness();
  try {
    const { token } = addTask(h);
    let id = 70;
    for (const name of ["browser_handoff", "browser_evaluate"]) {
      for (const args of [[], null, "nope", 42]) {
        const res = await mcpPost(
          h.baseUrl,
          token,
          rpc("tools/call", { name, arguments: args }, id++),
        );
        assert.equal(res.status, 200);
        assert.equal(res.json.error?.code, -32602);
        assert.equal(res.json.error?.message, "invalid arguments");
      }
    }
    assert.equal(h.approvals.list({ status: "pending" }).length, 0);
    assert.equal(
      h.upstream.mcpRequests.filter((req) => {
        const body = req.body as { method?: string; params?: { name?: string } };
        return body.method === "tools/call" && /^browser_(handoff|evaluate)$/.test(String(body.params?.name));
      }).length,
      0,
    );
  } finally {
    await h.cleanup();
  }
});

test("client abort cancels pending handoff and evaluate approvals and cleans up", async () => {
  const h = await makeHarness();
  try {
    const a = addTask(h);
    const c1 = new AbortController();
    const handoffPromise = fetch(`${h.baseUrl}/mcp/browser`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(rpc("tools/call", {
        name: "browser_handoff",
        arguments: { reason: "abort me" },
      }, 80)),
      signal: c1.signal,
    });
    const handoffApproval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_handoff"),
    );
    c1.abort();
    await assert.rejects(handoffPromise);
    await waitFor(() => h.approvals.get(handoffApproval.id)?.status === "cancelled");
    assert.match(h.approvals.get(handoffApproval.id)?.reason ?? "", /disconnected/);
    await waitFor(() => !h.manager.isHandoffActive(a.task.id));
    await waitFor(() => h.upstream.controlCalls.some((call) => call.path === "/control/handoff/end"));

    const b = addTask(h);
    const c2 = new AbortController();
    const evalPromise = fetch(`${h.baseUrl}/mcp/browser`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${b.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(rpc("tools/call", {
        name: "browser_evaluate",
        arguments: { script: "return 3" },
      }, 81)),
      signal: c2.signal,
    });
    const evalApproval = await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_evaluate"),
    );
    c2.abort();
    await assert.rejects(evalPromise);
    await waitFor(() => h.approvals.get(evalApproval.id)?.status === "cancelled");
    assert.match(h.approvals.get(evalApproval.id)?.reason ?? "", /disconnected/);
    assert.equal(
      h.upstream.mcpRequests.filter(
        (req) => (req.body as { params?: { name?: string } }).params?.name === "browser_evaluate",
      ).length,
      0,
    );
  } finally {
    await h.cleanup();
  }
});

test("DELETE /mcp/browser forwards Mcp-Session-Id and returns upstream session header", async () => {
  const h = await makeHarness();
  try {
    const { token } = addTask(h);
    const res = await fetch(`${h.baseUrl}/mcp/browser`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${token}`,
        "mcp-session-id": "session-abc",
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("mcp-session-id"), "session-abc");
    const forwarded = h.upstream.mcpRequests.find((req) => req.method === "DELETE");
    assert.ok(forwarded);
    assert.equal(forwarded.headers["mcp-session-id"], "session-abc");
  } finally {
    await h.cleanup();
  }
});

test("malformed task ids return 400 after auth and never 500", async () => {
  const h = await makeHarness();
  try {
    const { task } = addTask(h);
    const adminHeaders = { authorization: `Bearer ${ADMIN}` };
    const getStatus = (path: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(`${h.baseUrl}${path}`, { headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });

    assert.equal(await getStatus("/api/tasks/%25ZZ/browser/status", adminHeaders), 400);
    assert.equal(
      await getStatus("/api/tasks/%25ZZ/browser/novnc/vnc.html", adminHeaders),
      400,
    );
    // Authentication still happens before decoding for unauthenticated calls.
    assert.equal(await getStatus("/api/tasks/%25ZZ/browser/novnc/vnc.html"), 401);

    const tokenRoute = await fetch(`${h.baseUrl}/api/tasks/%25ZZ/browser/live-view-token`, {
      method: "POST",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "view" }),
    });
    assert.equal(tokenRoute.status, 400);
    assert.equal(task.id.length > 0, true);
  } finally {
    await h.cleanup();
  }
});

test("novnc proxy blocks traversal and upstream redirects", async () => {
  const h = await makeHarness();
  try {
    const { task } = addTask(h);
    const adminHeaders = { authorization: `Bearer ${ADMIN}` };
    const before = h.upstream.novncRequests.length;
    for (const path of [
      `/api/tasks/${task.id}/browser/novnc/%252e%252e%252fsecret.txt`,
      `/api/tasks/${task.id}/browser/novnc/..%2fsecret.txt`,
      `/api/tasks/${task.id}/browser/novnc/%2e%2e/secret.txt`,
    ]) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(`${h.baseUrl}${path}`, { headers: adminHeaders }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.ok(status === 400 || status === 403 || status === 404, `${path} => ${status}`);
    }
    assert.equal(h.upstream.novncRequests.length, before, "traversal never reaches upstream");

    h.upstream.novncRedirect = true;
    const redirected = await fetch(
      `${h.baseUrl}/api/tasks/${task.id}/browser/novnc/vnc.html`,
      { headers: adminHeaders, redirect: "manual" },
    );
    assert.equal(redirected.status, 502);
    assert.equal(
      h.upstream.novncRequests.length,
      before + 1,
      "redirect target is never followed",
    );
  } finally {
    await h.cleanup();
  }
});

test("viewer page embeds noVNC with view/control mode and never leaks rejected tokens", async () => {
  const h = await makeHarness();
  try {
    const { task, token } = addTask(h);
    const viewerUrl = `${h.baseUrl}/api/tasks/${task.id}/browser/viewer`;

    const unauth = await fetch(`${viewerUrl}?token=leak-me-not`);
    assert.equal(unauth.status, 401);
    assert.ok(!(await unauth.text()).includes("leak-me-not"));

    const bad = await fetch(`${viewerUrl}?token=also-do-not-leak`);
    assert.equal(bad.status, 401);
    assert.ok(!(await bad.text()).includes("also-do-not-leak"));

    const view = h.liveViewTokens.issue({ taskId: task.id, rootId: rootId(task), mode: "view" });
    const viewRes = await fetch(`${viewerUrl}?token=${encodeURIComponent(view.token)}`);
    assert.equal(viewRes.status, 200);
    assert.match(String(viewRes.headers.get("content-type")), /text\/html/);
    const viewHtml = await viewRes.text();
    assert.match(viewHtml, /novnc\/vnc\.html/);
    assert.match(viewHtml, /view_only=true/);
    const viewWsPath = `api/tasks/${task.id}/browser/vnc/ws?token=${view.token}`;
    assert.ok(viewHtml.includes(encodeURIComponent(viewWsPath)));
    assert.ok(viewHtml.includes(`./lv/${encodeURIComponent(view.token)}/novnc/vnc.html`));
    assert.equal(viewRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(viewRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(viewRes.headers.get("content-security-policy") ?? "", /frame-src 'self'/);
    assert.match(viewHtml, /sandbox="allow-scripts allow-same-origin"/);

    const adminView = await fetch(viewerUrl, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(adminView.status, 200);
    assert.match(await adminView.text(), /view_only=true/);

    // Start a real handoff: control token viewer is interactive; ending it revokes access.
    const handoffPromise = mcpPost(h.baseUrl, token, rpc("tools/call", {
      name: "browser_handoff",
      arguments: { reason: "Take over" },
    }, 90));
    await waitFor(() =>
      h.approvals.list({ status: "pending" }).find((item) => item.tool_name === "browser_handoff"),
    );
    const control = h.liveViewTokens.issue({ taskId: task.id, rootId: rootId(task), mode: "control" });
    const controlRes = await fetch(`${viewerUrl}?token=${encodeURIComponent(control.token)}`);
    assert.equal(controlRes.status, 200);
    const controlHtml = await controlRes.text();
    assert.match(controlHtml, /view_only=false/);
    assert.ok(controlHtml.includes(encodeURIComponent(`api/tasks/${task.id}/browser/vnc/ws?token=${control.token}`)));

    const adminControlRes = await fetch(viewerUrl, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(adminControlRes.status, 200);
    assert.match(await adminControlRes.text(), /view_only=false/);

    await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/handoff/done`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    await handoffPromise;
    const stale = await fetch(`${viewerUrl}?token=${encodeURIComponent(control.token)}`);
    assert.ok(stale.status === 401 || stale.status === 403, `got ${stale.status}`);
    assert.ok(!(await stale.text()).includes(control.token));
  } finally {
    await h.cleanup();
  }
});

test("token-in-path noVNC assets load with only a live-view token and enforce static safety", async () => {
  const h = await makeHarness();
  try {
    const { task } = addTask(h);
    const view = h.liveViewTokens.issue({ taskId: task.id, rootId: rootId(task), mode: "view" }).token;
    const url = `${h.baseUrl}/api/tasks/${task.id}/browser/lv/${encodeURIComponent(view)}/novnc/app/ui.js`;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get("content-type")), /javascript/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(await res.text(), /novnc/);

    // Invalid tokens are 401, unsafe extensions are 403 and never reach upstream.
    const bad = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/lv/not-a-token/novnc/app/ui.js`);
    assert.equal(bad.status, 401);
    const before = h.upstream.novncRequests.length;
    const unsafe = await fetch(
      `${h.baseUrl}/api/tasks/${task.id}/browser/lv/${encodeURIComponent(view)}/novnc/secret.sh`,
    );
    assert.equal(unsafe.status, 403);
    assert.equal(h.upstream.novncRequests.length, before);
  } finally {
    await h.cleanup();
  }
});

test("inactive control tokens return 403 on lv and query noVNC routes", async () => {
  const h = await makeHarness();
  try {
    const { task } = addTask(h);
    h.manager.activeHandoffs.set(task.id, {
      approvalId: "handoff_test",
      taskId: task.id,
      rootId: rootId(task),
      startedAtMs: Date.now(),
      reason: "test",
    });
    const control = h.liveViewTokens.issue({
      taskId: task.id,
      rootId: rootId(task),
      mode: "control",
    }).token;
    h.manager.activeHandoffs.delete(task.id);

    const lv = await fetch(
      `${h.baseUrl}/api/tasks/${task.id}/browser/lv/${encodeURIComponent(control)}/novnc/app/ui.js`,
    );
    assert.equal(lv.status, 403);
    const query = await fetch(
      `${h.baseUrl}/api/tasks/${task.id}/browser/novnc/vnc.html?token=${encodeURIComponent(control)}`,
    );
    assert.equal(query.status, 403);
  } finally {
    await h.cleanup();
  }
});

test("/mcp/browser rejects task callers when browser_extension is disabled for the task", async () => {
  const enabled = new Set<string>();
  const h = await makeHarness({
    isExtensionEnabledForTask: (taskId) => enabled.has(taskId),
  });
  try {
    const { task, token } = addTask(h);
    const blocked = await mcpPost(h.baseUrl, token, rpc("tools/list", {}, 100));
    assert.equal(blocked.status, 403);
    assert.equal(h.upstream.mcpRequests.length, 0);

    enabled.add(task.id);
    const allowed = await mcpPost(h.baseUrl, token, rpc("tools/list", {}, 101));
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.result.tools[0].name, "browser_snapshot");
  } finally {
    await h.cleanup();
  }
});

test("controlSecretFile is read dynamically for control and MCP requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-control-secret-"));
  const secretFile = join(dir, "control-secret");
  writeFileSync(secretFile, "first-secret\n");
  const h = await makeHarness({ controlSecret: "", controlSecretFile: secretFile });
  try {
    const { task, token } = addTask(h);
    const first = await mcpPost(h.baseUrl, token, rpc("tools/list", {}, 110));
    assert.equal(first.status, 200);
    assert.equal(h.upstream.mcpRequests.at(-1)!.headers["x-browser-control-secret"], "first-secret");

    writeFileSync(secretFile, "second-secret\n");
    const second = await mcpPost(h.baseUrl, token, rpc("tools/list", {}, 111));
    assert.equal(second.status, 200);
    assert.equal(h.upstream.mcpRequests.at(-1)!.headers["x-browser-control-secret"], "second-secret");

    const status = await fetch(`${h.baseUrl}/api/tasks/${task.id}/browser/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(status.status, 200);
    assert.equal(h.upstream.controlCalls.at(-1)!.headers["x-browser-control-secret"], "second-secret");
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
