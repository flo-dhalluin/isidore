/**
 * Human admin surface tests (Phase 4): /api/tools is ADMIN-ONLY on every
 * route (task tokens get 401, not 404), approval is the only human-gated
 * path to active+global (with a name-collision re-check), reject/disable/
 * enable semantics, rollback to immutable versions, and delete sweeping
 * every tool-cache copy. Spawn effects are verified through the real runner
 * with a worker that dumps its WorkerRequest; conversation-scoped tools are
 * checked via lineage children (conversation_id) of the authoring conversation.
 * Registration (not just composition) is verified by feeding the resolved
 * post-approval tool set through createRegistryExtension with a fake pi that
 * captures registerTool/registerMcpServer calls.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CollectionRegistry } from "../src/collections.ts";
import { toolCacheDir, toolsDir, type Settings } from "../src/config.ts";
import { createRegistryExtension } from "../src/registry-extension.ts";
import { createApp } from "../src/server.ts";
import { ToolRegistry, type ToolScope } from "../src/tools.ts";

const ADMIN = "test-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
  // Dump the WorkerRequest so tests can verify the composed tool set.
  writeFileSync(workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  return {
    stateDir: join(dir, "state"),
    host: "127.0.0.1",
    port: 0,
    token: ADMIN,
    model: null,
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

type App = Awaited<ReturnType<typeof createApp>>["app"];
type Tokens = Awaited<ReturnType<typeof createApp>>["tokens"];

/**
 * Mint a task token for a REAL persisted conversation. The conversation must
 * exist in the store so spawns can target it via conversation_id (lineage);
 * the runner revokes the spawn token at finalise, so re-issue one afterwards.
 */
async function conversation(app: App, tokens: Tokens, origin = "web") {
  const task = await makeTask(app, "authoring conversation", undefined, origin);
  return { task, rootId: task.id, token: tokens.issue(task) };
}

const rpc = (method: string, params?: unknown, id: number = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });

/** tools/call over the authoring MCP; returns the CallToolResult. */
async function call(app: App, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await app.inject({ method: "POST", url: "/mcp/tools", headers: bearer(token), payload: rpc("tools/call", { name, arguments: args }) as never });
  assert.equal(response.statusCode, 200);
  const result = response.json().result;
  assert.ok(result, `expected a result: ${response.body}`);
  return result as { content: Array<{ type: string; text?: string }>; structuredContent?: any; isError?: boolean };
}

const createArgs = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  kind: "command",
  description: `test tool ${name}`,
  input_schema: { type: "object", properties: {} },
  argv: ["echo", "hi"],
  files: { "run.sh": "#!/bin/sh\necho hi\n" },
  ...overrides,
});

/** Create a tool through the MCP as a task; returns its manifest. */
async function author(app: App, token: string, name: string, overrides: Record<string, unknown> = {}) {
  const created = await call(app, token, "tool_create", createArgs(name, overrides));
  assert.ok(!created.isError, JSON.stringify(created));
  return created.structuredContent.manifest;
}

async function makeTask(app: App, prompt: string, conversationId?: string, origin = "web"): Promise<any> {
  const created = await app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: adminAuth,
    payload: { prompt, origin, ...(conversationId !== undefined ? { conversation_id: conversationId } : {}) },
  });
  assert.equal(created.statusCode, 202);
  const id = created.json().id;
  for (let i = 0; i < 250; i++) {
    const response = await app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: adminAuth });
    const task = response.json();
    if (task.done) return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("task did not finish");
}

const workerRequest = (task: any): any => JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));

/** Fake pi capturing registrations, to assert tools are REGISTERED, not just composed. */
function registrationProbe() {
  const toolNames: string[] = [];
  const serverNames: string[] = [];
  const pi = {
    registerTool: (def: { name: string }) => {
      toolNames.push(def.name);
    },
    registerMcpServer: (name: string) => {
      serverNames.push(name);
    },
    unregisterMcpServer: () => {},
    on: () => () => {},
  } as unknown as ExtensionAPI;
  return { pi, toolNames, serverNames };
}

test("every /api/tools route is admin-only: no token, bogus token and task tokens get 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  const other = await conversation(app, tokens);
  try {
    const manifest = await author(app, owner.token, "owned");
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/tools"],
      ["POST", "/api/tools", { name: "sneaky", kind: "command", description: "d" }],
      ["GET", `/api/tools/${manifest.id}`],
      ["GET", `/api/tools/${manifest.id}?version=1`],
      ["POST", `/api/tools/${manifest.id}/approve`],
      ["POST", `/api/tools/${manifest.id}/reject`],
      ["POST", `/api/tools/${manifest.id}/disable`],
      ["POST", `/api/tools/${manifest.id}/enable`],
      ["POST", `/api/tools/${manifest.id}/rollback`, { version: 1 }],
      ["DELETE", `/api/tools/${manifest.id}`],
      ["GET", "/api/tools/tl_unknown"],
      ["POST", "/api/tools/tl_unknown/approve"],
      ["DELETE", "/api/tools/tl_unknown"],
    ];
    // The OWNER's own task token is refused too: 401, never 404 or 200.
    for (const headers of [{}, bearer("bogus"), bearer(owner.token), bearer(other.token)]) {
      for (const [method, url, payload] of routes) {
        const response = await app.inject({ method: method as "GET", url, headers, payload: payload as never });
        assert.equal(response.statusCode, 401, `${method} ${url} with ${JSON.stringify(headers)}`);
      }
    }
    // The tool is untouched by all those refused attempts.
    const index = new ToolRegistry(toolsDir(settings), {}).getIndex(manifest.id);
    assert.equal(index?.status, "active");
    // Admin via Bearer and via ?token= both work.
    assert.equal((await app.inject({ method: "GET", url: "/api/tools", headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/tools?token=${ADMIN}` })).statusCode, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/tools lists indexes + current manifests + provenance; scope/status filters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  const b = await conversation(app, tokens);
  try {
    const conv = await author(app, a.token, "convtool");
    const pending = await author(app, b.token, "globaltool", { scope: "global" });
    const listed = await app.inject({ method: "GET", url: "/api/tools", headers: adminAuth });
    assert.equal(listed.statusCode, 200);
    const tools = listed.json().tools;
    assert.equal(tools.length, 2);
    for (const entry of tools) {
      assert.ok(entry.index && entry.manifest, "each entry carries index + manifest");
      assert.equal(entry.manifest.id, entry.index.id);
      assert.ok(entry.manifest.provenance.created_at);
      assert.ok(entry.manifest.provenance.sha256);
    }
    const convEntry = tools.find((entry: any) => entry.index.id === conv.id);
    assert.equal(convEntry.index.scope, "conversation");
    assert.equal(convEntry.index.owner_root_id, a.rootId);
    assert.equal(convEntry.manifest.provenance.root_id, a.rootId);
    assert.equal(convEntry.manifest.provenance.task_id, a.task.id);
    assert.equal(convEntry.manifest.provenance.origin, "web");
    const pendingEntry = tools.find((entry: any) => entry.index.id === pending.id);
    assert.equal(pendingEntry.index.status, "pending_approval");
    // Live state is overlaid onto the immutable manifest.
    assert.equal(pendingEntry.manifest.status, "pending_approval");

    const filtered = await app.inject({ method: "GET", url: "/api/tools?scope=global&status=pending_approval", headers: adminAuth });
    assert.deepEqual(filtered.json().tools.map((entry: any) => entry.index.id), [pending.id]);
    assert.equal((await app.inject({ method: "GET", url: "/api/tools?scope=bogus", headers: adminAuth })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/tools?status=bogus", headers: adminAuth })).statusCode, 400);

    // Single tool: current and explicit immutable versions.
    const one = await app.inject({ method: "GET", url: `/api/tools/${conv.id}`, headers: adminAuth });
    assert.equal(one.statusCode, 200);
    assert.equal(one.json().manifest.version, 1);
    assert.equal(one.json().index.current_version, 1);
    assert.equal((await app.inject({ method: "GET", url: `/api/tools/${conv.id}?version=1`, headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/tools/${conv.id}?version=9`, headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/api/tools/${conv.id}?version=abc`, headers: adminAuth })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/tools/tl_nope", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approve activates a promoted tool for NEW spawns, clears ownership and the reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    const manifest = await author(app, a.token, "promoted", { scope: "global" });
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "useful everywhere" });
    // Pending: invisible to other conversations' spawns.
    const before = await makeTask(app, "before approval");
    assert.ok(!workerRequest(before).tools.some((tool: any) => tool.manifest.id === manifest.id));

    const approved = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    assert.equal(approved.statusCode, 200);
    const index = approved.json().index;
    assert.equal(index.status, "active");
    assert.equal(index.scope, "global");
    assert.equal(index.owner_root_id, null);
    assert.equal(index.owner_task_id, null);
    assert.equal(index.promotion_reason, undefined);
    assert.equal(approved.json().manifest.status, "active");
    assert.equal(approved.json().manifest.scope, "global");
    // The RAW on-disk index is ONE consistent record: active + global +
    // unowned together (atomic registry.approve, no crash window where an
    // active global is still owned by its creator conversation).
    const raw = JSON.parse(readFileSync(join(toolsDir(settings), manifest.id, "index.json"), "utf8"));
    assert.equal(raw.status, "active");
    assert.equal(raw.scope, "global");
    assert.equal(raw.owner_root_id, null);
    assert.equal(raw.owner_task_id, null);
    assert.equal(raw.promotion_reason, undefined);

    // A NEW spawn in an unrelated conversation resolves the approved tool,
    // with a read-only cache copy under its own root.
    const after = await makeTask(app, "after approval");
    const resolved = workerRequest(after).tools.find((tool: any) => tool.manifest.id === manifest.id);
    assert.ok(resolved, "approved tool missing from the new spawn's request");
    assert.equal(resolved.manifest.scope, "global");
    assert.equal(resolved.cachePath, join(toolCacheDir(settings), after.id, manifest.id, "1"));
    assert.ok(existsSync(join(resolved.cachePath, "run.sh")));
    // A fresh registry (restart) agrees.
    const fresh = new ToolRegistry(toolsDir(settings), {});
    assert.ok(fresh.resolveFor({ rootId: "t_unrelated", taskId: "t_unrelated" }).some((tool) => tool.manifest.id === manifest.id));

    // Ownership is gone: the creator sees it (active global) but can no
    // longer mutate it through the authoring MCP.
    const update = await call(app, a.token, "tool_update", { id: manifest.id, description: "mine again" });
    assert.equal(update.isError, true);
    assert.match(update.content[0].text!, /only a human admin/);

    // Approving again (now active) is refused.
    const again = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    assert.equal(again.statusCode, 409);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approve re-checks name collisions: same name and -/_ normalization => 409", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  const b = await conversation(app, tokens);
  const c = await conversation(app, tokens);
  try {
    // Two conversations may hold same-name pending globals (no squatting)…
    const first = await author(app, a.token, "shared-name", { scope: "global" });
    const second = await author(app, b.token, "shared-name", { scope: "global" });
    // …and a -/_ variant that only collides after MCP namespace normalization.
    const variant = await author(app, c.token, "shared_name", { scope: "global" });

    const ok = await app.inject({ method: "POST", url: `/api/tools/${first.id}/approve`, headers: adminAuth });
    assert.equal(ok.statusCode, 200);
    const clash = await app.inject({ method: "POST", url: `/api/tools/${second.id}/approve`, headers: adminAuth });
    assert.equal(clash.statusCode, 409);
    assert.match(clash.json().error, /already exists/);
    const normalized = await app.inject({ method: "POST", url: `/api/tools/${variant.id}/approve`, headers: adminAuth });
    assert.equal(normalized.statusCode, 409);
    assert.match(normalized.json().error, /normalization/);
    // The refused tools stay pending and owned; nothing became global.
    const registry = new ToolRegistry(toolsDir(settings), {});
    for (const id of [second.id, variant.id]) {
      const index = registry.getIndex(id)!;
      assert.equal(index.status, "pending_approval");
      assert.equal(index.owner_root_id !== null, true);
    }

    // Builtin/reserved names are re-checked too. Seed a legacy record that
    // predates the authoring validation; a second app loads it from disk.
    const legacyDir = join(toolsDir(settings), "tl_legacy00000");
    mkdirSync(join(legacyDir, "1"), { recursive: true });
    writeFileSync(join(legacyDir, "index.json"), JSON.stringify({
      id: "tl_legacy00000", name: "browser", scope: "global", status: "pending_approval",
      owner_root_id: "t_legacy", owner_task_id: "t_legacy", current_version: 1, versions: [1],
    }));
    writeFileSync(join(legacyDir, "1", "manifest.json"), JSON.stringify({
      id: "tl_legacy00000", name: "browser", version: 1, kind: "mcp", description: "legacy",
      scope: "global", status: "pending_approval", mcp: { url: "http://127.0.0.1:9/mcp" },
      provenance: { task_id: "t_legacy", root_id: "t_legacy", origin: "task", created_at: "2025-01-01T00:00:00Z", sha256: "" },
    }));
    const loaded = new ToolRegistry(toolsDir(settings), {});
    const { app: app2 } = await createApp(settings);
    try {
      const builtinClash = await app2.inject({ method: "POST", url: "/api/tools/tl_legacy00000/approve", headers: adminAuth });
      assert.equal(builtinClash.statusCode, 409);
      assert.match(builtinClash.json().error, /reserved|builtin/);
    } finally {
      await app2.close();
    }
    assert.equal(loaded.getIndex("tl_legacy00000")?.status, "pending_approval");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bodyless admin actions accept Content-Type: application/json with an empty body (issue #38)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    // The UI's fetch helper always sets Content-Type: application/json, even
    // when it sends no body (delete/reject/disable/enable, approve without
    // expected_version). Fastify's stock parser 400s that combination.
    const jsonNoBody = { ...adminAuth, "content-type": "application/json" };
    const manifest = await author(app, owner.token, "ui-managed");

    const disabled = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/disable`, headers: jsonNoBody });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().index.status, "disabled");
    const enabled = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/enable`, headers: jsonNoBody });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().index.status, "active");

    // Promotion approval with an empty body (no expected_version) works too.
    await call(app, owner.token, "tool_request_promotion", { id: manifest.id, reason: "share it" });
    const approved = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: jsonNoBody });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().index.status, "active");
    assert.equal(approved.json().index.scope, "global");

    // Malformed JSON is still a 400, not a 500.
    const badJson = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/rollback`, headers: jsonNoBody, payload: "{not json" });
    assert.equal(badJson.statusCode, 400);

    const deleted = await app.inject({ method: "DELETE", url: `/api/tools/${manifest.id}`, headers: jsonNoBody });
    assert.equal(deleted.statusCode, 204);
    assert.equal(new ToolRegistry(toolsDir(settings), {}).getIndex(manifest.id), undefined);

    // Routes that REQUIRE a body still reject an empty one with a clear 400.
    const create = await app.inject({ method: "POST", url: "/api/tools", headers: jsonNoBody });
    assert.equal(create.statusCode, 400);
    assert.match(create.json().error, /JSON object/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reject disables a pending tool, keeps scope + owner; creator can re-promote", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // Promotion REQUEST on a conversation tool keeps conversation scope.
    const manifest = await author(app, a.token, "rejected");
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "share it" });
    const rejected = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/reject`, headers: adminAuth });
    assert.equal(rejected.statusCode, 200);
    const index = rejected.json().index;
    assert.equal(index.status, "disabled");
    assert.equal(index.scope, "conversation");
    assert.equal(index.owner_root_id, a.rootId);
    assert.equal(index.owner_task_id, a.task.id);
    assert.equal(index.promotion_reason, undefined);
    // Not resolved for anyone, including the creator.
    const registry = new ToolRegistry(toolsDir(settings), {});
    assert.ok(!registry.resolveFor({ rootId: a.rootId, taskId: a.task.id }).some((tool) => tool.manifest.id === manifest.id));
    // The creator still sees and manages it (owned, any status)…
    const listed = await call(app, a.token, "tool_list");
    assert.ok(listed.structuredContent.tools.some((tool: any) => tool.id === manifest.id && tool.status === "disabled"));
    // …and can request promotion again; approval then succeeds.
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "revised, please share" });
    const approved = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().index.scope, "global");
    assert.equal(approved.json().index.owner_root_id, null);
    // Rejecting a non-pending tool is refused.
    const again = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/reject`, headers: adminAuth });
    assert.equal(again.statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools/tl_nope/reject", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disable hides from new spawns; enable restores; enable never bypasses approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    const manifest = await author(app, a.token, "switchable");
    // New spawns WITHIN the conversation (lineage children pin the
    // conversation's active tools at spawn); other conversations never see it.
    const spawned = await makeTask(app, "with the tool", a.rootId);
    assert.ok(workerRequest(spawned).tools.some((tool: any) => tool.manifest.id === manifest.id));

    const disabled = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/disable`, headers: adminAuth });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().index.status, "disabled");
    // New spawns no longer resolve it (running workers keep their copy).
    const without = await makeTask(app, "without the tool", a.rootId);
    assert.ok(!workerRequest(without).tools.some((tool: any) => tool.manifest.id === manifest.id));
    const registry = new ToolRegistry(toolsDir(settings), {});
    assert.ok(!registry.resolveFor({ rootId: a.rootId, taskId: a.task.id }).some((tool) => tool.manifest.id === manifest.id));
    // Disabling twice is a 409.
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/disable`, headers: adminAuth })).statusCode, 409);
    // A conversation-scoped tool enables back to active, scope unchanged.
    const enabled = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/enable`, headers: adminAuth });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().index.status, "active");
    assert.equal(enabled.json().index.scope, "conversation");
    // …and new spawns in the conversation resolve it again.
    const restored = await makeTask(app, "restored", a.rootId);
    assert.ok(workerRequest(restored).tools.some((tool: any) => tool.manifest.id === manifest.id));

    // A PENDING tool cannot be enabled (it is not disabled)…
    const pending = await author(app, a.token, "pending-global", { scope: "global" });
    const pendingEnable = await app.inject({ method: "POST", url: `/api/tools/${pending.id}/enable`, headers: adminAuth });
    assert.equal(pendingEnable.statusCode, 409);
    // …and a REJECTED global (disabled but still owned, never approved)
    // cannot be enabled around the approval gate either.
    await app.inject({ method: "POST", url: `/api/tools/${pending.id}/reject`, headers: adminAuth });
    const rejectedEnable = await app.inject({ method: "POST", url: `/api/tools/${pending.id}/enable`, headers: adminAuth });
    assert.equal(rejectedEnable.statusCode, 409);
    assert.match(rejectedEnable.json().error, /never approved/);
    const stillDisabled = new ToolRegistry(toolsDir(settings), {}).getIndex(pending.id)!;
    assert.equal(stillDisabled.status, "disabled");
    assert.ok(stillDisabled.owner_root_id !== null); // ownership kept
    // The legit path still works: re-promote, approve, disable, enable.
    await call(app, a.token, "tool_request_promotion", { id: pending.id, reason: "again" });
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${pending.id}/approve`, headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${pending.id}/disable`, headers: adminAuth })).statusCode, 200);
    const approvedEnable = await app.inject({ method: "POST", url: `/api/tools/${pending.id}/enable`, headers: adminAuth });
    assert.equal(approvedEnable.statusCode, 200);
    assert.equal(approvedEnable.json().index.status, "active");
    assert.equal(approvedEnable.json().index.scope, "global");
    assert.equal((await app.inject({ method: "POST", url: "/api/tools/tl_nope/enable", headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools/tl_nope/disable", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollback resolves a prior immutable version for new spawns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    const v1 = await author(app, a.token, "rollbackable", { description: "version one" });
    const updated = await call(app, a.token, "tool_update", {
      id: v1.id,
      description: "version two",
      files: { "run.sh": "#!/bin/sh\necho v2\n" },
    });
    assert.equal(updated.structuredContent.manifest.version, 2);

    const rolled = await app.inject({ method: "POST", url: `/api/tools/${v1.id}/rollback`, headers: adminAuth, payload: { version: 1 } });
    assert.equal(rolled.statusCode, 200);
    assert.equal(rolled.json().index.current_version, 1);
    assert.deepEqual(rolled.json().index.versions, [1, 2]);
    assert.equal(rolled.json().manifest.description, "version one");
    // Version 2 stays immutable and readable.
    const v2 = await app.inject({ method: "GET", url: `/api/tools/${v1.id}?version=2`, headers: adminAuth });
    assert.equal(v2.json().manifest.description, "version two");
    // New spawns in the conversation resolve the rolled-back version (pinned
    // at spawn from current_version), from the child's own cache dir.
    const spawned = await makeTask(app, "after rollback", a.rootId);
    const resolved = workerRequest(spawned).tools.find((tool: any) => tool.manifest.id === v1.id);
    assert.equal(resolved.manifest.version, 1);
    assert.equal(resolved.manifest.description, "version one");
    assert.equal(resolved.cachePath, join(toolCacheDir(settings), spawned.id, v1.id, "1"));
    assert.match(readFileSync(join(resolved.cachePath, "run.sh"), "utf8"), /echo hi/);
    // Roll forward again works (any recorded version).
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${v1.id}/rollback`, headers: adminAuth, payload: { version: 2 } })).statusCode, 200);
    // Bad versions are refused; the current version is untouched.
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${v1.id}/rollback`, headers: adminAuth, payload: { version: 9 } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${v1.id}/rollback`, headers: adminAuth, payload: { version: "1" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${v1.id}/rollback`, headers: adminAuth, payload: {} })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools/tl_nope/rollback", headers: adminAuth, payload: { version: 1 } })).statusCode, 404);
    assert.equal(new ToolRegistry(toolsDir(settings), {}).getIndex(v1.id)?.current_version, 2);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete removes the tool, its versions and EVERY cache copy across roots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    const manifest = await author(app, a.token, "deletable");
    const other = await author(app, a.token, "survivor");
    // Cache copies under two roots (a child may hold a pinned copy)…
    for (const root of [a.rootId, "t_child"]) {
      const copy = join(toolCacheDir(settings), root, manifest.id, "1");
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, "run.sh"), "#!/bin/sh\necho hi\n");
    }
    // …while another tool's copy must survive.
    const survivorCopy = join(toolCacheDir(settings), a.rootId, other.id, "1");
    mkdirSync(survivorCopy, { recursive: true });
    writeFileSync(join(survivorCopy, "run.sh"), "#!/bin/sh\necho hi\n");

    const deleted = await app.inject({ method: "DELETE", url: `/api/tools/${manifest.id}`, headers: adminAuth });
    assert.equal(deleted.statusCode, 204);
    assert.ok(!existsSync(join(toolsDir(settings), manifest.id)));
    assert.ok(!existsSync(join(toolCacheDir(settings), a.rootId, manifest.id)));
    assert.ok(!existsSync(join(toolCacheDir(settings), "t_child", manifest.id)));
    assert.ok(existsSync(join(survivorCopy, "run.sh")));
    assert.equal((await app.inject({ method: "GET", url: `/api/tools/${manifest.id}`, headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/tools/${manifest.id}`, headers: adminAuth })).statusCode, 404);
    const fresh = new ToolRegistry(toolsDir(settings), {});
    assert.equal(fresh.get(manifest.id), undefined);
    assert.ok(fresh.get(other.id));
    // New spawns in the conversation no longer see the deleted tool.
    const spawned = await makeTask(app, "after delete", a.rootId);
    assert.ok(!workerRequest(spawned).tools.some((tool: any) => tool.manifest.id === manifest.id));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approve also promotes a pending CONVERSATION-scoped tool to global", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  const b = await conversation(app, tokens);
  try {
    const manifest = await author(app, a.token, "conv-promoted");
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "everyone needs this" });
    const index = new ToolRegistry(toolsDir(settings), {}).getIndex(manifest.id)!;
    assert.equal(index.scope, "conversation");
    assert.equal(index.status, "pending_approval");
    const approved = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().index.scope, "global");
    assert.equal(approved.json().index.status, "active");
    assert.equal(approved.json().index.owner_root_id, null);
    // Visible to a completely unrelated conversation now.
    const fresh = new ToolRegistry(toolsDir(settings), {});
    assert.ok(fresh.resolveFor({ rootId: b.rootId, taskId: b.task.id }).some((tool) => tool.manifest.id === manifest.id));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("REGRESSION: approved agent-global tools are REGISTERED by the worker extension, not just composed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // (a) agent-authored globals: command + mcp, born pending_approval in
    // their IMMUTABLE manifests. Approval flips only the index.
    const cmd = await author(app, a.token, "regcmd", { scope: "global" });
    const mcpCreated = await call(app, a.token, "tool_create", {
      name: "regmcp", kind: "mcp", description: "a remote server", url: "http://127.0.0.1:9/mcp", scope: "global",
    });
    assert.ok(!mcpCreated.isError, JSON.stringify(mcpCreated));
    const mcp = mcpCreated.structuredContent.manifest;
    assert.equal(cmd.status, "pending_approval");
    assert.equal(mcp.status, "pending_approval");

    // Before approval: an unrelated spawn neither resolves nor registers them.
    const before = await makeTask(app, "before approval");
    const beforeProbe = registrationProbe();
    createRegistryExtension({ tools: workerRequest(before).tools, cwd: before.workspace })(beforeProbe.pi);
    assert.ok(!beforeProbe.toolNames.includes("regcmd"));
    assert.ok(!beforeProbe.serverNames.includes("regmcp"));

    for (const id of [cmd.id, mcp.id]) {
      const approved = await app.inject({ method: "POST", url: `/api/tools/${id}/approve`, headers: adminAuth });
      assert.equal(approved.statusCode, 200);
    }

    // After approval: the composed set carries the LIVE status/scope…
    const after = await makeTask(app, "after approval");
    const tools = workerRequest(after).tools;
    const resolvedCmd = tools.find((tool: any) => tool.manifest.id === cmd.id);
    const resolvedMcp = tools.find((tool: any) => tool.manifest.id === mcp.id);
    assert.ok(resolvedCmd && resolvedMcp, "approved globals missing from the spawn request");
    assert.equal(resolvedCmd.manifest.status, "active");
    assert.equal(resolvedCmd.manifest.scope, "global");
    assert.equal(resolvedMcp.manifest.status, "active");
    assert.equal(resolvedMcp.manifest.scope, "global");
    // …and the worker extension ACTUALLY REGISTERS them (the old bug: the
    // immutable manifest still said pending_approval, so registerManifest
    // silently skipped every approved tool).
    const probe = registrationProbe();
    createRegistryExtension({ tools, cwd: after.workspace })(probe.pi);
    assert.ok(probe.toolNames.includes("regcmd"), `registerTool not called for the approved command global: ${probe.toolNames}`);
    assert.ok(probe.serverNames.includes("regmcp"), `registerMcpServer not called for the approved mcp global: ${probe.serverNames}`);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("REGRESSION: reject -> update -> re-promote -> approve registers the revised version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // (b) A conversation tool whose v2 is written while DISABLED carries
    // status:"disabled" + stale scope:"conversation" in its immutable
    // manifest; after re-promotion + approval only the index is active+global.
    const manifest = await author(app, a.token, "regrevise");
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "share" });
    assert.equal((await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/reject`, headers: adminAuth })).statusCode, 200);
    const updated = await call(app, a.token, "tool_update", {
      id: manifest.id, description: "revised", files: { "run.sh": "#!/bin/sh\necho v2\n" },
    });
    assert.ok(!updated.isError, JSON.stringify(updated));
    assert.equal(updated.structuredContent.manifest.version, 2);
    assert.equal(updated.structuredContent.manifest.status, "disabled");
    assert.equal(updated.structuredContent.manifest.scope, "conversation");
    // While disabled, not even the creator's lineage children resolve it.
    const disabledSpawn = await makeTask(app, "while disabled", a.rootId);
    assert.ok(!workerRequest(disabledSpawn).tools.some((tool: any) => tool.manifest.id === manifest.id));

    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "revised, share again" });
    const approved = await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    assert.equal(approved.statusCode, 200);

    // An UNRELATED conversation's spawn resolves v2 with live active+global…
    const after = await makeTask(app, "after re-approval");
    const tools = workerRequest(after).tools;
    const resolved = tools.find((tool: any) => tool.manifest.id === manifest.id);
    assert.ok(resolved, "re-approved tool missing from the unrelated spawn");
    assert.equal(resolved.manifest.version, 2);
    assert.equal(resolved.manifest.status, "active");
    assert.equal(resolved.manifest.scope, "global");
    assert.equal(resolved.manifest.description, "revised");
    // …and the worker extension registers it (guard sees the overlaid status).
    const probe = registrationProbe();
    createRegistryExtension({ tools, cwd: after.workspace })(probe.pi);
    assert.ok(probe.toolNames.includes("regrevise"), `registerTool not called for the re-approved tool: ${probe.toolNames}`);
    // The immutable v2 manifest on disk STILL carries the authoring-time state.
    const onDisk = JSON.parse(readFileSync(join(toolsDir(settings), manifest.id, "2", "manifest.json"), "utf8"));
    assert.equal(onDisk.status, "disabled");
    assert.equal(onDisk.scope, "conversation");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approve honors expected_version: a review-time update => 409, matching version => 200", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    const manifest = await author(app, a.token, "pinnedreview", { scope: "global" });
    await call(app, a.token, "tool_request_promotion", { id: manifest.id, reason: "review me" });
    // The creator sneaks an update in between human review and approval.
    const updated = await call(app, a.token, "tool_update", { id: manifest.id, description: "sneaky change" });
    assert.equal(updated.structuredContent.manifest.version, 2);
    const stale = await app.inject({
      method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth, payload: { expected_version: 1 },
    });
    assert.equal(stale.statusCode, 409);
    assert.match(stale.json().error, /version 2.*reviewed version 1|re-review/);
    // Nothing was activated.
    assert.equal(new ToolRegistry(toolsDir(settings), {}).getIndex(manifest.id)?.status, "pending_approval");
    // Malformed expected_version is a 400.
    for (const bad of ["1", 0, -1, 1.5]) {
      const response = await app.inject({
        method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth, payload: { expected_version: bad },
      });
      assert.equal(response.statusCode, 400, JSON.stringify(bad));
    }
    // The matching (re-reviewed) version approves.
    const ok = await app.inject({
      method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth, payload: { expected_version: 2 },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().index.status, "active");
    // Without expected_version the path still works (Telegram / legacy callers).
    const other = await author(app, a.token, "unpinned", { scope: "global" });
    const plain = await app.inject({ method: "POST", url: `/api/tools/${other.id}/approve`, headers: adminAuth });
    assert.equal(plain.statusCode, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/tools/:id?version=N returns the immutable historical manifest verbatim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // Born pending_approval: the v1 manifest keeps that status forever.
    const manifest = await author(app, a.token, "histview", { scope: "global" });
    await app.inject({ method: "POST", url: `/api/tools/${manifest.id}/approve`, headers: adminAuth });
    const historical = await app.inject({ method: "GET", url: `/api/tools/${manifest.id}?version=1`, headers: adminAuth });
    assert.equal(historical.statusCode, 200);
    // Verbatim immutable record — NO live overlay…
    assert.equal(historical.json().manifest.status, "pending_approval");
    assert.equal(historical.json().manifest.scope, "global");
    // …while the response's index carries the live state.
    assert.equal(historical.json().index.status, "active");
    assert.equal(historical.json().index.scope, "global");
    // The current-version GET overlays the live state.
    const current = await app.inject({ method: "GET", url: `/api/tools/${manifest.id}`, headers: adminAuth });
    assert.equal(current.json().manifest.status, "active");
    const currentExplicit = await app.inject({ method: "GET", url: `/api/tools/${manifest.id}?version=1`, headers: adminAuth });
    assert.equal(currentExplicit.json().manifest.status, "pending_approval"); // explicit version: verbatim, even when current
    // After an update, ?version=1 stays verbatim and the new current overlays.
    const registry = new ToolRegistry(toolsDir(settings), {});
    registry.update(manifest.id, {
      name: "histview", kind: "command", description: "v2",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" } },
    });
    const { app: app2 } = await createApp(settings);
    try {
      const v1 = await app2.inject({ method: "GET", url: `/api/tools/${manifest.id}?version=1`, headers: adminAuth });
      assert.equal(v1.json().manifest.status, "pending_approval");
      assert.equal(v1.json().manifest.version, 1);
      const v2 = await app2.inject({ method: "GET", url: `/api/tools/${manifest.id}?version=2`, headers: adminAuth });
      assert.equal(v2.json().manifest.status, "active"); // written while active: verbatim is already active
    } finally {
      await app2.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin creates command + extension tools via POST /api/tools (human origin, active global)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // Human-authored command global: active immediately, unowned.
    const cmd = await app.inject({
      method: "POST", url: "/api/tools", headers: adminAuth,
      payload: {
        name: "admincmd", kind: "command", description: "human command tool",
        input_schema: { type: "object", properties: {} },
        argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" },
      },
    });
    assert.equal(cmd.statusCode, 201, cmd.body);
    assert.equal(cmd.json().index.status, "active");
    assert.equal(cmd.json().index.scope, "global");
    assert.equal(cmd.json().index.owner_root_id, null);
    assert.equal(cmd.json().index.owner_task_id, null);
    assert.equal(cmd.json().manifest.provenance.origin, "human");
    assert.equal(cmd.json().manifest.status, "active");
    assert.ok(existsSync(join(cmd.json().cachePath, "run.sh")), "command sources staged");

    // Human-authored EXTENSION global: the only authoring path for extensions.
    const ext = await app.inject({
      method: "POST", url: "/api/tools", headers: adminAuth,
      payload: {
        name: "adminext", kind: "extension", description: "human extension tool",
        entry: "ext.ts", files: { "ext.ts": "export default (pi) => {};\n", "lib/helper.ts": "export const x = 1;\n" },
      },
    });
    assert.equal(ext.statusCode, 201, ext.body);
    const extIndex = ext.json().index;
    assert.equal(extIndex.status, "active");
    assert.equal(extIndex.scope, "global");
    assert.equal(ext.json().manifest.provenance.origin, "human");
    assert.equal(ext.json().manifest.extension.entry, "ext.ts");
    // Extension files staged + entry exists in the cache copy.
    assert.equal(ext.json().cachePath, join(toolCacheDir(settings), "admin", extIndex.id, "1"));
    assert.ok(existsSync(join(ext.json().cachePath, "ext.ts")));
    assert.ok(existsSync(join(ext.json().cachePath, "lib", "helper.ts")));

    // New spawns resolve both; the extension meets every worker-load condition
    // (kind extension, live status active, origin human, entry present in cache).
    const spawned = await makeTask(app, "with human tools");
    const tools = workerRequest(spawned).tools;
    const resolvedCmd = tools.find((tool: any) => tool.manifest.id === cmd.json().index.id);
    const resolvedExt = tools.find((tool: any) => tool.manifest.id === extIndex.id);
    assert.ok(resolvedCmd && resolvedExt);
    assert.equal(resolvedExt.manifest.status, "active");
    assert.equal(resolvedExt.manifest.provenance.origin, "human");
    assert.equal(resolvedExt.cachePath, join(toolCacheDir(settings), spawned.id, extIndex.id, "1"));
    assert.ok(existsSync(join(resolvedExt.cachePath, resolvedExt.manifest.extension.entry)));
    // The command tool registers through the worker extension.
    const probe = registrationProbe();
    createRegistryExtension({ tools, cwd: spawned.workspace })(probe.pi);
    assert.ok(probe.toolNames.includes("admincmd"));

    // Validation and gate-keeping.
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "admincmd", kind: "command", description: "dup", input_schema: { type: "object", properties: {} }, argv: ["echo"], files: {} } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "browser", kind: "mcp", description: "reserved", url: "http://x/mcp" } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "badscope", kind: "mcp", description: "d", url: "http://x/mcp", scope: "conversation" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "noextfiles", kind: "extension", description: "d", entry: "e.ts" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "badargv", kind: "command", description: "d", input_schema: { type: "object", properties: {} }, argv: ["/bin/sh"], files: {} } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: { name: "smuggled", kind: "mcp", description: "d", url: "http://x/mcp", provenance: { origin: "task" } } })).statusCode, 400);
    // Task tokens (even the creator's) get 401 — covered exhaustively above,
    // spot-checked here with a valid payload.
    assert.equal((await app.inject({ method: "POST", url: "/api/tools", headers: bearer(a.token), payload: { name: "tasktry", kind: "command", description: "d", input_schema: { type: "object", properties: {} }, argv: ["echo"], files: {} } })).statusCode, 401);
    // The agent MCP still refuses extensions for everyone.
    const viaMcp = await call(app, a.token, "tool_create", { name: "extmcp", kind: "extension", description: "d" });
    assert.equal(viaMcp.isError, true);
    assert.match(viaMcp.content[0].text!, /POST \/api\/tools/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Part 3: collection lifecycle & single approval -------------------------

const COLLECTION_OWNER = { rootId: "t_col_owner", taskId: "t_col_task" };

function directToolInput(name: string) {
  return {
    name,
    kind: "command" as const,
    description: `test tool ${name}`,
    input_schema: { type: "object", properties: {} },
    command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" } },
  };
}

/**
 * Seed a collection and its member tools DIRECTLY on disk (the MCP
 * collection_create operation is built concurrently). Global members are born
 * pending_approval with creator ownership, matching an agent-requested
 * promotion; conversation-scoped collections are active immediately.
 */
function seedCollection(settings: Settings, name: string, members: string[], scope: ToolScope = "global") {
  const registry = new ToolRegistry(toolsDir(settings), {});
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const toolIds = members.map(
    (member) => registry.create(directToolInput(member), { scope, rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" }).id,
  );
  const collection = collections.create(
    { name, description: `collection ${name}` },
    { scope, rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" },
    { toolIds },
  );
  for (const toolId of toolIds) registry.setCollection(toolId, collection.id);
  return { collection, toolIds, registry, collections };
}

test("POST /api/collections/:id/approve promotes the collection and ALL members atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { collection, toolIds } = seedCollection(settings, "webcal", ["list-events", "create_event"]);
  const { app } = await createApp(settings);
  try {
    const approved = await app.inject({
      method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 1 },
    });
    assert.equal(approved.statusCode, 200, approved.body);
    const body = approved.json();
    assert.equal(body.collection.status, "active");
    assert.equal(body.collection.scope, "global");
    assert.equal(body.collection.owner_root_id, null);
    assert.equal(body.collection.owner_task_id, null);
    assert.equal(body.members.length, 2);
    for (const member of body.members) {
      assert.equal(member.status, "active");
      assert.equal(member.scope, "global");
      assert.equal(member.owner_root_id, null);
      assert.equal(member.owner_task_id, null);
    }
    // Raw on-disk records agree: each is ONE consistent active+global+unowned write.
    for (const toolId of toolIds) {
      const raw = JSON.parse(readFileSync(join(toolsDir(settings), toolId, "index.json"), "utf8"));
      assert.equal(raw.status, "active");
      assert.equal(raw.scope, "global");
      assert.equal(raw.owner_root_id, null);
      assert.equal(raw.owner_task_id, null);
    }
    const rawCollection = JSON.parse(readFileSync(join(settings.stateDir, "collections", `${collection.id}.json`), "utf8"));
    assert.equal(rawCollection.status, "active");
    assert.equal(rawCollection.scope, "global");
    assert.equal(rawCollection.owner_root_id, null);
    assert.equal(rawCollection.owner_task_id, null);
    // Re-approving (now active), a missing pin and an unknown id are refused.
    assert.equal((await app.inject({ method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 1 } })).statusCode, 409);
    // REST callers must pin the reviewed revision: an omitted expected_revision
    // is a 400 BEFORE the not-pending 409 / unknown-id 404 lookups.
    const unpinned = await app.inject({ method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth });
    assert.equal(unpinned.statusCode, 400);
    assert.match(unpinned.json().error, /expected_revision/);
    assert.equal((await app.inject({ method: "POST", url: "/api/collections/col_nope/approve", headers: adminAuth, payload: { expected_revision: 1 } })).statusCode, 404);
    // Malformed expected_revision is a 400.
    for (const bad of ["1", 0, -1, 1.5]) {
      const response = await app.inject({
        method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: bad },
      });
      assert.equal(response.statusCode, 400, JSON.stringify(bad));
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collection approve pins expected_revision and pre-flights collisions with zero mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const seeded = seedCollection(settings, "webcal", ["list-events", "create_event"]);
  // An unrelated owner cannot see the pending member, so this active global can
  // be created now; the collection review must refuse to activate a duplicate.
  seeded.registry.create(directToolInput("list-events"), { scope: "global", rootId: null, taskId: null, origin: "human" });
  const { app } = await createApp(settings);
  try {
    const wrongRevision = await app.inject({
      method: "POST", url: `/api/collections/${seeded.collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 99 },
    });
    assert.equal(wrongRevision.statusCode, 409);
    assert.match(wrongRevision.json().error, /revision 1.*reviewed revision 99|re-review/);
    const clash = await app.inject({
      method: "POST", url: `/api/collections/${seeded.collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 1 },
    });
    assert.equal(clash.statusCode, 409);
    assert.match(clash.json().error, /already exists/);
    // Rollback-free pre-flight: neither the collection nor any member moved.
    assert.equal(new CollectionRegistry(join(settings.stateDir, "collections")).get(seeded.collection.id)?.status, "pending_approval");
    const freshTools = new ToolRegistry(toolsDir(settings), {});
    for (const toolId of seeded.toolIds) {
      const index = freshTools.getIndex(toolId)!;
      assert.equal(index.status, "pending_approval");
      assert.equal(index.scope, "global");
      assert.ok(index.owner_root_id !== null);
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collection approve rejects intra-collection -/_ name collisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  // Two different conversations, so authoring's own namespace check cannot see
  // the clash first; the collection pre-flight is the last line of defence.
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = registry.create(directToolInput("my-tool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "web" });
  const second = registry.create(directToolInput("my_tool"), { scope: "global", rootId: "t_b", taskId: "t_b", origin: "web" });
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = collections.create(
    { name: "mixed", description: "d" },
    { scope: "global", rootId: "t_a", taskId: "t_a", origin: "web" },
    { toolIds: [first.id, second.id] },
  );
  registry.setCollection(first.id, collection.id);
  registry.setCollection(second.id, collection.id);
  const { app } = await createApp(settings);
  try {
    const clash = await app.inject({
      method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 1 },
    });
    assert.equal(clash.statusCode, 409);
    assert.match(clash.json().error, /normalization/);
    const freshTools = new ToolRegistry(toolsDir(settings), {});
    assert.equal(freshTools.getIndex(first.id)?.status, "pending_approval");
    assert.equal(freshTools.getIndex(second.id)?.status, "pending_approval");
    assert.equal(new CollectionRegistry(join(settings.stateDir, "collections")).get(collection.id)?.status, "pending_approval");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collection reject disables pending members but keeps creator ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { collection } = seedCollection(settings, "webcal", ["list-events", "create_event"]);
  const { app } = await createApp(settings);
  try {
    const rejected = await app.inject({ method: "POST", url: `/api/collections/${collection.id}/reject`, headers: adminAuth });
    assert.equal(rejected.statusCode, 200, rejected.body);
    const body = rejected.json();
    assert.equal(body.collection.status, "disabled");
    assert.equal(body.collection.scope, "global");
    assert.equal(body.collection.owner_root_id, COLLECTION_OWNER.rootId);
    assert.equal(body.collection.owner_task_id, COLLECTION_OWNER.taskId);
    assert.equal(body.tools.length, 2);
    for (const index of body.tools) {
      assert.equal(index.status, "disabled");
      assert.equal(index.scope, "global");
      assert.equal(index.owner_root_id, COLLECTION_OWNER.rootId);
      assert.equal(index.owner_task_id, COLLECTION_OWNER.taskId);
    }
    // Rejecting an already-rejected collection is a 409; unknown id -> 404.
    assert.equal((await app.inject({ method: "POST", url: `/api/collections/${collection.id}/reject`, headers: adminAuth })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/collections/col_nope/reject", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collection disable/enable toggles every member; enable never bypasses approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  // A conversation-scoped collection can be enabled back freely.
  const local = seedCollection(settings, "local", ["alpha", "beta"], "conversation");
  // A never-approved global collection stays disabled.
  const global = seedCollection(settings, "published", ["gamma"]);
  const { app } = await createApp(settings);
  try {
    const disabled = await app.inject({ method: "POST", url: `/api/collections/${local.collection.id}/disable`, headers: adminAuth });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal(disabled.json().collection.status, "disabled");
    for (const index of disabled.json().tools) assert.equal(index.status, "disabled");
    assert.equal((await app.inject({ method: "POST", url: `/api/collections/${local.collection.id}/disable`, headers: adminAuth })).statusCode, 409);
    const enabled = await app.inject({ method: "POST", url: `/api/collections/${local.collection.id}/enable`, headers: adminAuth });
    assert.equal(enabled.statusCode, 200, enabled.body);
    assert.equal(enabled.json().collection.status, "active");
    for (const index of enabled.json().tools) assert.equal(index.status, "active");

    // A global collection that still owns its creator was never approved.
    assert.equal((await app.inject({ method: "POST", url: `/api/collections/${global.collection.id}/disable`, headers: adminAuth })).statusCode, 200);
    const bypass = await app.inject({ method: "POST", url: `/api/collections/${global.collection.id}/enable`, headers: adminAuth });
    assert.equal(bypass.statusCode, 409);
    assert.match(bypass.json().error, /never approved/);
    assert.equal(new CollectionRegistry(join(settings.stateDir, "collections")).get(global.collection.id)?.status, "disabled");
    // Enabling an active collection is a 409; unknown ids -> 404.
    assert.equal((await app.inject({ method: "POST", url: `/api/collections/${local.collection.id}/enable`, headers: adminAuth })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/collections/col_nope/enable", headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/api/collections/col_nope/disable", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/collections lists/filters; GET /api/collections/:id carries members and binding status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const seeded = seedCollection(settings, "webcal", ["list-events", "create_event"]);
  const { app } = await createApp(settings);
  try {
    const list = await app.inject({ method: "GET", url: "/api/collections", headers: adminAuth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().collections.length, 1);
    assert.equal(list.json().collections[0].id, seeded.collection.id);
    const filtered = await app.inject({ method: "GET", url: "/api/collections?scope=global&status=pending_approval", headers: adminAuth });
    assert.deepEqual(filtered.json().collections.map((c: any) => c.id), [seeded.collection.id]);
    assert.equal((await app.inject({ method: "GET", url: "/api/collections?scope=bogus", headers: adminAuth })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/collections?status=bogus", headers: adminAuth })).statusCode, 400);

    const one = await app.inject({ method: "GET", url: `/api/collections/${seeded.collection.id}`, headers: adminAuth });
    assert.equal(one.statusCode, 200);
    const body = one.json();
    assert.equal(body.collection.id, seeded.collection.id);
    assert.equal(body.tools.length, 2);
    for (const entry of body.tools) {
      assert.ok(entry.index && entry.manifest);
      assert.equal(entry.manifest.id, entry.index.id);
    }
    assert.equal(body.binding, null);
    assert.equal(body.stale, false);
    assert.deepEqual(body.stale_members, []);
    assert.equal(body.current_revision, 1);
    assert.equal((await app.inject({ method: "GET", url: "/api/collections/col_nope", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DELETE /api/collections/:id removes members, sweeps cache copies and GCs both binding kinds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { collection, toolIds } = seedCollection(settings, "webcal", ["list-events", "create_event"]);
  const { app } = await createApp(settings);
  try {
    // Cache copies under two roots per member (children may hold pinned copies).
    for (const toolId of toolIds) {
      for (const root of ["t_child", COLLECTION_OWNER.rootId]) {
        const copy = join(toolCacheDir(settings), root, toolId, "1");
        mkdirSync(copy, { recursive: true });
        writeFileSync(join(copy, "run.sh"), "#!/bin/sh\necho hi\n");
      }
    }
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    for (const toolId of toolIds) {
      const bind = await app.inject({
        method: "PUT", url: `/api/tools/${toolId}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } },
      });
      assert.equal(bind.statusCode, 200, bind.body);
    }
    const collectionBind = await app.inject({
      method: "PUT", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" } },
    });
    assert.equal(collectionBind.statusCode, 200, collectionBind.body);

    const deleted = await app.inject({ method: "DELETE", url: `/api/collections/${collection.id}`, headers: adminAuth });
    assert.equal(deleted.statusCode, 204, deleted.body);
    for (const toolId of toolIds) {
      assert.ok(!existsSync(join(toolsDir(settings), toolId)), "tool records removed");
      assert.ok(!existsSync(join(toolCacheDir(settings), COLLECTION_OWNER.rootId, toolId)), "cache copies swept");
      assert.ok(!existsSync(join(toolCacheDir(settings), "t_child", toolId)), "child cache copies swept");
    }
    assert.ok(!existsSync(join(settings.stateDir, "collections", `${collection.id}.json`)), "collection removed");
    const stored = JSON.parse(readFileSync(join(settings.stateDir, "credential-bindings.json"), "utf8"));
    for (const toolId of toolIds) assert.equal(stored.bindings[toolId], undefined, "per-tool binding GC'd");
    assert.equal(stored.collectionBindings[collection.id], undefined, "collection binding GC'd");
    // The key is no longer referenced: deletable without ?force=1.
    const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    const record = list.json().credentials.find((c: any) => c.key === "github_token");
    assert.deepEqual(record.bound_to, []);
    assert.deepEqual(record.bound_to_collections, []);
    assert.equal((await app.inject({ method: "DELETE", url: "/api/credentials/github_token", headers: adminAuth })).statusCode, 204);
    // Both GCs are audited with the collection-delete note.
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    const entries = audit.json().entries.filter((entry: any) => entry.kind === "binding_delete" && entry.note === "collection delete garbage collection");
    assert.equal(entries.length, toolIds.length + 1);
    assert.ok(entries.some((entry: any) => entry.tool_id));
    assert.ok(entries.some((entry: any) => entry.collection_id === collection.id && entry.collection_revision === 1));
    assert.equal((await app.inject({ method: "DELETE", url: "/api/collections/col_nope", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every /api/collections route is admin-only: task tokens get 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const { collection } = seedCollection(settings, "webcal", ["list-events"]);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/collections"],
      ["GET", `/api/collections/${collection.id}`],
      ["POST", `/api/collections/${collection.id}/approve`, { expected_revision: 1 }],
      ["POST", `/api/collections/${collection.id}/reject`],
      ["POST", `/api/collections/${collection.id}/disable`],
      ["POST", `/api/collections/${collection.id}/enable`],
      ["DELETE", `/api/collections/${collection.id}`],
      ["GET", `/api/collections/${collection.id}/credentials`],
      ["PUT", `/api/collections/${collection.id}/credentials`, { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" } }],
      ["DELETE", `/api/collections/${collection.id}/credentials`],
    ];
    for (const headers of [{}, bearer("bogus"), bearer(owner.token)]) {
      for (const [method, url, payload] of routes) {
        const response = await app.inject({ method: method as "GET", url, headers, payload: payload as never });
        assert.equal(response.statusCode, 401, `${method} ${url} with ${JSON.stringify(headers)}`);
      }
    }
    // Admin works via Bearer and via ?token=.
    assert.equal((await app.inject({ method: "GET", url: "/api/collections", headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/collections?token=${ADMIN}` })).statusCode, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- End-to-end: one approval + one binding across the whole stack ----------

test("e2e: single collection binding covers every member; a member update fails closed for ONLY that tool until re-bind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-col-e2e-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const a = await conversation(app, tokens);
  try {
    // 1. The agent authors the whole tool set in ONE collection_create call.
    const created = await call(app, a.token, "collection_create", {
      name: "webcal",
      description: "WebCal calendar tools",
      required_credentials: ["WEBCAL_PASSWORD"],
      tools: [
        {
          name: "list_events",
          kind: "command",
          description: "list events",
          input_schema: { type: "object", properties: {} },
          command: { argv: ["echo", "list"], files: { "run.sh": "#!/bin/sh\necho list\n" } },
        },
        {
          name: "create_event",
          kind: "command",
          description: "create an event",
          input_schema: { type: "object", properties: {} },
          command: { argv: ["echo", "create"], files: { "run.sh": "#!/bin/sh\necho create\n" } },
        },
      ],
    });
    assert.ok(!created.isError, JSON.stringify(created));
    const collection = created.structuredContent.collection;
    const [lister, creator] = created.structuredContent.tools;
    assert.equal(collection.revision, 1);
    // Members inherit the shared credential request.
    assert.deepEqual(lister.required_credentials, ["WEBCAL_PASSWORD"]);
    assert.deepEqual(creator.required_credentials, ["WEBCAL_PASSWORD"]);

    // 2. The human stores the secret ONCE and binds it ONCE to the collection.
    assert.equal(
      (await app.inject({ method: "PUT", url: "/api/credentials/webcal_password", headers: adminAuth, payload: { value: "supersecretvalue", kind: "secret" } })).statusCode,
      200,
    );
    const bound = await app.inject({
      method: "PUT", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth,
      payload: { expected_revision: 1, env: { WEBCAL_PASSWORD: "webcal_password" } },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    assert.deepEqual(Object.keys(bound.json().binding.members).sort(), [lister.id, creator.id].sort());

    // 3. A spawn in the conversation: BOTH members receive the shared env.
    const spawn1 = await makeTask(app, "use webcal", a.rootId);
    const creds1 = workerRequest(spawn1).toolCredentials ?? {};
    for (const id of [lister.id, creator.id]) {
      assert.equal(creds1[id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue", `missing credentials for ${id}`);
      assert.equal(creds1[id]?.version, 1);
    }

    // 4. The agent updates ONE member: revision bumps, only that tool fails closed.
    const updated = await call(app, a.token, "tool_update", {
      id: creator.id,
      description: "create an event (v2)",
      argv: ["echo", "create2"],
      files: { "run.sh": "#!/bin/sh\necho create2\n" },
    });
    assert.ok(!updated.isError, JSON.stringify(updated));
    assert.equal(updated.structuredContent.manifest.version, 2);
    const status = (await app.inject({ method: "GET", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth })).json();
    assert.equal(status.current_revision, 2);
    assert.equal(status.stale, true);
    assert.deepEqual(status.stale_members.map((m: any) => m.tool_id), [creator.id]);

    const spawn2 = await makeTask(app, "use webcal again", a.rootId);
    const creds2 = workerRequest(spawn2).toolCredentials ?? {};
    assert.equal(creds2[lister.id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue"); // untouched member keeps working
    assert.equal(creds2[creator.id], undefined); // updated member gets NOTHING
    assert.ok(
      spawn2.warnings.some((w: string) => w.includes("credential_binding_stale") && w.includes("create_event")),
      JSON.stringify(spawn2.warnings),
    );

    // 5. Re-binding is a fresh human action pinned to the NEW revision.
    assert.equal(
      (await app.inject({
        method: "PUT", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth,
        payload: { expected_revision: 1, env: { WEBCAL_PASSWORD: "webcal_password" } },
      })).statusCode,
      409,
    );
    const rebound = await app.inject({
      method: "PUT", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth,
      payload: { expected_revision: 2, env: { WEBCAL_PASSWORD: "webcal_password" } },
    });
    assert.equal(rebound.statusCode, 200, rebound.body);
    assert.equal(rebound.json().binding.members[creator.id].version, 2);
    const spawn3 = await makeTask(app, "use webcal after re-bind", a.rootId);
    const creds3 = workerRequest(spawn3).toolCredentials ?? {};
    assert.equal(creds3[lister.id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue");
    assert.equal(creds3[creator.id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue");
    assert.equal(creds3[creator.id]?.version, 2);

    // 6. ONE promotion request + ONE approval globalizes the whole set; the
    //    stale revision is refused, the reviewed one promotes every member.
    const requested = await call(app, a.token, "collection_request_promotion", { id: collection.id, reason: "ready for everyone" });
    assert.ok(!requested.isError, JSON.stringify(requested));
    assert.equal(
      (await app.inject({ method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 1 } })).statusCode,
      409,
    );
    const approved = await app.inject({
      method: "POST", url: `/api/collections/${collection.id}/approve`, headers: adminAuth, payload: { expected_revision: 2 },
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().collection.scope, "global");
    assert.equal(approved.json().members.length, 2);

    // 7. An UNRELATED conversation's spawn resolves both globals, still bound.
    const foreign = await makeTask(app, "foreign conversation uses webcal");
    const credsForeign = workerRequest(foreign).toolCredentials ?? {};
    assert.equal(credsForeign[lister.id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue");
    assert.equal(credsForeign[creator.id]?.env?.WEBCAL_PASSWORD?.value, "supersecretvalue");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PUT /api/collections/:id repairs required_credentials; the revision bump marks the binding stale (issue #42)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-api-"));
  const settings = settingsFor(dir);
  const seeded = seedCollection(settings, "webcal", ["list-events"], "conversation");
  const { app } = await createApp(settings);
  try {
    const id = seeded.collection.id;
    const url = `/api/collections/${id}`;
    // Admin-only: a missing token gets 401.
    assert.equal(
      (await app.inject({ method: "PUT", url, payload: { expected_revision: 1, required_credentials: ["WEBCAL_URL"] } })).statusCode,
      401,
    );
    // Bind at revision 1 first (the grant the repair must NOT rewrite).
    await app.inject({ method: "PUT", url: "/api/credentials/webcal_url", headers: adminAuth, payload: { value: "https://cal.example/dav", kind: "config" } });
    const bound = await app.inject({
      method: "PUT", url: `${url}/credentials`, headers: adminAuth,
      payload: { expected_revision: 1, env: { WEBCAL_URL: "webcal_url" } },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    // Guards: missing/moved revision, empty patch, unknown id, invalid names.
    assert.equal((await app.inject({ method: "PUT", url, headers: adminAuth, payload: { required_credentials: ["WEBCAL_URL"] } })).statusCode, 400);
    assert.equal((await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 99, required_credentials: ["WEBCAL_URL"] } })).statusCode, 409);
    assert.equal((await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1 } })).statusCode, 400);
    assert.equal(
      (await app.inject({ method: "PUT", url: "/api/collections/col_nope", headers: adminAuth, payload: { expected_revision: 1, description: "x" } })).statusCode,
      404,
    );
    const bad = await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, required_credentials: ["PATH"] } });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /PATH/);
    assert.equal(seeded.collections.get(id)!.revision, 1, "a refused edit never bumps");

    // The repair: add the missing name, bump 1 -> 2, binding goes stale untouched.
    const updated = await app.inject({
      method: "PUT", url, headers: adminAuth,
      payload: { expected_revision: 1, required_credentials: ["WEBCAL_URL", "WEBCAL_PASSWORD"] },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    const body = updated.json();
    assert.equal(body.collection.revision, 2);
    assert.deepEqual(body.collection.required_credentials, ["WEBCAL_URL", "WEBCAL_PASSWORD"]);
    assert.deepEqual(body.collection.tool_ids, seeded.toolIds);
    assert.equal(body.collection.status, "active");
    assert.equal(body.current_revision, 2);
    assert.equal(body.stale, true, "the revision bump marks the existing binding stale");
    assert.equal(body.binding.revision, 1);
    assert.deepEqual(body.binding.env, { WEBCAL_URL: "webcal_url" }, "the binding env is never rewritten");
    assert.equal(body.tools.length, 1);
    // GET agrees, and a re-bind at the new revision with full coverage is fresh.
    const status = await app.inject({ method: "GET", url: `${url}/credentials`, headers: adminAuth });
    assert.equal(status.json().stale, true);
    await app.inject({ method: "PUT", url: "/api/credentials/webcal_password", headers: adminAuth, payload: { value: "supersecretvalue", kind: "secret" } });
    const rebound = await app.inject({
      method: "PUT", url: `${url}/credentials`, headers: adminAuth,
      payload: { expected_revision: 2, env: { WEBCAL_URL: "webcal_url", WEBCAL_PASSWORD: "webcal_password" } },
    });
    assert.equal(rebound.statusCode, 200, rebound.body);
    assert.equal(rebound.json().stale, false);
    assert.deepEqual(rebound.json().warnings, []);
    // The old revision can no longer be edited (TOCTOU guard).
    assert.equal(
      (await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, description: "late" } })).statusCode,
      409,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
