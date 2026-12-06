/**
 * Credential/config store + admin API tests (Phase 1).
 *
 * Covers the security-relevant surface only: secret masking on read, 0600
 * persistence, the ≥ 8-char secret floor, env-name validation (denylist and
 * reserved prefixes), admin-only routes (task tokens get 401), the
 * expected_version 409 guard on binding, stale-binding computation, the
 * credential-delete binding guard, the append-only audit log, and the
 * authoring-time argv rejections (URL userinfo / http.extraHeader).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CollectionRegistry } from "../src/collections.ts";
import { toolsDir, type Settings } from "../src/config.ts";
import { CredentialStore, validateCredentialEnvName } from "../src/credentials.ts";
import { SCRUB_PREFIXES } from "../src/env-scrub.ts";
import { createApp } from "../src/server.ts";
import { ToolRegistry } from "../src/tools.ts";

const ADMIN = "test-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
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

async function makeTask(app: App, prompt: string, origin = "web"): Promise<any> {
  const created = await app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: adminAuth,
    payload: { prompt, origin },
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

/** Mint a task token for a real persisted conversation. */
async function conversation(app: App, tokens: Tokens) {
  const task = await makeTask(app, "authoring conversation");
  return { task, rootId: task.id, token: tokens.issue(task) };
}

const rpc = (method: string, params?: unknown, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });

async function call(app: App, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: "POST",
    url: "/mcp/tools",
    headers: bearer(token),
    payload: rpc("tools/call", { name, arguments: args }) as never,
  });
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

async function author(app: App, token: string, name: string, overrides: Record<string, unknown> = {}) {
  const created = await call(app, token, "tool_create", createArgs(name, overrides));
  assert.ok(!created.isError, JSON.stringify(created));
  return created.structuredContent.manifest;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

async function closeApp(app: App, dir: string): Promise<void> {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}

test("env-scrub exports SCRUB_PREFIXES for the binding validator", () => {
  assert.deepEqual(SCRUB_PREFIXES, ["ISIDORE_", "SCHEDULER_", "PI_SANDBOX_"]);
});

test("secret values are masked on read; config values are readable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app } = await createApp(settings);
  try {
    const secret = "correct-horse-battery-staple";
    const put = await app.inject({
      method: "PUT",
      url: "/api/credentials/github_token",
      headers: adminAuth,
      payload: { value: secret, kind: "secret", description: "fine-grained PAT" },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().credential.hasValue, true);
    assert.equal(put.json().credential.value, undefined, "secret plaintext never returned");
    assert.equal(put.body.includes(secret), false, "secret plaintext absent from the PUT response body");

    const config = await app.inject({
      method: "PUT",
      url: "/api/credentials/github_repo",
      headers: adminAuth,
      payload: { value: "acme/widgets", kind: "config" },
    });
    assert.equal(config.statusCode, 200, config.body);
    assert.equal(config.json().credential.value, "acme/widgets");

    const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.body.includes(secret), false, "secret plaintext absent from the list body");
    const byKey = Object.fromEntries(list.json().credentials.map((c: any) => [c.key, c]));
    assert.equal(byKey.github_token.kind, "secret");
    assert.equal(byKey.github_token.hasValue, true);
    assert.equal(byKey.github_token.value, undefined);
    assert.equal(byKey.github_repo.value, "acme/widgets");

    const single = await app.inject({ method: "GET", url: "/api/credentials/github_token", headers: adminAuth });
    assert.equal(single.statusCode, 200);
    assert.equal(single.body.includes(secret), false);
    assert.equal(single.json().credential.value, undefined);

    // The value is genuinely persisted service-side (API masking, not lossy storage).
    const onDisk = JSON.parse(readFileSync(join(settings.stateDir, "credentials.json"), "utf8"));
    assert.equal(onDisk.github_token.value, secret);
  } finally {
    await closeApp(app, dir);
  }
});

test("credentials.json, credential-bindings.json and audit.jsonl are 0600", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const tool = await author(app, owner.token, "sync");
    const bind = await app.inject({
      method: "PUT",
      url: `/api/tools/${tool.id}/credentials`,
      headers: adminAuth,
      payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } },
    });
    assert.equal(bind.statusCode, 200, bind.body);
    await app.inject({ method: "GET", url: "/api/audit", headers: adminAuth });

    assert.equal(mode(join(settings.stateDir, "credentials.json")), 0o600);
    assert.equal(mode(join(settings.stateDir, "credential-bindings.json")), 0o600);
    assert.equal(mode(join(settings.stateDir, "audit.jsonl")), 0o600);
  } finally {
    await closeApp(app, dir);
  }
});

test("secrets enforce an >= 8-char floor; config does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app } = await createApp(settings);
  try {
    for (const value of ["short", "1234567"]) {
      const response = await app.inject({
        method: "PUT",
        url: "/api/credentials/too_short",
        headers: adminAuth,
        payload: { value, kind: "secret" },
      });
      assert.equal(response.statusCode, 400, `value ${JSON.stringify(value)} must be refused`);
      assert.match(response.json().error, /8 characters/);
    }
    const empty = await app.inject({
      method: "PUT",
      url: "/api/credentials/too_short",
      headers: adminAuth,
      payload: { value: "", kind: "secret" },
    });
    assert.equal(empty.statusCode, 400);
    assert.match(empty.json().error, /non-empty/);
    const floor = await app.inject({
      method: "PUT",
      url: "/api/credentials/exactly_eight",
      headers: adminAuth,
      payload: { value: "12345678", kind: "secret" },
    });
    assert.equal(floor.statusCode, 200, floor.body);

    const config = await app.inject({
      method: "PUT",
      url: "/api/credentials/branch",
      headers: adminAuth,
      payload: { value: "v2", kind: "config" },
    });
    assert.equal(config.statusCode, 200, config.body);
  } finally {
    await closeApp(app, dir);
  }
});

test("env-name denylist and reserved prefixes are refused with the offending key", async () => {
  // Unit layer: the validator itself.
  for (const name of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "GIT_ASKPASS", "HOME", "OPENROUTER_API_KEY", "HTTP_PROXY", "http_proxy"]) {
    assert.throws(() => validateCredentialEnvName(name), new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  for (const prefix of SCRUB_PREFIXES) {
    assert.throws(() => validateCredentialEnvName(`${prefix}SECRET`), /reserved prefix/);
  }
  for (const name of ["GITHUB_TOKEN", "WEBCAL_PASSWORD", "A"]) {
    assert.equal(validateCredentialEnvName(name), name);
  }

  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const tool = await author(app, owner.token, "sync");
    const bind = (env: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: `/api/tools/${tool.id}/credentials`,
        headers: adminAuth,
        payload: { expected_version: 1, env },
      });
    for (const bad of ["PATH", "ISIDORE_TASK_TOKEN", "LD_PRELOAD", "http_proxy", "HOME", "GIT_ASKPASS", "OPENROUTER_API_KEY"]) {
      const response = await bind({ [bad]: "github_token" });
      assert.equal(response.statusCode, 400, `${bad} must be refused`);
      assert.match(response.json().error, new RegExp(bad));
    }
    // Unknown credential key and lowercase (non-env) names are refused too.
    assert.equal((await bind({ GITHUB_TOKEN: "does_not_exist" })).statusCode, 400);
    assert.equal((await bind({ github_token: "github_token" })).statusCode, 400);
    // A valid name binds.
    assert.equal((await bind({ GITHUB_TOKEN: "github_token" })).statusCode, 200);
  } finally {
    await closeApp(app, dir);
  }
});

test("every credentials route is admin-only: task tokens get 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const tool = await author(app, owner.token, "sync");
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/credentials"],
      ["GET", "/api/credentials/github_token"],
      ["PUT", "/api/credentials/github_token", { value: "another-secret", kind: "secret" }],
      ["DELETE", "/api/credentials/github_token"],
      ["GET", `/api/tools/${tool.id}/credentials`],
      ["PUT", `/api/tools/${tool.id}/credentials`, { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } }],
      ["DELETE", `/api/tools/${tool.id}/credentials`],
      ["GET", "/api/audit"],
    ];
    for (const headers of [{}, bearer("bogus"), bearer(owner.token)]) {
      for (const [method, url, payload] of routes) {
        const response = await app.inject({ method: method as "GET", url, headers, payload: payload as never });
        assert.equal(response.statusCode, 401, `${method} ${url} with ${JSON.stringify(headers)}`);
      }
    }
    // The rejected attempts changed nothing.
    const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    assert.equal(list.json().credentials[0].hasValue, true);
    const binding = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(binding.json().binding, null);
    // Admin works via Bearer and via ?token=.
    assert.equal((await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/credentials?token=${ADMIN}` })).statusCode, 200);
  } finally {
    await closeApp(app, dir);
  }
});

test("binding requires expected_version; a moved tool returns 409 and rollback restores freshness", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const tool = await author(app, owner.token, "sync", { required_credentials: ["GITHUB_TOKEN"] });

    // Missing/non-integer version is a 400; a mismatched one is a 409.
    const noVersion = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(noVersion.statusCode, 400);
    const wrong = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 99, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(wrong.statusCode, 409);
    assert.match(wrong.json().error, /version 99/);

    const first = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().stale, false);
    assert.equal(first.json().binding.version, 1);
    assert.match(first.json().binding.source_sha256, /^[0-9a-f]{64}$/);

    // The agent publishes v2 in the same conversation: the binding is orphaned.
    const updated = await call(app, owner.token, "tool_update", { id: tool.id, ...createArgs("sync", { argv: ["echo", "v2"] }) });
    assert.ok(!updated.isError, JSON.stringify(updated));

    const afterUpdate = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(afterUpdate.json().stale, true, "v1 binding is stale against v2");
    assert.equal(afterUpdate.json().binding.version, 1, "the old binding record is kept, not silently dropped");

    const stalePut = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(stalePut.statusCode, 409);
    assert.match(stalePut.json().error, /now at version 2/);

    // Re-binding is a fresh action at the reviewed version.
    const rebind = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 2, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(rebind.statusCode, 200, rebind.body);
    assert.equal(rebind.json().stale, false);

    // Rollback to the reviewed version revalidates the binding (not a bypass).
    const rollback = await app.inject({ method: "POST", url: `/api/tools/${tool.id}/rollback`, headers: adminAuth, payload: { version: 1 } });
    assert.equal(rollback.statusCode, 200, rollback.body);
    const afterRollback = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(afterRollback.json().stale, true, "binding at v2 is stale once current moves to v1");

    // Bind v1 again, then rollback to v1: source hash matches, so not stale.
    await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });
    const fresh = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(fresh.json().stale, false);
  } finally {
    await closeApp(app, dir);
  }
});

test("deleting a referenced credential is 409 unless forced; force orphans the binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const tool = await author(app, owner.token, "sync");
    await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });

    const blocked = await app.inject({ method: "DELETE", url: "/api/credentials/github_token", headers: adminAuth });
    assert.equal(blocked.statusCode, 409);
    assert.deepEqual(blocked.json().bound_to, [tool.id]);

    const forced = await app.inject({ method: "DELETE", url: "/api/credentials/github_token?force=1", headers: adminAuth });
    assert.equal(forced.statusCode, 204, forced.body);
    assert.equal((await app.inject({ method: "GET", url: "/api/credentials/github_token", headers: adminAuth })).statusCode, 404);

    // The binding record survives (orphaned): the tool must fail loudly rather
    // than silently lose an env var and run with a loosened scope.
    const binding = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.ok(binding.json().binding, "binding record kept after force-delete");
    assert.equal(binding.json().binding.env.GITHUB_TOKEN, "github_token");

    // A binding PUT now reports the unknown credential rather than silently storing it.
    const rebind = await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(rebind.statusCode, 400);

    // Unbind then delete the (already gone) credential: 404.
    assert.equal((await app.inject({ method: "DELETE", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth })).statusCode, 204);
    assert.equal((await app.inject({ method: "DELETE", url: "/api/credentials/github_token", headers: adminAuth })).statusCode, 404);
  } finally {
    await closeApp(app, dir);
  }
});

/** Put a secret, author a command tool, and bind it; returns the tool manifest. */
async function boundTool(app: App, token: string, name: string): Promise<any> {
  await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
  const tool = await author(app, token, name, { required_credentials: ["GITHUB_TOKEN"] });
  const bound = await app.inject({
    method: "PUT",
    url: `/api/tools/${tool.id}/credentials`,
    headers: adminAuth,
    payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } },
  });
  assert.equal(bound.statusCode, 200, bound.body);
  return tool;
}

/** The removed tool's binding must be gone, bound_to cleared, and the key deletable. */
async function assertGarbageCollected(app: App, settings: Settings, toolId: string): Promise<void> {
  const bindings = JSON.parse(readFileSync(join(settings.stateDir, "credential-bindings.json"), "utf8"));
  assert.equal(bindings[toolId], undefined, "binding record removed from credential-bindings.json");
  const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
  const record = list.json().credentials.find((c: any) => c.key === "github_token");
  assert.deepEqual(record.bound_to, [], "bound_to cleared on GET /api/credentials");
  assert.equal(
    (await app.inject({ method: "DELETE", url: "/api/credentials/github_token", headers: adminAuth })).statusCode,
    204,
    "credential must be deletable without ?force=1 once its only binding is gone",
  );
  const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
  assert.ok(
    audit.json().entries.some((entry: any) => entry.kind === "binding_delete" && entry.tool_id === toolId),
    "binding_delete must be audited",
  );
}

test("tool_remove (MCP) garbage-collects the removed tool's credential binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const tool = await boundTool(app, owner.token, "sync");
    const removed = await call(app, owner.token, "tool_remove", { id: tool.id });
    assert.ok(!removed.isError, JSON.stringify(removed));
    await assertGarbageCollected(app, settings, tool.id);
  } finally {
    await closeApp(app, dir);
  }
});

test("DELETE /api/tools/:id garbage-collects the removed tool's credential binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const tool = await boundTool(app, owner.token, "sync");
    const deleted = await app.inject({ method: "DELETE", url: `/api/tools/${tool.id}`, headers: adminAuth });
    assert.equal(deleted.statusCode, 204, deleted.body);
    await assertGarbageCollected(app, settings, tool.id);
  } finally {
    await closeApp(app, dir);
  }
});

test("cascading DELETE /api/tasks/:taskId garbage-collects the conversation's tool bindings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const tool = await boundTool(app, owner.token, "sync");
    const deleted = await app.inject({ method: "DELETE", url: `/api/tasks/${owner.rootId}`, headers: adminAuth });
    assert.equal(deleted.statusCode, 204, deleted.body);
    await assertGarbageCollected(app, settings, tool.id);
  } finally {
    await closeApp(app, dir);
  }
});

test("audit log is append-only, records keys not values, and is queryable by kind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const secret = "correct-horse-battery-staple";
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: secret, kind: "secret" } });
    const tool = await author(app, owner.token, "sync");
    await app.inject({ method: "PUT", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" }, note: "reviewed v1 source" } });
    await app.inject({ method: "DELETE", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });

    const credentialAudit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    assert.equal(credentialAudit.statusCode, 200);
    assert.equal(credentialAudit.body.includes(secret), false, "audit never records credential values");
    const kinds = credentialAudit.json().entries.map((entry: any) => entry.kind);
    assert.ok(kinds.includes("credential_put"));
    assert.ok(kinds.includes("binding_put"));
    assert.ok(kinds.includes("binding_delete"));
    const bindingEntry = credentialAudit.json().entries.find((entry: any) => entry.kind === "binding_put");
    assert.deepEqual(bindingEntry.credential_keys, ["github_token"]);
    assert.equal(bindingEntry.tool_id, tool.id);
    assert.equal(bindingEntry.tool_version, 1);
    assert.equal(bindingEntry.actor, "admin");
    assert.equal(bindingEntry.note, "reviewed v1 source");

    const approvalAudit = await app.inject({ method: "GET", url: "/api/audit?kind=approval", headers: adminAuth });
    assert.equal(approvalAudit.json().entries.length, 0);

    assert.equal((await app.inject({ method: "GET", url: "/api/audit?kind=bogus", headers: adminAuth })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/audit?limit=2", headers: adminAuth })).json().entries.length, 2);
  } finally {
    await closeApp(app, dir);
  }
});

test("authoring rejects URL userinfo and http.extraHeader in command argv; required_credentials is accepted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  const owner = await conversation(app, tokens);
  try {
    const badArgvs = [
      ["git", "clone", "https://user:token@github.com/org/repo"],
      ["git", "clone", "https://x-access-token@github.com/org/repo"],
      ["git", "-c", "http.extraHeader=Authorization: Bearer x", "fetch"],
      ["git", "--config=http.extraHeader=Authorization: Bearer x", "fetch"],
      ["git", "-chttp.extraHeader=Authorization: Bearer x", "fetch"],
    ];
    for (const argv of badArgvs) {
      const created = await call(app, owner.token, "tool_create", createArgs("badargv", { argv }));
      assert.equal(created.isError, true, `argv must be rejected: ${JSON.stringify(argv)}`);
      assert.match(created.content[0].text ?? "", /argv/);
    }
    const ok = await author(app, owner.token, "safeclone", {
      argv: ["git", "clone", "https://github.com/org/repo"],
      required_credentials: ["GITHUB_TOKEN"],
    });
    assert.deepEqual(ok.required_credentials, ["GITHUB_TOKEN"]);
    assert.match(ok.provenance.sha256, /^[0-9a-f]{64}$/);

    // required_credentials is validated like a binding env name (reserved / denied names refused).
    for (const names of [["PATH"], ["ISIDORE_TASK_TOKEN"], "GITHUB_TOKEN"]) {
      const created = await call(app, owner.token, "tool_create", createArgs("badreq", { required_credentials: names }));
      assert.equal(created.isError, true, `required_credentials must be rejected: ${JSON.stringify(names)}`);
    }
  } finally {
    await closeApp(app, dir);
  }
});

test("CredentialStore loads and tightens a pre-existing world-readable store", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  try {
    const stateDir = join(dir, "state");
    const store = new CredentialStore(stateDir);
    store.put({ key: "github_token", value: "hunter2hunter2", kind: "secret" });
    // Simulate a legacy/world-readable file, then reload.
    writeFileSync(join(stateDir, "credentials.json"), readFileSync(join(stateDir, "credentials.json")), { mode: 0o644 });
    if (existsSync(join(stateDir, "credentials.json"))) {
      // The constructor's chmod is applied on reload.
      const reloaded = new CredentialStore(stateDir);
      assert.equal(mode(join(stateDir, "credentials.json")), 0o600);
      assert.equal(reloaded.get("github_token")?.value, "hunter2hunter2");
      assert.equal(reloaded.summary("github_token")?.value, undefined, "secret masked even after reload");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Part 3: collection credential bindings ---------------------------------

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

/** Seed an active conversation-scoped member tool directly on disk. */
function makeDirectTool(registry: ToolRegistry, name: string) {
  return registry.create(directToolInput(name), {
    scope: "conversation",
    rootId: COLLECTION_OWNER.rootId,
    taskId: COLLECTION_OWNER.taskId,
    origin: "web",
  });
}

/** Seed a conversation-scoped collection directly on disk. */
function makeDirectCollection(collections: CollectionRegistry, name: string, toolIds: string[]) {
  return collections.create(
    { name, description: `collection ${name}` },
    { scope: "conversation", rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" },
    { toolIds },
  );
}

/** Mint a task token for the seeded owner conversation (MCP tool_update). */
function ownerToken(tokens: Tokens): string {
  return tokens.issue({ id: COLLECTION_OWNER.taskId, thread_id: COLLECTION_OWNER.rootId, origin: "web" } as never);
}

test("PUT /api/collections/:id/credentials snapshots every member; guards revision and env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = makeDirectTool(registry, "list-events");
  const second = makeDirectTool(registry, "create_event");
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = makeDirectCollection(collections, "webcal", [first.id, second.id]);
  registry.setCollection(first.id, collection.id);
  registry.setCollection(second.id, collection.id);
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const url = `/api/collections/${collection.id}/credentials`;

    // Missing/non-integer revision -> 400; a moved collection -> 409.
    assert.equal((await app.inject({ method: "PUT", url, headers: adminAuth, payload: { env: { GITHUB_TOKEN: "github_token" } } })).statusCode, 400);
    const wrong = await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 99, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(wrong.statusCode, 409);
    assert.match(wrong.json().error, /revision 1/);
    // Invalid env name -> 400 naming the offender.
    const badName = await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { PATH: "github_token" } } });
    assert.equal(badName.statusCode, 400);
    assert.match(badName.json().error, /PATH/);
    // Unknown credential key -> 400 (store validation).
    assert.equal((await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "nope" } } })).statusCode, 400);

    // A valid bind snapshots every member's current version + source sha.
    const bound = await app.inject({
      method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" }, note: "reviewed" },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    const body = bound.json();
    assert.equal(body.stale, false);
    assert.deepEqual(body.stale_members, []);
    assert.equal(body.current_revision, 1);
    assert.equal(body.binding.collection_id, collection.id);
    assert.equal(body.binding.revision, 1);
    assert.equal(body.binding.note, "reviewed");
    for (const manifest of [first, second]) {
      assert.deepEqual(body.binding.members[manifest.id], { version: 1, source_sha256: manifest.provenance.sha256 });
    }
    // GET reports the same binding, fresh.
    const status = await app.inject({ method: "GET", url, headers: adminAuth });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().binding.collection_id, collection.id);
    assert.equal(status.json().stale, false);
    // The audit log records the collection grant (keys only).
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    const entry = audit.json().entries.find((e: any) => e.kind === "binding_put" && e.collection_id === collection.id);
    assert.ok(entry, "binding_put with collection_id audited");
    assert.equal(entry.collection_revision, 1);
    assert.deepEqual(entry.credential_keys, ["github_token"]);
    assert.equal(entry.note, "reviewed");
  } finally {
    await closeApp(app, dir);
  }
});

test("GET /api/collections/:id/credentials flags ONLY a member updated since review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = makeDirectTool(registry, "list-events");
  const second = makeDirectTool(registry, "create_event");
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = makeDirectCollection(collections, "webcal", [first.id, second.id]);
  registry.setCollection(first.id, collection.id);
  registry.setCollection(second.id, collection.id);
  const { app, tokens } = await createApp(settings);
  const token = ownerToken(tokens);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const url = `/api/collections/${collection.id}/credentials`;
    assert.equal(
      (await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" } } })).statusCode,
      200,
    );

    // The agent publishes a new version of ONE member through the authoring MCP.
    const updated = await call(app, token, "tool_update", { id: first.id, ...createArgs("list-events", { argv: ["echo", "v2"] }) });
    assert.ok(!updated.isError, JSON.stringify(updated));

    const status = await app.inject({ method: "GET", url, headers: adminAuth });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().stale, true);
    assert.deepEqual(status.json().stale_members.map((m: any) => m.tool_id), [first.id]);
    assert.match(status.json().stale_members[0].reason, /updated to v2 since review \(pinned v1\)/);
    // The other pinned member is untouched.
    assert.ok(!status.json().stale_members.some((m: any) => m.tool_id === second.id));
  } finally {
    await closeApp(app, dir);
  }
});

test("GET /api/collections/:id/credentials flags a member added after the reviewed revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = makeDirectTool(registry, "list-events");
  const added = makeDirectTool(registry, "create_event");
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  // The human reviewed and bound only the first member (revision 1).
  const collection = makeDirectCollection(collections, "webcal", [first.id]);
  registry.setCollection(first.id, collection.id);
  const store = new CredentialStore(settings.stateDir);
  store.put({ key: "github_token", value: "hunter2hunter2", kind: "secret" });
  store.putCollectionBinding({
    collection_id: collection.id,
    revision: 1,
    members: { [first.id]: { version: 1, source_sha256: first.provenance.sha256 } },
    env: { GITHUB_TOKEN: "github_token" },
    bound_by: "human",
    bound_at: "2025-01-01T00:00:00Z",
  });
  // The agent adds a second member: revision 2, unpinned.
  collections.addMember(collection.id, added.id);
  registry.setCollection(added.id, collection.id);

  const { app } = await createApp(settings);
  try {
    const status = await app.inject({ method: "GET", url: `/api/collections/${collection.id}/credentials`, headers: adminAuth });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().stale, true);
    assert.equal(status.json().current_revision, 2);
    assert.deepEqual(status.json().stale_members.map((m: any) => m.tool_id), [added.id]);
    assert.match(status.json().stale_members[0].reason, /not pinned/);
  } finally {
    await closeApp(app, dir);
  }
});

test("DELETE /api/credentials/:key is blocked by a collection binding unless forced; audits collection events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = makeDirectTool(registry, "list-events");
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = makeDirectCollection(collections, "webcal", [first.id]);
  registry.setCollection(first.id, collection.id);
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const url = `/api/collections/${collection.id}/credentials`;
    assert.equal(
      (await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" } } })).statusCode,
      200,
    );

    // Both listings surface the collection grant.
    const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    const record = list.json().credentials.find((c: any) => c.key === "github_token");
    assert.deepEqual(record.bound_to, []);
    assert.deepEqual(record.bound_to_collections, [{ collection_id: collection.id, collection_name: "webcal", revision: 1 }]);
    const single = await app.inject({ method: "GET", url: "/api/credentials/github_token", headers: adminAuth });
    assert.deepEqual(single.json().credential.bound_to_collections, [{ collection_id: collection.id, collection_name: "webcal", revision: 1 }]);

    // Blocked without force; bound_to names the collection.
    const blocked = await app.inject({ method: "DELETE", url: "/api/credentials/github_token", headers: adminAuth });
    assert.equal(blocked.statusCode, 409);
    assert.match(blocked.json().error, /referenced by 1 binding\(s\)/);
    assert.deepEqual(blocked.json().bound_to, [collection.id]);
    // Forced delete orphans (keeps) the collection binding.
    assert.equal((await app.inject({ method: "DELETE", url: "/api/credentials/github_token?force=1", headers: adminAuth })).statusCode, 204);
    const stillBound = await app.inject({ method: "GET", url, headers: adminAuth });
    assert.equal(stillBound.json().binding.env.GITHUB_TOKEN, "github_token");

    // Unbind audits a binding_delete carrying the collection id + revision.
    assert.equal((await app.inject({ method: "DELETE", url, headers: adminAuth })).statusCode, 204);
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    const puts = audit.json().entries.filter((e: any) => e.kind === "binding_put" && e.collection_id === collection.id);
    const deletes = audit.json().entries.filter((e: any) => e.kind === "binding_delete" && e.collection_id === collection.id);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].collection_revision, 1);
    assert.deepEqual(puts[0].credential_keys, ["github_token"]);
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].collection_revision, 1);
    assert.deepEqual(deletes[0].credential_keys, ["github_token"]);
  } finally {
    await closeApp(app, dir);
  }
});

test("PUT /api/collections/:id/credentials refuses a member whose index left the collection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const first = makeDirectTool(registry, "list-events");
  const second = makeDirectTool(registry, "create_event");
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = makeDirectCollection(collections, "webcal", [first.id, second.id]);
  // Membership desync: the collection lists BOTH ids, but only the first
  // tool's index points back at the collection. The second's index.collection_id
  // stays unset, so it must not be pinned into a binding.
  registry.setCollection(first.id, collection.id);
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const url = `/api/collections/${collection.id}/credentials`;
    const bound = await app.inject({
      method: "PUT", url, headers: adminAuth, payload: { expected_revision: 1, env: { GITHUB_TOKEN: "github_token" } },
    });
    assert.equal(bound.statusCode, 409);
    assert.match(bound.json().error, /not a member/);
  } finally {
    await closeApp(app, dir);
  }
});

test("putCollectionBinding persists only known fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  try {
    const stateDir = join(dir, "state");
    const store = new CredentialStore(stateDir);
    store.put({ key: "webcal_password", value: "supersecretvalue", kind: "secret" });
    const validBinding = {
      collection_id: "col_abc",
      revision: 1,
      members: { tl_a: { version: 1, source_sha256: "a".repeat(64), evil: "x" } },
      env: { WEBCAL_PASSWORD: "webcal_password" },
      bound_by: "human" as const,
      bound_at: "2026-01-01T00:00:00.000Z",
    };
    const stored = store.putCollectionBinding({ ...validBinding, evil: "x" } as any);
    assert.equal((stored as any).evil, undefined, "no extra top-level field on the returned binding");
    assert.deepEqual(Object.keys(stored.members.tl_a).sort(), ["source_sha256", "version"]);
    assert.deepEqual(stored.members.tl_a, { version: 1, source_sha256: "a".repeat(64) });
    // Nothing extra reaches disk either.
    const reloaded = new CredentialStore(stateDir);
    const reloadedBinding = reloaded.getCollectionBinding("col_abc")!;
    assert.equal((reloadedBinding as any).evil, undefined, "no extra top-level field persisted to disk");
    assert.deepEqual(Object.keys(reloadedBinding.members.tl_a).sort(), ["source_sha256", "version"]);
    assert.deepEqual(reloadedBinding.members.tl_a, { version: 1, source_sha256: "a".repeat(64) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- issue #42: bind-time coverage warnings ---

test("PUT tool binding warns when the grant omits required env names; warnings persist (issue #42)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const tool = registry.create(
    { ...directToolInput("list-events"), required_credentials: ["GITHUB_TOKEN", "WEBCAL_URL"] },
    { scope: "conversation", rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" },
  );
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/github_token", headers: adminAuth, payload: { value: "hunter2hunter2", kind: "secret" } });
    const url = `/api/tools/${tool.id}/credentials`;
    // Non-blocking: the partial grant is accepted but the gap is named.
    const bound = await app.inject({ method: "PUT", url, headers: adminAuth, payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token" } } });
    assert.equal(bound.statusCode, 200, bound.body);
    const body = bound.json();
    assert.equal(body.warnings.length, 1);
    assert.match(body.warnings[0], /grant does not cover required env: WEBCAL_URL/);
    // Stored alongside the binding and returned by GET (rendered on the card).
    assert.deepEqual(body.binding.warnings, body.warnings);
    const status = await app.inject({ method: "GET", url, headers: adminAuth });
    assert.deepEqual(status.json().binding.warnings, body.warnings);
    // The audit marks the grant incomplete instead of a plain success.
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    const entry = audit.json().entries.find((e: any) => e.kind === "binding_put" && e.tool_id === tool.id);
    assert.match(entry.note, /incomplete grant: missing WEBCAL_URL/);
    // A complete grant carries no warnings.
    await app.inject({ method: "PUT", url: "/api/credentials/webcal_url", headers: adminAuth, payload: { value: "https://cal.example/dav", kind: "config" } });
    const full = await app.inject({
      method: "PUT", url, headers: adminAuth,
      payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token", WEBCAL_URL: "webcal_url" }, note: "reviewed" },
    });
    assert.equal(full.statusCode, 200, full.body);
    assert.deepEqual(full.json().warnings, []);
    assert.equal(full.json().binding.warnings, undefined);
  } finally {
    await closeApp(app, dir);
  }
});

test("PUT collection binding warns per member when the grant omits required env names (issue #42)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const required = ["NEXTCLOUD_CALDAV_URL", "NEXTCLOUD_USERNAME", "NEXTCLOUD_PASSWORD"];
  const owner = { scope: "conversation" as const, rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" };
  const lister = registry.create({ ...directToolInput("list-events"), required_credentials: required }, owner);
  const creator = registry.create({ ...directToolInput("create_event"), required_credentials: required }, owner);
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  // Under-declared collection: the URL name is missing from the declaration.
  const collection = collections.create(
    { name: "nextcloud-calendar", description: "nextcloud", required_credentials: ["NEXTCLOUD_USERNAME", "NEXTCLOUD_PASSWORD"] },
    owner,
    { toolIds: [lister.id, creator.id] },
  );
  registry.setCollection(lister.id, collection.id);
  registry.setCollection(creator.id, collection.id);
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/nc_user", headers: adminAuth, payload: { value: "calendar-user", kind: "config" } });
    await app.inject({ method: "PUT", url: "/api/credentials/nc_pass", headers: adminAuth, payload: { value: "nc-password-value-123", kind: "secret" } });
    const url = `/api/collections/${collection.id}/credentials`;
    const bound = await app.inject({
      method: "PUT", url, headers: adminAuth,
      payload: { expected_revision: 1, env: { NEXTCLOUD_USERNAME: "nc_user", NEXTCLOUD_PASSWORD: "nc_pass" } },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    const body = bound.json();
    // One warning per member, each naming the missing env var.
    assert.equal(body.warnings.length, 2);
    for (const manifest of [lister, creator]) {
      const warning = body.warnings.find((w: string) => w.includes(manifest.id));
      assert.ok(warning, JSON.stringify(body.warnings));
      assert.match(warning, /grant does not cover required env: NEXTCLOUD_CALDAV_URL/);
    }
    // Persisted on the binding and surfaced by GET.
    assert.deepEqual(body.binding.warnings, body.warnings);
    const status = await app.inject({ method: "GET", url, headers: adminAuth });
    assert.deepEqual(status.json().binding.warnings, body.warnings);
    // The audit marks the grant incomplete.
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    const entry = audit.json().entries.find((e: any) => e.kind === "binding_put" && e.collection_id === collection.id);
    assert.match(entry.note, /incomplete grant: missing NEXTCLOUD_CALDAV_URL/);
  } finally {
    await closeApp(app, dir);
  }
});

test("PUT /api/collections/:id/credentials does not warn for optional env vars covered by credential_defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-credentials-"));
  const settings = settingsFor(dir);
  const registry = new ToolRegistry(toolsDir(settings), {});
  const owner = { scope: "conversation" as const, rootId: COLLECTION_OWNER.rootId, taskId: COLLECTION_OWNER.taskId, origin: "web" };
  const lister = registry.create(
    { ...directToolInput("list-events"), required_credentials: ["NEXTCLOUD_PASSWORD", "NEXTCLOUD_TIMEOUT"] },
    owner,
  );
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  const collection = collections.create(
    {
      name: "nextcloud-calendar",
      description: "nextcloud",
      required_credentials: ["NEXTCLOUD_PASSWORD", "NEXTCLOUD_TIMEOUT"],
      credential_defaults: { NEXTCLOUD_TIMEOUT: "15" },
    },
    owner,
    { toolIds: [lister.id] },
  );
  registry.setCollection(lister.id, collection.id);
  const { app } = await createApp(settings);
  try {
    await app.inject({ method: "PUT", url: "/api/credentials/nc_pass", headers: adminAuth, payload: { value: "nc-password-value-123", kind: "secret" } });
    const bound = await app.inject({
      method: "PUT",
      url: `/api/collections/${collection.id}/credentials`,
      headers: adminAuth,
      payload: { expected_revision: 1, env: { NEXTCLOUD_PASSWORD: "nc_pass" } },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    const body = bound.json();
    assert.deepEqual(body.warnings, []);
    assert.equal(body.binding.warnings, undefined);
  } finally {
    await closeApp(app, dir);
  }
});
