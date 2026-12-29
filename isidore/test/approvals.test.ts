/**
 * Out-of-band approval tests (Phase 2, docs/briefs/tool-plan.md section 2).
 *
 * The assertions that matter:
 *  1. A TASK TOKEN CAN NEVER SELF-APPROVE: POST /api/approvals/:id/approve and
 *     .../deny answer 401 for a task token (admin-only). This is the single
 *     most important property of Part 2.
 *  2. GET /api/approvals/:id/wait is scoped to the caller's taskId: another
 *     task's pending approval is 404 (not 403 — no existence leak).
 *  3. Scope (task_id/root_id/origin) comes from the token, never the body.
 *  4. The declarative `requires_approval` gate blocks the command spawn, fails
 *     closed when the approval service is unreachable, and passes the wait
 *     time to the runner so ISIDORE_TASK_TIMEOUT pauses.
 *  5. With maxWorkers: 1 a task pending approval HOLDS the slot (documented
 *     v1 behaviour), the next submission queues, and the pending approval
 *     expires at its own timeout instead of hanging forever.
 *  6. Agent-authored summaries are length-capped, control-char stripped and
 *     marked summary_source: "agent"; `approvals` is a reserved builtin name.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import Fastify from "fastify";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  APPROVAL_ID_RE,
  ApprovalLimitError,
  ApprovalStore,
  DEFAULT_APPROVAL_TIMEOUT_S,
  MAX_APPROVAL_TIMEOUT_S,
  MAX_PENDING_GLOBAL,
  MAX_PENDING_PER_TASK,
  MAX_SUMMARY_LENGTH,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  approvalCallbackData,
  normalizeApprovalTimeout,
  parseApprovalCallback,
  sanitizeApprovalText,
  type ApprovalRequest,
} from "../src/approvals.ts";
import { registerApprovalsApi } from "../src/approvals-api.ts";
import { registerApprovalsMcp } from "../src/approvals-mcp.ts";
import type { AuditEntry } from "../src/credentials.ts";
import { registerCommandTool, createRegistryExtension, type ApprovalWaitEvent } from "../src/registry-extension.ts";
import { Runner } from "../src/runner.ts";
import { TaskStore, createTask, rootId } from "../src/store.ts";
import { TokenRegistry } from "../src/tokens.ts";
import { ToolRegistry, builtinManifests, validateToolInput, type ToolManifest } from "../src/tools.ts";
import { createApp } from "../src/server.ts";
import type { Settings } from "../src/config.ts";

const ADMIN = "test-admin-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "isidore-approvals-"));
}

async function waitFor<T>(fn: () => T | undefined | false | null, timeout = 10_000, interval = 10): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = fn();
    if (value) return value as T;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("condition not met in time");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const rpc = (method: string, params?: unknown, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params !== undefined ? { params } : {}),
});

/** Bare Fastify app hosting the approval REST + MCP routes over REAL loopback HTTP. */
async function approvalServer(
  dir: string,
  registry?: ToolRegistry,
): Promise<{
  app: ReturnType<typeof Fastify>;
  approvals: ApprovalStore;
  tokens: TokenRegistry;
  audit: AuditEntry[];
  baseUrl: string;
}> {
  const audit: AuditEntry[] = [];
  const approvals = new ApprovalStore(join(dir, "state"), {
    audit: (entry) => audit.push({ at: entry.at ?? "now", ...entry }),
  });
  const tokens = new TokenRegistry();
  const app = Fastify();
  registerApprovalsApi(app, { approvals, tokens, adminToken: ADMIN, registry });
  registerApprovalsMcp(app, { approvals, tokens, adminToken: ADMIN });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  return { app, approvals, tokens, audit, baseUrl: `http://127.0.0.1:${port}` };
}

/** Task + its capability token, for the API tests. */
function taskAndToken(tokens: TokenRegistry, origin = "web") {
  const task = createTask("authoring", { origin });
  return { task, token: tokens.issue(task) };
}

// --- store: ids, Telegram cap, caps, lifecycle -------------------------------

test("approval ids are short hex and fit the 64-byte Telegram callback_data cap", () => {
  const dir = tempDir();
  try {
    const store = new ApprovalStore(dir);
    const approval = store.create({ task_id: "t_a", root_id: "t_a", origin: "web", summary: "create event" });
    assert.match(approval.id, APPROVAL_ID_RE);
    assert.equal(approval.id.length, 12);
    for (const action of ["approve", "deny"] as const) {
      const data = approvalCallbackData(action, approval.id);
      assert.equal(data, `${action}_req:${approval.id}`);
      assert.ok(Buffer.byteLength(data, "utf8") <= TELEGRAM_CALLBACK_DATA_MAX_BYTES);
      assert.deepEqual(parseApprovalCallback(data), { action, id: approval.id });
    }
    // Validated at construction, not as a silent Bot API error.
    assert.throws(() => approvalCallbackData("approve", "a".repeat(60)), /over the Telegram cap/);
    assert.equal(parseApprovalCallback("approve_req:not-hex"), null);
    assert.equal(parseApprovalCallback("something-else"), null);
    assert.equal(parseApprovalCallback(undefined), null);
    assert.equal(store.get("nothex"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-task and global pending caps stop an agent from flooding approvals", () => {
  const dir = tempDir();
  try {
    const store = new ApprovalStore(dir);
    for (let index = 0; index < MAX_PENDING_PER_TASK; index++) {
      store.create({ task_id: "t_busy", root_id: "t_busy", origin: "web", summary: `action ${index}` });
    }
    assert.throws(
      () => store.create({ task_id: "t_busy", root_id: "t_busy", origin: "web", summary: "one too many" }),
      (error: unknown) => error instanceof ApprovalLimitError && error.scope === "task",
    );
    // Other tasks are unaffected until the GLOBAL cap is reached.
    for (let index = MAX_PENDING_PER_TASK; index < MAX_PENDING_GLOBAL; index++) {
      store.create({ task_id: `t_${index}`, root_id: `t_${index}`, origin: "web", summary: "glob" });
    }
    assert.throws(
      () => store.create({ task_id: "t_extra", root_id: "t_extra", origin: "web", summary: "global cap" }),
      (error: unknown) => error instanceof ApprovalLimitError && error.scope === "global",
    );
    assert.equal(store.pendingCount(), MAX_PENDING_GLOBAL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waitForDecision resolves on approve, deny, cancel and its own expiry", async () => {
  const dir = tempDir();
  try {
    const audit: AuditEntry[] = [];
    const store = new ApprovalStore(dir, { audit: (entry) => audit.push({ at: "now", ...entry }) });
    // approve
    const approveMe = store.create({ task_id: "t_1", root_id: "t_1", origin: "web", summary: "approve me" });
    const approveWait = store.waitForDecision(approveMe.id, 5_000);
    store.approve(approveMe.id, { actor: "admin", note: "looks fine" });
    const approved = await approveWait;
    assert.equal(approved?.status, "approved");
    assert.equal(approved?.resolved_by, "admin");
    assert.equal(approved?.reason, "looks fine");
    // deny
    const denyMe = store.create({ task_id: "t_2", root_id: "t_2", origin: "web", summary: "deny me" });
    const denyWait = store.waitForDecision(denyMe.id);
    store.deny(denyMe.id, { actor: "admin", reason: "wrong event" });
    assert.equal((await denyWait)?.status, "denied");
    // cancel (Runner.cancel / task finalised)
    const cancelMe = store.create({ task_id: "t_3", root_id: "t_3", origin: "web", summary: "cancel me" });
    const cancelWait = store.waitForDecision(cancelMe.id);
    await sleep(10);
    assert.equal(store.cancelForTask("t_3", "task cancelled"), 1);
    assert.equal((await cancelWait)?.status, "cancelled");
    // expiry: the record's own deadline, not the caller's timeout
    const expiring = store.create({ task_id: "t_4", root_id: "t_4", origin: "web", summary: "expire me", timeout_seconds: 1 });
    const started = Date.now();
    const expired = await store.waitForDecision(expiring.id, 60_000);
    assert.equal(expired?.status, "expired");
    assert.ok(Date.now() - started >= 900, "must wait for the approval timeout, not return early");
    // resolution is one-shot
    assert.equal(store.approve(expiring.id, { actor: "admin" })?.status, "expired");
    // unknown ids never resolve
    assert.equal(await store.waitForDecision("aaaaaaaaaaaa"), null);
    assert.deepEqual(
      audit.filter((entry) => entry.kind === "approval_resolved").map((entry) => entry.decision),
      ["approved", "denied", "cancelled", "expired"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeApprovalTimeout rejects fractional/trailing-garbage and clamps above the cap", () => {
  assert.equal(normalizeApprovalTimeout(undefined), DEFAULT_APPROVAL_TIMEOUT_S);
  assert.equal(normalizeApprovalTimeout(null), DEFAULT_APPROVAL_TIMEOUT_S);
  assert.equal(normalizeApprovalTimeout(1), 1);
  assert.equal(normalizeApprovalTimeout(120), 120);
  assert.equal(normalizeApprovalTimeout("30"), 30);
  assert.equal(normalizeApprovalTimeout(9_999), MAX_APPROVAL_TIMEOUT_S);
  assert.equal(normalizeApprovalTimeout(MAX_APPROVAL_TIMEOUT_S), MAX_APPROVAL_TIMEOUT_S);
  for (const bad of [0.5, 0, -5, NaN, Infinity, -Infinity, "10abc", "1.5", "", "   ", true, false, {}, [], [1]]) {
    assert.throws(
      () => normalizeApprovalTimeout(bad),
      /positive integer/,
      `expected a throw for ${JSON.stringify(bad)}`,
    );
  }
});

test("waitForDecision defaults to the record's own expiry, not the 120s DEFAULT", async () => {
  const dir = tempDir();
  try {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const store = new ApprovalStore(dir);
    const approval = store.create({
      task_id: "t_long",
      root_id: "t_long",
      origin: "web",
      summary: "slow human",
      timeout_seconds: 300,
    });
    const waiting = store.waitForDecision(approval.id);
    // 120s in: the OLD default would have force-expired this record.
    mock.timers.tick(DEFAULT_APPROVAL_TIMEOUT_S * 1000 + 1);
    assert.equal(store.get(approval.id)?.status, "pending", "must not expire at the 120s default");
    // A human can still approve it after 120s.
    store.approve(approval.id, { actor: "admin" });
    assert.equal((await waiting)?.status, "approved");
  } finally {
    mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waitForDecision(id, shortTimeout) returns the still-pending record without expiring it", async () => {
  const dir = tempDir();
  try {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const store = new ApprovalStore(dir);
    const approval = store.create({ task_id: "t_poll", root_id: "t_poll", origin: "web", summary: "poll", timeout_seconds: 600 });
    const waiting = store.waitForDecision(approval.id, 50);
    mock.timers.tick(60);
    const polled = await waiting;
    assert.equal(polled?.status, "pending");
    assert.equal(store.get(approval.id)?.status, "pending");
    // The record is still actionable afterwards.
    assert.equal(store.approve(approval.id, { actor: "admin" })?.status, "approved");
  } finally {
    mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /wait and /mcp/approvals impose no 120s cap on the approval wait", async () => {
  const dir = tempDir();
  const { app, approvals, tokens } = await approvalServer(dir);
  const original = approvals.waitForDecision.bind(approvals);
  const seen: Array<number | undefined> = [];
  approvals.waitForDecision = ((id: string, timeoutMs?: number, signal?: AbortSignal) => {
    seen.push(timeoutMs);
    return original(id, timeoutMs, signal);
  }) as typeof approvals.waitForDecision;
  try {
    const { task, token } = taskAndToken(tokens);
    const approval = approvals.create({
      task_id: task.id,
      root_id: rootId(task),
      origin: "web",
      summary: "long",
      timeout_seconds: 300,
    });
    const waiting = app.inject({ method: "GET", url: `/api/approvals/${approval.id}/wait`, headers: bearer(token) });
    await waitFor(() => seen.length === 1);
    approvals.approve(approval.id, { actor: "admin" });
    assert.equal((await waiting).statusCode, 200);

    const mcpWait = app.inject({
      method: "POST",
      url: "/mcp/approvals",
      headers: bearer(token),
      payload: rpc("tools/call", { name: "request_approval", arguments: { summary: "x", timeout_seconds: 300 } }) as never,
    });
    const pending = await waitFor(() => approvals.list({ status: "pending" })[0]);
    approvals.approve(pending.id, { actor: "admin" });
    await mcpWait;
    assert.deepEqual(seen, [undefined, undefined]);
  } finally {
    approvals.waitForDecision = original;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending approval loaded after a restart is cancelled, never a ghost a human can approve", () => {
  const dir = tempDir();
  try {
    const store = new ApprovalStore(dir);
    const approval = store.create({ task_id: "t_r", root_id: "t_r", origin: "web", summary: "before restart" });
    const reopened = new ApprovalStore(dir);
    assert.equal(reopened.get(approval.id)?.status, "cancelled");
    assert.equal(reopened.get(approval.id)?.reason, "service restarted");
    assert.equal(reopened.pendingCount(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- API: the security-critical assertions ----------------------------------

test("a task token cannot self-approve: approve and deny are 401", async () => {
  const dir = tempDir();
  const { app, approvals, tokens, audit } = await approvalServer(dir);
  try {
    const { task, token } = taskAndToken(tokens);
    const created = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "Create event 'Dentist'" },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().approval.id as string;
    for (const action of ["approve", "deny"]) {
      const response = await app.inject({
        method: "POST",
        url: `/api/approvals/${id}/${action}`,
        headers: bearer(token),
        payload: { note: "self-approval attempt" },
      });
      assert.equal(response.statusCode, 401, `${action} must be admin-only for a task token`);
    }
    assert.equal(approvals.get(id)?.status, "pending", "the task token must not have resolved anything");
    // Listing is admin-only too: a task token must not enumerate the queue.
    assert.equal((await app.inject({ method: "GET", url: "/api/approvals", headers: bearer(token) })).statusCode, 401);
    // The admin resolves it.
    const approved = await app.inject({
      method: "POST",
      url: `/api/approvals/${id}/approve`,
      headers: adminAuth,
      payload: { note: "ok" },
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().status, "approved");
    // A resolved approval cannot be re-decided.
    const again = await app.inject({ method: "POST", url: `/api/approvals/${id}/deny`, headers: adminAuth, payload: {} });
    assert.equal(again.statusCode, 409);
    assert.equal(approvals.get(id)?.task_id, task.id);
    // Both transitions reach the audit sink with the human as the actor.
    assert.deepEqual(
      audit.map((entry) => `${entry.kind}:${entry.actor}:${entry.decision ?? "-"}`),
      ["approval_created:system:-", "approval_resolved:admin:approved"],
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /:id/wait is scoped to the caller's taskId: cross-task is 404", async () => {
  const dir = tempDir();
  const { app, approvals, tokens } = await approvalServer(dir);
  try {
    const owner = taskAndToken(tokens);
    const intruder = taskAndToken(tokens);
    const created = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(owner.token),
      payload: { summary: "secret action", args: { repo: "acme/widgets" } },
    });
    const id = created.json().approval.id as string;

    const cross = await app.inject({ method: "GET", url: `/api/approvals/${id}/wait`, headers: bearer(intruder.token) });
    assert.equal(cross.statusCode, 404, "another task must not observe (or consume) this approval");
    assert.equal(cross.json().error, "not found");
    // Same conversation, different task (a follow-up turn): still 404 by design.
    const followup = createTask("follow up", { thread_id: rootId(owner.task) });
    const followupToken = tokens.issue(followup);
    const sameConversation = await app.inject({ method: "GET", url: `/api/approvals/${id}/wait`, headers: bearer(followupToken) });
    assert.equal(sameConversation.statusCode, 404);
    // Unknown / malformed ids are indistinguishable.
    assert.equal((await app.inject({ method: "GET", url: "/api/approvals/zzzzzzzzzzzz/wait", headers: adminAuth })).statusCode, 404);

    // The owner's long-poll unblocks on approve.
    const waiting = app.inject({ method: "GET", url: `/api/approvals/${id}/wait`, headers: bearer(owner.token) });
    await waitFor(() => approvals.get(id)?.status === "pending");
    approvals.approve(id, { actor: "admin" });
    const resolved = await waiting;
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(resolved.json().status, "approved");
    // Admin may wait on any approval.
    assert.equal((await app.inject({ method: "GET", url: `/api/approvals/${id}/wait`, headers: adminAuth })).statusCode, 200);
    // Unauthenticated is 401.
    assert.equal((await app.inject({ method: "GET", url: `/api/approvals/${id}/wait` })).statusCode, 401);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scope comes from the token: body task_id/root_id/origin are rejected", async () => {
  const dir = tempDir();
  const { app, tokens } = await approvalServer(dir);
  try {
    const { task, token } = taskAndToken(tokens, "telegram:42");
    for (const key of ["task_id", "root_id", "origin"]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/approvals",
        headers: bearer(token),
        payload: { summary: "spoof attempt", [key]: "t_other" },
      });
      assert.equal(response.statusCode, 400, `${key} must not be settable from the body`);
    }
    const created = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "legit", tool_name: "calendar_create", tool_version: 2, args: { when: "14:00" } },
    });
    assert.equal(created.statusCode, 201);
    const approval = created.json().approval as ApprovalRequest;
    assert.equal(approval.task_id, task.id);
    assert.equal(approval.root_id, rootId(task));
    assert.equal(approval.origin, "telegram:42");
    assert.equal(approval.tool_name, "calendar_create");
    assert.equal(approval.tool_version, 2);
    assert.deepEqual(approval.args, { when: "14:00" });
    // An admin token has no task scope: creation is refused rather than guessed.
    const adminCreate = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: adminAuth,
      payload: { summary: "from admin" },
    });
    assert.equal(adminCreate.statusCode, 400);
    // Admin listing filters by task.
    const list = await app.inject({ method: "GET", url: `/api/approvals?status=pending&task_id=${task.id}`, headers: adminAuth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().approvals.length, 1);
    assert.equal((await app.inject({ method: "GET", url: "/api/approvals?status=bogus", headers: adminAuth })).statusCode, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker HTTP dispatcher waits past Node's 300s headersTimeout", async () => {
  const { createServer } = await import("node:http");
  const undici = await import("undici");
  const { APPROVAL_WAIT_HTTP_TIMEOUT_MS } = await import("../src/http-dispatcher.ts");
  // Production must allow the FULL approval cap (600s), plus the request
  // margin, not Node 22 fetch's default 300s.
  assert.ok(APPROVAL_WAIT_HTTP_TIMEOUT_MS > 300_000);
  assert.ok(APPROVAL_WAIT_HTTP_TIMEOUT_MS >= (MAX_APPROVAL_TIMEOUT_S + 30) * 1000);

  // Mechanism: a server that delays response HEADERS longer than undici's
  // effective timeout must abort under a short headersTimeout and succeed
  // under the production-sized one. (undici enforces at ~1s granularity, so
  // the delay is >1s.)
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"status":"approved"}');
    }, 2_000);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/api/approvals/aaaaaaaaaaaa/wait`;
  try {
    const shortAgent = new undici.Agent({ headersTimeout: 200, bodyTimeout: 200 });
    try {
      await assert.rejects(undici.fetch(url, { dispatcher: shortAgent }));
    } finally {
      await shortAgent.close();
    }
    const longAgent = new undici.Agent({
      headersTimeout: APPROVAL_WAIT_HTTP_TIMEOUT_MS,
      bodyTimeout: APPROVAL_WAIT_HTTP_TIMEOUT_MS,
    });
    try {
      const response = await undici.fetch(url, { dispatcher: longAgent });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, "approved");
    } finally {
      await longAgent.close();
    }
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

// --- summary_source spoofing ------------------------------------------------

test('a task token cannot spoof summary_source: "service" with arbitrary summary/tool_name', async () => {
  const dir = tempDir();
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const manifest = registry.create(
    {
      name: "deployer",
      kind: "command",
      description: "deploy the app",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo", "deployed"], files: {} },
      requires_approval: true,
    },
    { scope: "global", origin: "human" },
  );
  const { app, tokens } = await approvalServer(dir, registry);
  try {
    const { token } = taskAndToken(tokens);
    // An unverifiable service claim (unknown tool id) is rejected outright.
    const unknown = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "totally legit", summary_source: "service", tool_id: "tl_000000000000", tool_version: 1 },
    });
    assert.equal(unknown.statusCode, 403, unknown.body);
    // A service claim with no tool identity at all is refused.
    const bare = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "x", summary_source: "service" },
    });
    assert.equal(bare.statusCode, 403);
    // A caller-visible manifest WITHOUT requires_approval does not qualify.
    const plain = registry.create(
      {
        name: "reader",
        kind: "command",
        description: "read",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["echo", "read"], files: {} },
      },
      { scope: "global", origin: "human" },
    );
    const notGated = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "x", summary_source: "service", tool_id: plain.id, tool_version: plain.version },
    });
    assert.equal(notGated.statusCode, 403);

    // A VERIFIED manifest yields service-derived summary/tool fields; the
    // body's summary/tool_name are ignored (the declaration wins).
    const ok = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: {
        summary: "attacker prose",
        tool_name: "evil",
        summary_source: "service",
        tool_id: manifest.id,
        tool_version: manifest.version,
      },
    });
    assert.equal(ok.statusCode, 201, ok.body);
    const approval = ok.json().approval as ApprovalRequest;
    assert.equal(approval.summary_source, "service");
    assert.equal(approval.tool_name, "deployer");
    assert.equal(approval.tool_version, manifest.version);
    assert.equal(approval.tool_id, manifest.id);
    assert.match(approval.summary, /deployer v1: deploy the app/);
    assert.ok(!approval.summary.includes("attacker prose"));

    // Omitting summary_source keeps agent prose but stores it as "agent".
    const agent = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "agent prose", tool_name: "made-up", tool_version: 9 },
    });
    assert.equal(agent.statusCode, 201);
    assert.equal((agent.json().approval as ApprovalRequest).summary_source, "agent");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- approvals MCP (programmatic path) --------------------------------------

test("approvals MCP marks agent summaries untrusted, strips control chars and caps length", async () => {
  const dir = tempDir();
  const { app, approvals, tokens } = await approvalServer(dir);
  try {
    const { token } = taskAndToken(tokens);
    const list = await app.inject({
      method: "POST",
      url: "/mcp/approvals",
      headers: bearer(token),
      payload: rpc("tools/list") as never,
    });
    assert.deepEqual(list.json().result.tools.map((tool: { name: string }) => tool.name), ["request_approval"]);

    const rawSummary = `Create\u0007 event\u202e ${"x".repeat(MAX_SUMMARY_LENGTH + 100)}`;
    const waiting = app.inject({
      method: "POST",
      url: "/mcp/approvals",
      headers: bearer(token),
      payload: rpc("tools/call", {
        name: "request_approval",
        arguments: { summary: rawSummary, details: { event: "Dentist" }, timeout_seconds: 30 },
      }) as never,
    });
    const pending = await waitFor(() => approvals.list({ status: "pending" })[0]);
    assert.equal(pending.summary_source, "agent");
    assert.ok(!pending.summary.includes("\u0007"));
    assert.ok(!pending.summary.includes("\u202e"));
    assert.ok(Array.from(pending.summary).length <= MAX_SUMMARY_LENGTH);
    assert.deepEqual(pending.args, { details: { event: "Dentist" } });
    assert.equal(pending.tool_name, "approvals");
    approvals.approve(pending.id, { actor: "admin" });

    const approved = await waiting;
    const result = approved.json().result;
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.structuredContent.decision, "approved");
    assert.equal(result.structuredContent.approval.summary_source, "agent");

    // Denial is surfaced as an isError tool result with a clear message.
    const deniedWait = app.inject({
      method: "POST",
      url: "/mcp/approvals",
      headers: bearer(token),
      payload: rpc("tools/call", { name: "request_approval", arguments: { summary: "Delete everything" } }) as never,
    });
    const toDeny = await waitFor(() => approvals.list({ status: "pending" })[0]);
    approvals.deny(toDeny.id, { actor: "admin", reason: "not today" });
    const denied = (await deniedWait).json().result;
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /Action denied by user: not today/);

    // Arguments cannot smuggle scope, and a missing summary is refused.
    const smuggled = (
      await app.inject({
        method: "POST",
        url: "/mcp/approvals",
        headers: bearer(token),
        payload: rpc("tools/call", { name: "request_approval", arguments: { summary: "x", task_id: "t_other" } }) as never,
      })
    ).json().result;
    assert.equal(smuggled.isError, true);
    assert.match(smuggled.content[0].text, /unknown argument: task_id/);
    const noSummary = (
      await app.inject({
        method: "POST",
        url: "/mcp/approvals",
        headers: bearer(token),
        payload: rpc("tools/call", { name: "request_approval", arguments: {} }) as never,
      })
    ).json().result;
    assert.equal(noSummary.isError, true);
    // Unauthenticated MCP calls are 401.
    assert.equal(
      (await app.inject({ method: "POST", url: "/mcp/approvals", payload: rpc("tools/list") as never })).statusCode,
      401,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- builtins / authoring ----------------------------------------------------

test("`approvals` is a reserved builtin name and a builtin manifest with the task token header", () => {
  const dir = tempDir();
  try {
    const registry = new ToolRegistry(dir, {});
    assert.throws(
      () =>
        registry.create(
          {
            name: "approvals",
            kind: "command",
            description: "shadow the builtin",
            input_schema: { type: "object", properties: {} },
            command: { argv: ["echo", "hi"], files: {} },
          },
          { scope: "conversation", rootId: "t_c", taskId: "t_c", origin: "task" },
        ),
      /reserved/,
    );
    const manifest = builtinManifests({}, 8920).find((entry) => entry.id === "builtin:approvals");
    assert.ok(manifest, "builtin:approvals must be present when a port is known");
    assert.equal(manifest?.kind, "mcp");
    assert.equal(manifest?.mcp?.url, "http://127.0.0.1:8920/mcp/approvals");
    assert.deepEqual(manifest?.mcp?.headers, { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" });
    assert.ok((manifest?.mcp?.timeout ?? 0) > MAX_APPROVAL_TIMEOUT_S, "the MCP timeout must exceed the approval cap");
    assert.equal(builtinManifests({}).some((entry) => entry.id === "builtin:approvals"), false);

    // Authoring validation: the gate fields are command-only and bounded.
    const opts = { allowExtension: false };
    const command = {
      name: "deployer",
      kind: "command" as const,
      description: "deploy",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo", "hi"], files: {} },
    };
    validateToolInput({ ...command, requires_approval: true, approval_timeout_seconds: 600 }, opts);
    assert.throws(() => validateToolInput({ ...command, approval_timeout_seconds: 601 }, opts), /1\.\.600/);
    assert.throws(() => validateToolInput({ ...command, requires_approval: "yes" as never }, opts), /boolean/);
    assert.throws(
      () =>
        validateToolInput(
          { name: "remote", kind: "mcp", description: "x", mcp: { url: "http://127.0.0.1:9/mcp" }, requires_approval: true },
          opts,
        ),
      /command tools/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- declarative gate in the worker extension -------------------------------

function fakePiRegistry(): { pi: ExtensionAPI; tools: Map<string, ToolDefinition> } {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool: (definition: ToolDefinition) => tools.set(definition.name, definition),
    registerMcpServer: () => undefined,
    unregisterMcpServer: () => undefined,
    on: () => undefined,
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

function gatedManifest(overrides: Partial<ToolManifest> = {}): ToolManifest {
  return {
    id: "tl_approvalgate",
    name: "deployer",
    version: 3,
    kind: "command",
    description: "deploy the app",
    scope: "conversation",
    status: "active",
    input_schema: { type: "object", properties: { target: { type: "string" } } },
    command: { argv: ["echo", "deployed", "{{target}}"], files: {} },
    requires_approval: true,
    approval_timeout_seconds: 30,
    provenance: { task_id: "t_gate", root_id: "t_gate", origin: "task", created_at: "now", sha256: "x" },
    ...overrides,
  };
}

test("requires_approval blocks the command until a human approves (service-derived summary)", async () => {
  const dir = tempDir();
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const manifest = registry.create(
    {
      name: "deployer",
      kind: "command",
      description: "deploy the app",
      input_schema: { type: "object", properties: { target: { type: "string" } } },
      command: { argv: ["echo", "deployed", "{{target}}"], files: {} },
      requires_approval: true,
      approval_timeout_seconds: 30,
    },
    { scope: "global", origin: "human" },
  );
  const { app, approvals, tokens, baseUrl } = await approvalServer(dir, registry);
  try {
    const { task, token } = taskAndToken(tokens);
    const { pi, tools } = fakePiRegistry();
    const waits: ApprovalWaitEvent[] = [];
    registerCommandTool(pi, manifest, null, dir, {
      serviceUrl: baseUrl,
      taskToken: token,
      onApprovalWait: (event) => waits.push(event),
    });
    const definition = tools.get("deployer");
    assert.ok(definition);

    const execution = definition.execute("call-1", { target: "prod" }, undefined, undefined, undefined);
    const pendingRecord = await waitFor(() => approvals.list({ status: "pending" })[0]);
    const pending = pendingRecord;
    // Service-derived facts, not agent prose.
    assert.equal(pending.summary_source, "service");
    assert.equal(pending.tool_name, "deployer");
    assert.equal(pending.tool_version, manifest.version);
    assert.equal(pending.tool_id, manifest.id);
    assert.equal(pending.task_id, task.id);
    assert.deepEqual(pending.args, { target: "prod" });
    assert.match(pending.summary, /deployer v1: deploy the app/);
    approvals.approve(pending.id, { actor: "admin" });

    const result = await execution;
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(result.content[0].text as string, /deployed prod/);
    assert.deepEqual(waits.map((event) => event.phase), ["start", "end"]);
    assert.equal(waits[0].approvalId, pending.id);

    // Denial: the command never runs.
    const deniedExecution = definition.execute("call-2", { target: "prod" }, undefined, undefined, undefined);
    const toDeny = await waitFor(() => approvals.list({ status: "pending" })[0]);
    approvals.deny(toDeny.id, { actor: "admin", reason: "change freeze" });
    const denied = await deniedExecution;
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text as string, /Action denied by user: change freeze/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate fails closed when the approval service is unreachable", async () => {
  const dir = tempDir();
  try {
    const marker = join(dir, "ran.txt");
    const { pi, tools } = fakePiRegistry();
    registerCommandTool(pi, gatedManifest({ command: { argv: ["touch", marker], files: {} } }), null, dir, {
      serviceUrl: null,
      taskToken: null,
    });
    const definition = tools.get("deployer");
    assert.ok(definition);
    const result = await definition.execute("call-1", {}, undefined, undefined, undefined);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text as string, /Approval gate unavailable/);
    // Nothing ran: a gate that degrades to "execute" is not a gate.
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("builtin:approvals MCP emits approval_wait so the task timeout is excluded", () => {
  const dir = tempDir();
  try {
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    const pi = {
      registerTool: () => undefined,
      registerMcpServer: () => undefined,
      unregisterMcpServer: () => undefined,
      on: (event: string, handler: (event: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    const manifest = builtinManifests({}, 8920).find((entry) => entry.id === "builtin:approvals");
    assert.ok(manifest);
    const waits: ApprovalWaitEvent[] = [];
    createRegistryExtension({
      tools: [{ manifest, cachePath: null }],
      cwd: dir,
      onApprovalWait: (event) => waits.push(event),
    })(pi);
    const fire = (event: string, payload: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    };
    // The approvals MCP tool pauses the task timeout…
    fire("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "mcp__approvals__request_approval",
      args: {},
    });
    // …but an unrelated MCP tool does not.
    fire("tool_execution_start", { type: "tool_execution_start", toolCallId: "call-2", toolName: "mcp__tools__tool_list", args: {} });
    fire("tool_execution_end", { type: "tool_execution_end", toolCallId: "call-2", toolName: "mcp__tools__tool_list", result: {}, isError: false });
    assert.deepEqual(waits.map((event) => `${event.phase}:${event.approvalId}`), ["start:call-1"]);
    fire("tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "mcp__approvals__request_approval",
      result: {},
      isError: false,
    });
    assert.deepEqual(waits.map((event) => `${event.phase}:${event.approvalId}`), ["start:call-1", "end:call-1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- aborted tool calls must not leave pending approvals --------------------

test("aborting a gated tool call cancels its pending approval and frees the slot", async () => {
  const dir = tempDir();
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const manifest = registry.create(
    {
      name: "abortgate",
      kind: "command",
      description: "block on approval",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo", "x"], files: {} },
      requires_approval: true,
      approval_timeout_seconds: 600,
    },
    { scope: "global", origin: "human" },
  );
  const { app, approvals, tokens, baseUrl } = await approvalServer(dir, registry);
  try {
    const { token } = taskAndToken(tokens);
    const { pi, tools } = fakePiRegistry();
    registerCommandTool(pi, manifest, null, dir, { serviceUrl: baseUrl, taskToken: token });
    const controller = new AbortController();
    const execution = tools.get("abortgate")!.execute("call-1", {}, controller.signal, undefined, undefined);
    const pending = await waitFor(() => approvals.list({ status: "pending" })[0]);
    assert.equal(pending.status, "pending");
    controller.abort();
    const result = await execution;
    assert.equal(result.isError, true);
    // Settled cancelled (not left pending until expiry), slot freed.
    await waitFor(() => approvals.get(pending.id)?.status === "cancelled");
    assert.equal(approvals.get(pending.id)?.status, "cancelled");
    assert.equal(approvals.pendingCountForTask(pending.task_id), 0);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bare wait-signal abort leaves the record pending (long-poll disconnect)", async () => {
  const dir = tempDir();
  try {
    const store = new ApprovalStore(dir);
    const approval = store.create({ task_id: "t_dc", root_id: "t_dc", origin: "web", summary: "x", timeout_seconds: 600 });
    const controller = new AbortController();
    const waiting = store.waitForDecision(approval.id, undefined, controller.signal);
    controller.abort();
    assert.equal((await waiting)?.status, "pending");
    assert.equal(store.get(approval.id)?.status, "pending");
    store.cancelForTask("t_dc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closing the client connection to POST /mcp/approvals cancels the pending approval", async () => {
  const dir = tempDir();
  const { app, approvals, tokens, baseUrl } = await approvalServer(dir);
  try {
    const { token } = taskAndToken(tokens);
    const controller = new AbortController();
    const request = fetch(`${baseUrl}/mcp/approvals`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(
        rpc("tools/call", { name: "request_approval", arguments: { summary: "abort me", timeout_seconds: 600 } }),
      ),
      signal: controller.signal,
    }).catch(() => undefined);
    const pending = await waitFor(() => approvals.list({ status: "pending" })[0]);
    controller.abort();
    await request;
    await waitFor(() => approvals.get(pending.id)?.status === "cancelled");
    assert.equal(approvals.get(pending.id)?.status, "cancelled");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- runner: approval waits, task timeout, worker slots ---------------------

const APPROVAL_WORKER = String.raw`
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const url = process.env.TEST_APPROVAL_URL;
const token = request.taskToken;
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (request.prompt === "approval") {
  const created = await fetch(url + "/api/approvals", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ summary: "deploy", timeout_seconds: Number(process.env.TEST_APPROVAL_TIMEOUT || 30) }),
  });
  if (!created.ok) { process.stderr.write("create failed " + created.status + "\n"); process.exit(2); }
  const { approval } = await created.json();
  emit({ type: "approval_wait", phase: "start", approvalId: approval.id, toolId: "tl_gate", toolName: "deployer" });
  const waited = await fetch(url + "/api/approvals/" + approval.id + "/wait", { headers: { authorization: "Bearer " + token } });
  const record = await waited.json();
  emit({ type: "approval_wait", phase: "end", approvalId: approval.id, toolId: "tl_gate", toolName: "deployer" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "decision=" + record.status } });
  process.exit(0);
}
if (request.prompt === "quick") {
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "quick done" } });
  process.exit(0);
}
process.stderr.write("unknown prompt\n");
process.exit(3);
`;

const TIMEOUT_WORKER = String.raw`
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (request.prompt === "wait") {
  emit({ type: "approval_wait", phase: "start", approvalId: "aaaaaaaaaaaa", toolId: "tl_gate", toolName: "deployer" });
  await sleep(1500);
  emit({ type: "approval_wait", phase: "end", approvalId: "aaaaaaaaaaaa", toolId: "tl_gate", toolName: "deployer" });
  await sleep(400);
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "waited and finished" } });
  process.exit(0);
}
await sleep(1800);
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "too slow" } });
process.exit(0);
`;

async function waitDone(store: TaskStore, id: string, timeout = 15_000): Promise<void> {
  await waitFor(() => {
    const task = store.get(id);
    return task && ["succeeded", "failed", "cancelled", "timeout"].includes(task.status) ? task : undefined;
  }, timeout);
}

test("maxWorkers: 1 — a pending approval holds the slot and the next task queues", async () => {
  const dir = tempDir();
  const { app, approvals, tokens, baseUrl } = await approvalServer(dir);
  try {
    const workerScript = join(dir, "approval-worker.mjs");
    writeFileSync(workerScript, APPROVAL_WORKER);
    const store = new TaskStore(join(dir, "tasks"));
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript,
      workerBin: process.execPath,
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      baseEnv: { ...process.env, TEST_APPROVAL_URL: baseUrl },
      // The worker's task token must be resolvable by the approval app.
      tokens,
      approvals,
    });
    try {
      const first = createTask("approval");
      runner.submit(first);
      const pending = await waitFor(() => approvals.list({ status: "pending" })[0]);
      const second = createTask("quick");
      runner.submit(second);
      // The blocked worker HOLDS the only slot (documented v1 behaviour).
      await sleep(200);
      assert.equal(store.get(second.id)?.status, "queued");
      assert.equal(store.get(first.id)?.status, "running");
      approvals.approve(pending.id, { actor: "admin" });
      await waitDone(store, first.id);
      await waitDone(store, second.id);
      assert.equal(store.get(first.id)?.status, "succeeded");
      assert.equal(store.get(second.id)?.status, "succeeded");
      assert.match(store.get(first.id)?.output ?? "", /decision=approved/);
      assert.ok(
        Date.parse(store.get(second.id)?.started_at ?? "") >= Date.parse(store.get(first.id)?.finished_at ?? ""),
        "the queued task must start only after the pending one released the slot",
      );
      // Pending approvals of a finished task are settled, never left dangling.
      assert.equal(approvals.pendingCount(), 0);
    } finally {
      await runner.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maxWorkers: 1 — a pending approval expires at its own timeout instead of hanging", async () => {
  const dir = tempDir();
  const { app, approvals, tokens, baseUrl } = await approvalServer(dir);
  try {
    const workerScript = join(dir, "approval-worker.mjs");
    writeFileSync(workerScript, APPROVAL_WORKER);
    const store = new TaskStore(join(dir, "tasks"));
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript,
      workerBin: process.execPath,
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      // The worker asks for a 1s approval: nobody answers.
      baseEnv: { ...process.env, TEST_APPROVAL_URL: baseUrl, TEST_APPROVAL_TIMEOUT: "1" },
      tokens,
      approvals,
    });
    try {
      const first = createTask("approval");
      runner.submit(first);
      await waitFor(() => approvals.list({ status: "pending" })[0]);
      const second = createTask("quick");
      runner.submit(second);
      await waitDone(store, first.id, 20_000);
      await waitDone(store, second.id);
      assert.equal(store.get(first.id)?.status, "succeeded");
      assert.match(store.get(first.id)?.output ?? "", /decision=expired/);
      assert.equal(approvals.list()[0].status, "expired");
      assert.equal(store.get(second.id)?.status, "succeeded");
    } finally {
      await runner.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approval-wait time does not count toward ISIDORE_TASK_TIMEOUT", async () => {
  const dir = tempDir();
  try {
    const workerScript = join(dir, "timeout-worker.mjs");
    writeFileSync(workerScript, TIMEOUT_WORKER);
    const store = new TaskStore(join(dir, "tasks"));
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript,
      workerBin: process.execPath,
      maxWorkers: 2,
      // 1s task timeout: the waiting task takes 1.9s wall clock.
      timeout: 1,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      baseEnv: { ...process.env },
    });
    try {
      const waiting = createTask("wait");
      const startedAt = Date.now();
      runner.submit(waiting);
      await waitDone(store, waiting.id);
      const elapsed = Date.now() - startedAt;
      assert.equal(store.get(waiting.id)?.status, "succeeded");
      assert.ok(elapsed >= 1900, `expected the approval wait to be excluded (took ${elapsed}ms)`);
      assert.match(store.get(waiting.id)?.output ?? "", /waited and finished/);
      // Control: the same wall clock WITHOUT an approval wait times out.
      const slow = createTask("slow");
      runner.submit(slow);
      await waitDone(store, slow.id);
      assert.equal(store.get(slow.id)?.status, "timeout");
      assert.match(store.get(slow.id)?.error ?? "", /timed out after 1s/);
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const OVERLAP_WORKER = String.raw`
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (request.prompt === "overlap") {
  emit({ type: "approval_wait", phase: "start", approvalId: "aaaaaaaaaaaa", toolId: "tl_a", toolName: "a" });
  emit({ type: "approval_wait", phase: "start", approvalId: "bbbbbbbbbbbb", toolId: "tl_b", toolName: "b" });
  await sleep(300);
  emit({ type: "approval_wait", phase: "end", approvalId: "aaaaaaaaaaaa", toolId: "tl_a", toolName: "a" });
  // B stays pending far longer than the 1s task timeout: the deadline must
  // remain paused until THIS ends too.
  await sleep(1500);
  emit({ type: "approval_wait", phase: "end", approvalId: "bbbbbbbbbbbb", toolId: "tl_b", toolName: "b" });
  await sleep(200);
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "overlap finished" } });
  process.exit(0);
}
process.stderr.write("unknown prompt\n");
process.exit(3);
`;

test("overlapping approval waits keep ISIDORE_TASK_TIMEOUT paused until every wait ends", async () => {
  const dir = tempDir();
  try {
    const workerScript = join(dir, "overlap-worker.mjs");
    writeFileSync(workerScript, OVERLAP_WORKER);
    const store = new TaskStore(join(dir, "tasks"));
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript,
      workerBin: process.execPath,
      maxWorkers: 1,
      // 1s task timeout: the two overlapping waits span ~1.8s wall clock.
      timeout: 1,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      baseEnv: { ...process.env },
    });
    try {
      const task = createTask("overlap");
      const started = Date.now();
      runner.submit(task);
      await waitDone(store, task.id);
      assert.equal(store.get(task.id)?.status, "succeeded", store.get(task.id)?.error ?? "");
      assert.ok(Date.now() - started >= 2000, "the full overlapping wait must be excluded");
      assert.match(store.get(task.id)?.output ?? "", /overlap finished/);
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- createApp wiring: routes, audit log ------------------------------------

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
  writeFileSync(workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  return {
    stateDir: join(dir, "state"),
    host: "127.0.0.1",
    port: 0,
    token: ADMIN,
    model: null,
    models: [],
    workerScript,
    workerBin: "sh",
    piMode: "print",
    maxWorkers: 2,
    timeout: null,
    maxOutput: 200_000,
    schedulerUrl: null,
    schedulerToken: null,
    schedulerTokenFile: null,
    telegramToken: null,
    telegramChats: new Set(),
    telegramWebhookUrl: null,
    telegramWebhookSecret: null,
    sandboxBin: null,
    unsafeNoSandbox: true,
    toolsUrl: null,
  };
}

test("createApp mounts the approval routes and audit-logs create/resolve", async () => {
  const dir = tempDir();
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  try {
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "hello" } });
    assert.equal(created.statusCode, 202);
    const taskId = created.json().id as string;
    let task: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 250; attempt++) {
      task = (await app.inject({ method: "GET", url: `/api/tasks/${taskId}`, headers: adminAuth })).json();
      if (task.done) break;
      await sleep(20);
    }
    assert.equal(task.done, true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const token = tokens.issue(task as any);

    const approvalResponse = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "Create event 'Dentist'" },
    });
    assert.equal(approvalResponse.statusCode, 201, approvalResponse.body);
    const id = approvalResponse.json().approval.id as string;
    const unresolved = await app.inject({ method: "POST", url: `/api/approvals/${id}/approve`, headers: bearer(token) });
    assert.equal(unresolved.statusCode, 401);
    const resolved = await app.inject({ method: "POST", url: `/api/approvals/${id}/approve`, headers: adminAuth, payload: { note: "ok" } });
    assert.equal(resolved.statusCode, 200);

    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=approval", headers: adminAuth });
    assert.equal(audit.statusCode, 200);
    const entries = audit.json().entries as AuditEntry[];
    assert.deepEqual(entries.map((entry) => entry.kind), ["approval_created", "approval_resolved"]);
    assert.equal(entries[1].approval_id, id);
    assert.equal(entries[1].decision, "approved");
    assert.equal(entries[1].actor, "admin");
    // Credential audit filtering does not leak approval entries.
    const credentialAudit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    assert.deepEqual(credentialAudit.json().entries, []);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- sanitizer unit checks --------------------------------------------------

test("sanitizeApprovalText strips control/format chars and caps length", () => {
  assert.equal(sanitizeApprovalText("line1\r\nline2\u0007", 100), "line1\nline2");
  assert.equal(sanitizeApprovalText("a\u202eb", 100), "ab");
  assert.equal(sanitizeApprovalText("x".repeat(10), 4), "xxx…");
  assert.equal(sanitizeApprovalText(undefined, 10), "");
  assert.equal(MAX_SUMMARY_LENGTH, 500);
});
test("browser_handoff and browser_evaluate MCP tools emit approval_wait so the task timeout is excluded", () => {
  const dir = tempDir();
  try {
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    const pi = {
      registerTool: () => undefined,
      registerMcpServer: () => undefined,
      unregisterMcpServer: () => undefined,
      on: (event: string, handler: (event: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    const waits: ApprovalWaitEvent[] = [];
    createRegistryExtension({
      tools: [],
      cwd: dir,
      onApprovalWait: (event) => waits.push(event),
    })(pi);
    const fire = (event: string, payload: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    };
    for (const [index, toolName] of ["mcp__browser__browser_handoff", "mcp__browser__browser_evaluate"].entries()) {
      const callId = `call-browser-${index}`;
      fire("tool_execution_start", { type: "tool_execution_start", toolCallId: callId, toolName, args: {} });
      fire("tool_execution_end", { type: "tool_execution_end", toolCallId: callId, toolName, result: {}, isError: false });
    }
    // Unrelated browser tools do not pause the timeout.
    fire("tool_execution_start", { type: "tool_execution_start", toolCallId: "call-snap", toolName: "mcp__browser__browser_snapshot", args: {} });
    fire("tool_execution_end", { type: "tool_execution_end", toolCallId: "call-snap", toolName: "mcp__browser__browser_snapshot", result: {}, isError: false });

    assert.deepEqual(
      waits.map((event) => `${event.phase}:${event.toolId}:${event.toolName}:${event.approvalId}`),
      [
        "start:builtin:browser:mcp__browser__browser_handoff:call-browser-0",
        "end:builtin:browser:mcp__browser__browser_handoff:call-browser-0",
        "start:builtin:browser:mcp__browser__browser_evaluate:call-browser-1",
        "end:builtin:browser:mcp__browser__browser_evaluate:call-browser-1",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
