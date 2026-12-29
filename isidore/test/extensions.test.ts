/**
 * Optional built-in Pi extensions (subagent): disabled by default, enabled per
 * task/conversation (never globally), persisted on task records, composed into
 * workers only for tasks that requested them, and toggled from the web UI/API
 * per conversation. Also checks the extension's profile model defaults and
 * per-call override validation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createApp } from "../src/server.ts";
import { OPTIONAL_EXTENSIONS } from "../src/optional-extensions.ts";
import { createSubagentExtension, SUBAGENT_PROFILES } from "../src/subagent-extension.ts";
import { builtinManifests, ToolRegistry, type ToolInput } from "../src/tools.ts";
import { TaskStore, createTask } from "../src/store.ts";
import { DEFAULT_MODEL, MODEL_WHITELIST } from "../src/models.ts";
import type { Settings } from "../src/config.ts";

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
    model: DEFAULT_MODEL,
    models: [...MODEL_WHITELIST],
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

async function waitForTerminal(app: App, id: string): Promise<any> {
  for (let i = 0; i < 250; i++) {
    const response = await app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: adminAuth });
    const task = response.json();
    if (task.done) return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("task did not finish");
}

async function makeTask(app: App, payload: Record<string, unknown> | string): Promise<any> {
  const body = typeof payload === "string" ? { prompt: payload } : payload;
  const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: body });
  assert.equal(created.statusCode, 202);
  return waitForTerminal(app, created.json().id);
}

async function followup(app: App, id: string, payload: Record<string, unknown> | string): Promise<any> {
  const body = typeof payload === "string" ? { prompt: payload } : payload;
  const created = await app.inject({ method: "POST", url: `/api/tasks/${id}/followup`, headers: adminAuth, payload: body });
  assert.equal(created.statusCode, 202);
  return waitForTerminal(app, created.json().id);
}

const workerRequest = (task: any): any => JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));
const hasSubagent = (task: any): boolean =>
  workerRequest(task).tools.some((tool: any) => tool.manifest.id === "builtin:subagent");

test("subagent is optional and disabled by default (per task, never global)", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  try {
    const registry = new ToolRegistry(join(dir, "tools"), {});
    // Disabled by default: no manifest in composed builtins or resolved tools.
    assert.ok(!builtinManifests({}).some((manifest) => manifest.id === "builtin:subagent"));
    assert.ok(!registry.resolveFor({ rootId: "t_a", taskId: "t_a-1" }).some((tool) => tool.manifest.id === "builtin:subagent"));
    // Per-task opt-in only: another task without the flag stays disabled.
    const enabled = registry.resolveFor({ rootId: "t_a", taskId: "t_a-1", extensions: ["subagent"] });
    const subagent = enabled.find((tool) => tool.manifest.id === "builtin:subagent");
    assert.ok(subagent);
    assert.equal(subagent.manifest.kind, "extension");
    assert.equal(subagent.manifest.status, "active");
    assert.equal(subagent.manifest.scope, "global");
    assert.equal(subagent.manifest.name, "subagent");
    assert.ok(!registry.resolveFor({ rootId: "t_b", taskId: "t_b-1" }).some((tool) => tool.manifest.id === "builtin:subagent"));
    // Unknown names are ignored at resolution.
    assert.ok(
      !registry
        .resolveFor({ rootId: "t_a", taskId: "t_a-1", extensions: ["not-real"] })
        .some((tool) => tool.manifest.id === "builtin:subagent"),
    );
    // Fresh tasks default to no extensions; persisted records normalize.
    assert.deepEqual(createTask("plain").extensions, []);
    const store = new TaskStore(join(dir, "tasks"));
    const task = store.add(createTask("x", { extensions: ["subagent", "subagent", "bogus" as never] }));
    assert.deepEqual(task.extensions, ["subagent"]);
    assert.deepEqual(new TaskStore(join(dir, "tasks")).get(task.id)?.extensions, ["subagent"]);

    // A stored tool cannot claim the reserved subagent name even while disabled.
    const input: ToolInput = {
      name: "subagent",
      kind: "command",
      description: "shadow",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo"], files: {} },
    };
    assert.throws(
      () => registry.create(input, { scope: "conversation", rootId: "t_a", taskId: "t_a-1", origin: "task" }),
      /reserved/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extensions are requested per task and inherited per conversation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  const settings = settingsFor(dir);
  const { app } = await createApp(settings);
  try {
    const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.equal(info.statusCode, 200);
    const defs = info.json().optional_extensions;
    assert.ok(Array.isArray(defs));
    assert.equal(defs.find((ext: any) => ext.name === "subagent")?.default_enabled, false);

    const plain = await makeTask(app, "plain");
    assert.deepEqual(plain.extensions, []);
    assert.ok(!hasSubagent(plain));

    const enabled = await makeTask(app, { prompt: "with subagent", extensions: ["subagent"] });
    assert.deepEqual(enabled.extensions, ["subagent"]);
    const subagentEntry = workerRequest(enabled).tools.find((tool: any) => tool.manifest.id === "builtin:subagent");
    assert.ok(subagentEntry, "requested subagent manifest must reach the worker");
    assert.equal(subagentEntry.manifest.kind, "extension");
    assert.equal(subagentEntry.manifest.status, "active");
    assert.equal(subagentEntry.cachePath, null);

    // Another conversation is unaffected: the flag is not process-global.
    const other = await makeTask(app, "other conversation");
    assert.ok(!hasSubagent(other));

    // Follow-ups inherit the root conversation's extension snapshot.
    const inherited = await followup(app, enabled.id, "follow up");
    assert.deepEqual(inherited.extensions, ["subagent"]);
    assert.ok(hasSubagent(inherited));

    // Admin follow-up may override per turn; omitting it next turn restores inheritance.
    const overridden = await followup(app, inherited.id, { prompt: "turn off", extensions: [] });
    assert.deepEqual(overridden.extensions, []);
    assert.ok(!hasSubagent(overridden));
    const reinherited = await followup(app, overridden.id, "back on");
    assert.deepEqual(reinherited.extensions, ["subagent"]);
    assert.ok(hasSubagent(reinherited));

    // Invalid extension lists are rejected at the API boundary.
    const badUnknown = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "bad", extensions: ["nope"] },
    });
    assert.equal(badUnknown.statusCode, 400);
    assert.match(badUnknown.json().error, /unknown optional extension/);
    const badType = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "bad", extensions: "subagent" },
    });
    assert.equal(badType.statusCode, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conversation extension toggles are admin-only and affect future turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  try {
    const root = await makeTask(app, "start");
    const other = await makeTask(app, "other");
    const taskToken = tokens.issue(root);

    // Read follows conversation auth (task token can read its own only).
    const listed = await app.inject({ method: "GET", url: `/api/tasks/${root.id}/extensions`, headers: adminAuth });
    assert.equal(listed.statusCode, 200);
    const initial = listed.json().extensions.find((ext: any) => ext.name === "subagent");
    assert.equal(initial.enabled, false);
    assert.equal(listed.json().extensions.length, OPTIONAL_EXTENSIONS.length);
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${root.id}/extensions`, headers: bearer(taskToken) })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${other.id}/extensions`, headers: bearer(taskToken) })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${root.id}/extensions` })).statusCode, 401);

    // Mutations are admin-only (the human web UI), even for the conversation's own token.
    for (const [url, headers] of [
      [`/api/tasks/${root.id}/extensions/subagent/enable`, undefined],
      [`/api/tasks/${root.id}/extensions/subagent/enable`, bearer(taskToken)],
      [`/api/tasks/${root.id}/extensions/subagent/disable`, bearer(taskToken)],
    ] as const) {
      assert.equal((await app.inject({ method: "POST", url: url!, headers })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/t_missing/extensions/subagent/enable`, headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/${root.id}/extensions/nope/enable`, headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/${root.id}/extensions/subagent/disable`, headers: adminAuth })).statusCode, 409);

    const enabled = await app.inject({ method: "POST", url: `/api/tasks/${root.id}/extensions/subagent/enable`, headers: adminAuth });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().extension.enabled, true);
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/${root.id}/extensions/subagent/enable`, headers: adminAuth })).statusCode, 409);
    // Persisted on the conversation's root task record.
    const raw = JSON.parse(readFileSync(join(settings.stateDir, "tasks", `${root.id}.json`), "utf8"));
    assert.deepEqual(raw.extensions, ["subagent"]);

    const after = await followup(app, root.id, "next turn");
    assert.deepEqual(after.extensions, ["subagent"]);
    assert.ok(hasSubagent(after));
    // Other conversation remains unaffected.
    assert.ok(!hasSubagent(other));
    const otherFollowup = await followup(app, other.id, "still off");
    assert.ok(!hasSubagent(otherFollowup));

    const disabled = await app.inject({ method: "POST", url: `/api/tasks/${root.id}/extensions/subagent/disable`, headers: adminAuth });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().extension.enabled, false);
    const off = await followup(app, after.id, "after disable");
    assert.ok(!hasSubagent(off));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every subagent profile declares a whitelisted default model", () => {
  assert.ok(SUBAGENT_PROFILES.length >= 4);
  for (const profile of SUBAGENT_PROFILES) {
    assert.equal(typeof profile.model, "string");
    assert.ok(profile.model.trim() !== "", `${profile.name} must declare a default model`);
    assert.ok(
      MODEL_WHITELIST.includes(profile.model),
      `${profile.name} default model ${profile.model} must be in MODEL_WHITELIST`,
    );
  }
});

test("subagent extension registers the tool and rejects invalid modes/profiles without spawning", async () => {
  let registered: any;
  const pi = {
    registerTool: (definition: any) => {
      registered = definition;
    },
    on: () => () => {},
  } as unknown as ExtensionAPI;
  const factory: ExtensionFactory = createSubagentExtension({
    modelRuntime: {} as ModelRuntime,
    cwd: tmpdir(),
    agentDir: tmpdir(),
  });
  await factory(pi);
  assert.equal(registered.name, "subagent");
  assert.match(registered.description, /isolated/);
  assert.match(registered.description, /worker/);
  assert.match(registered.description, /profile's model/);
  assert.equal(registered.parameters.type, "object");
  assert.ok(registered.parameters.properties.model, "single mode accepts a model override");
  assert.ok(registered.parameters.properties.tasks.items.properties.model, "parallel tasks accept a model override");
  assert.ok(registered.parameters.properties.chain.items.properties.model, "chain steps accept a model override");
  assert.match(registered.parameters.properties.model.description, /whitelist|isidore models/i);

  const fakeCtx = { cwd: tmpdir(), model: undefined, thinkingLevel: undefined } as never;
  const none = await registered.execute("call-1", {}, undefined, undefined, fakeCtx);
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /exactly one mode/);

  const both = await registered.execute(
    "call-2",
    { task: "one", tasks: [{ task: "two" }] },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(both.isError, true);

  const unknown = await registered.execute("call-3", { agent: "ghost", task: "x" }, undefined, undefined, fakeCtx);
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown agent profile/);

  const chainUnknown = await registered.execute(
    "call-4",
    { chain: [{ agent: "ghost", task: "x" }] },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(chainUnknown.isError, true);
  assert.match(chainUnknown.content[0].text, /Chain stopped at step 1/);

  const tooMany = await registered.execute(
    "call-5",
    { tasks: Array.from({ length: 9 }, () => ({ task: "x" })) },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.content[0].text, /Too many parallel tasks/);

  // Per-call model overrides are validated against the isidore whitelist
  // before any child session is created.
  const badModel = await registered.execute(
    "call-6",
    { agent: "scout", task: "x", model: "openrouter/not-whitelisted" },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(badModel.isError, true);
  assert.match(badModel.content[0].text, /not in the isidore model whitelist/);
  assert.doesNotMatch(badModel.content[0].text, /No API key/);

  const badTaskModel = await registered.execute(
    "call-7",
    { tasks: [{ agent: "scout", task: "x", model: "openrouter/not-whitelisted" }] },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(badTaskModel.isError, true);
  assert.match(badTaskModel.content[0].text, /not in the isidore model whitelist/);

  const emptyModel = await registered.execute(
    "call-8",
    { agent: "scout", task: "x", model: "  " },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(emptyModel.isError, true);
  assert.match(emptyModel.content[0].text, /must be a non-empty model/);
});

test("browser_extension enablement is per conversation, inherited by follow-ups, and admin-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  try {
    const root = await makeTask(app, "start browser");
    const other = await makeTask(app, "other browser");
    const taskToken = tokens.issue(root);
    const hasBrowserExtension = (task: any): boolean =>
      workerRequest(task).tools.some((tool: any) => tool.manifest.id === "builtin:browser_extension");

    assert.deepEqual(root.extensions, []);
    assert.ok(!hasBrowserExtension(root));

    // Task tokens cannot toggle the optional extension for their conversation.
    for (const action of ["enable", "disable"]) {
      const res = await app.inject({
        method: "POST",
        url: `/api/tasks/${root.id}/extensions/browser_extension/${action}`,
        headers: bearer(taskToken),
      });
      assert.equal(res.statusCode, 401);
    }

    const enabled = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/extensions/browser_extension/enable`,
      headers: adminAuth,
    });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().extension.enabled, true);

    const inherited = await followup(app, root.id, "next turn");
    assert.deepEqual(inherited.extensions, ["browser_extension"]);
    assert.ok(hasBrowserExtension(inherited));
    assert.ok(!hasBrowserExtension(other));

    const disabled = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/extensions/browser_extension/disable`,
      headers: adminAuth,
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().extension.enabled, false);
    const off = await followup(app, inherited.id, "after disable");
    assert.deepEqual(off.extensions, []);
    assert.ok(!hasBrowserExtension(off));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
