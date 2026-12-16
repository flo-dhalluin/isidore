/**
 * Optional built-in Pi extensions (subagent): disabled by default, human
 * toggled through the web UI/API, persisted across restarts, composed into
 * workers only when enabled, and the extension registers its `subagent` tool.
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

async function makeTask(app: App, prompt: string): Promise<any> {
  const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt } });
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

test("subagent is optional and disabled by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  try {
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const extensions = registry.listOptionalExtensions();
    assert.equal(extensions.length, OPTIONAL_EXTENSIONS.length);
    const subagent = extensions.find((extension) => extension.name === "subagent");
    assert.ok(subagent);
    assert.equal(subagent.enabled, false);
    assert.equal(subagent.default_enabled, false);
    assert.equal(subagent.tool, "subagent");
    // Disabled by default: no manifest in composed builtins or resolved tools.
    assert.ok(!builtinManifests({}).some((manifest) => manifest.id === "builtin:subagent"));
    assert.ok(!registry.resolveFor({ rootId: "t_a", taskId: "t_a-1" }).some((tool) => tool.manifest.id === "builtin:subagent"));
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

test("enabling subagent persists and composes builtin:subagent for new workers only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  try {
    const before = await makeTask(app, "before");
    assert.ok(!workerRequest(before).tools.some((tool: any) => tool.manifest.id === "builtin:subagent"));

    const listed = await app.inject({ method: "GET", url: "/api/extensions", headers: adminAuth });
    assert.equal(listed.statusCode, 200);
    const subagent = listed.json().extensions.find((extension: any) => extension.name === "subagent");
    assert.equal(subagent.enabled, false);

    const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.equal(info.json().extensions.subagent, false);

    // Admin-only: no token and task tokens are rejected.
    assert.equal((await app.inject({ method: "GET", url: "/api/extensions" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/extensions/subagent/enable" })).statusCode, 401);
    const taskToken = tokens.issue(before);
    assert.equal((await app.inject({ method: "GET", url: "/api/extensions", headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/extensions/subagent/enable", headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/extensions/nope/enable", headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/api/extensions/subagent/disable", headers: adminAuth })).statusCode, 409);

    const enabled = await app.inject({ method: "POST", url: "/api/extensions/subagent/enable", headers: adminAuth });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().extension.enabled, true);
    // Already enabled => 409, consistent with tool enable/disable semantics.
    assert.equal((await app.inject({ method: "POST", url: "/api/extensions/subagent/enable", headers: adminAuth })).statusCode, 409);
    // The toggle is persisted under the service-only tool root.
    const state = JSON.parse(readFileSync(join(settings.stateDir, "tools", "extensions.json"), "utf8"));
    assert.deepEqual(state.enabled, ["subagent"]);

    const after = await makeTask(app, "after");
    const subagentEntry = workerRequest(after).tools.find((tool: any) => tool.manifest.id === "builtin:subagent");
    assert.ok(subagentEntry, "enabled subagent manifest must reach the worker");
    assert.equal(subagentEntry.manifest.kind, "extension");
    assert.equal(subagentEntry.manifest.status, "active");
    assert.equal(subagentEntry.manifest.scope, "global");
    assert.equal(subagentEntry.manifest.name, "subagent");
    assert.equal(subagentEntry.cachePath, null);

    const infoAfter = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.equal(infoAfter.json().extensions.subagent, true);

    const disabled = await app.inject({ method: "POST", url: "/api/extensions/subagent/disable", headers: adminAuth });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().extension.enabled, false);
    const off = await makeTask(app, "off");
    assert.ok(!workerRequest(off).tools.some((tool: any) => tool.manifest.id === "builtin:subagent"));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension toggle survives a ToolRegistry reload and can be cleared", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-extensions-"));
  try {
    const root = join(dir, "tools");
    const first = new ToolRegistry(root, {});
    const updated = first.setOptionalExtensionEnabled("subagent", true);
    assert.equal(updated?.enabled, true);
    assert.equal(first.isOptionalExtensionEnabled("subagent"), true);
    assert.equal(first.setOptionalExtensionEnabled("unknown", true), null);
    // New registry (service restart) reads the persisted flag.
    const reloaded = new ToolRegistry(root, {});
    assert.equal(reloaded.isOptionalExtensionEnabled("subagent"), true);
    const resolved = reloaded.resolveFor({ rootId: "t_a", taskId: "t_a-1" });
    assert.ok(resolved.some((tool) => tool.manifest.id === "builtin:subagent"));
    // Corrupt/unreadable settings fall back to disabled instead of throwing.
    writeFileSync(join(root, "extensions.json"), "{not json");
    assert.equal(new ToolRegistry(root, {}).isOptionalExtensionEnabled("subagent"), false);
  } finally {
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
