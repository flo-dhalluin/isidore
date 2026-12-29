/**
 * Task-category profile editor API: /api/categories/config is ADMIN-ONLY on
 * every route, saves validate through parseCategoriesConfig and persist a
 * 0600 override, edits apply LIVE (read routes + next spawn) without a
 * restart, expected_revision guards concurrent editors, reset reverts to the
 * bundled config, and every mutation is audited.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCategoriesConfig, type CategoriesConfig } from "../src/categories.ts";
import { CollectionRegistry } from "../src/collections.ts";
import { categoriesOverridePath, tasksDir, toolsDir, type Settings } from "../src/config.ts";
import { MODEL_WHITELIST } from "../src/models.ts";
import type { ClassifierFn } from "../src/runner.ts";
import { createApp } from "../src/server.ts";
import { createTask } from "../src/store.ts";
import { ToolRegistry, type ToolInput } from "../src/tools.ts";

const ADMIN = "test-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
  // Dump the WorkerRequest so tests can verify the live spawn effect.
  writeFileSync(workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  return {
    stateDir: join(dir, "state"),
    host: "127.0.0.1",
    port: 8920,
    token: ADMIN,
    model: MODEL_WHITELIST[0],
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

function bundledConfig(): CategoriesConfig {
  return parseCategoriesConfig({
    version: 1,
    default_category: "general",
    classifier: { model: MODEL_WHITELIST[1] },
    categories: [
      {
        id: "general",
        description: "General tasks.",
        model: MODEL_WHITELIST[0],
        thinking_level: "medium",
        prompt_append: "Bundled prompt.",
        tools: { allow: "*" },
      },
    ],
  });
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

const classifier: ClassifierFn = async () => ({ category: "general", confidence: 0.9, source: "classifier" });

test("GET /api/categories/config is admin-only and returns the full editor payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    settings.categories = bundledConfig();
    const { app, tokens } = await createApp(settings, { classifier });
    const taskToken = tokens.issue(createTask("task token"));

    assert.equal((await app.inject({ method: "GET", url: "/api/categories/config" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/api/categories/config", headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "PUT", url: "/api/categories/config", headers: bearer(taskToken), payload: { config: {} } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/categories/config/reset", headers: bearer(taskToken) })).statusCode, 401);

    const response = await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth });
    assert.equal(response.statusCode, 200);
    const payload = response.json();
    assert.equal(payload.enabled, true);
    assert.equal(payload.overridden, false);
    assert.match(payload.revision, /^[0-9a-f]{64}$/);
    assert.equal(payload.config.categories[0].prompt_append, "Bundled prompt.", "full config incl. prompt_append");
    assert.deepEqual(payload.models, [...MODEL_WHITELIST]);
    assert.ok(payload.decision_models.length > 0);
    assert.deepEqual(payload.thinking_levels, ["off", "minimal", "low", "medium", "high", "xhigh"]);
    assert.equal(payload.file, categoriesOverridePath(settings));
    // Tool options: loopback builtins exist (port given), incl. the always-on
    // worker extensions; approvals is always selectable.
    const selectors = payload.tool_options.map((option: any) => option.selector);
    for (const expected of ["tools", "files", "approvals", "codemode", "tool_search", "mcp", "subagent"]) {
      assert.ok(selectors.includes(expected), `tool option ${expected}`);
    }
    const subagent = payload.tool_options.find((option: any) => option.selector === "subagent");
    assert.equal(subagent.source, "optional-extension");
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool options include dynamic global tools and collections as group selectors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    settings.categories = bundledConfig();
    // Seed a human-authored global tool + a collection BEFORE createApp (the
    // app's registry loads the same on-disk state).
    const seed = new ToolRegistry(toolsDir(settings), {});
    const input = (name: string): ToolInput => ({
      name,
      kind: "command",
      description: `dynamic ${name}`,
      input_schema: { type: "object", properties: {} },
      command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" } },
    });
    const member = seed.create(input("dynamic_lookup"), { scope: "global", rootId: null, taskId: null, origin: "human" });
    const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
    collections.create(
      { name: "research_set", description: "Dynamic research tools." },
      { scope: "global", rootId: null, taskId: null, origin: "human" },
      { toolIds: [member.id] },
    );
    const { app } = await createApp(settings, { classifier });
    const payload = (await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json();
    const tool = payload.tool_options.find((option: any) => option.selector === "dynamic_lookup");
    assert.equal(tool.source, "global");
    const collection = payload.tool_options.find((option: any) => option.selector === "collection:research_set");
    assert.equal(collection.source, "collection");
    assert.deepEqual(collection.members, ["dynamic_lookup"]);
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PUT saves live: read routes and the next spawn see the edit; override persists across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    settings.categories = bundledConfig();
    const { app } = await createApp(settings, { classifier });

    const edited = JSON.parse(JSON.stringify(bundledConfig()));
    edited.default_category = "research";
    edited.categories[0].prompt_append = "Edited prompt.";
    edited.categories.push({
      id: "research",
      description: "Deep research.",
      model: MODEL_WHITELIST[2],
      thinking_level: "high",
      prompt_append: "Cite sources.",
      tools: { allow: ["files", "collection:research_set"], deny: ["browser"] },
    });
    const revision = (await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json().revision;
    const saved = await app.inject({
      method: "PUT",
      url: "/api/categories/config",
      headers: adminAuth,
      payload: { config: edited, expected_revision: revision },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().config.default_category, "research");
    assert.equal(saved.json().overridden, true);
    assert.notEqual(saved.json().revision, revision);

    // Read routes reflect the edit without a restart.
    const listing = (await app.inject({ method: "GET", url: "/api/categories", headers: adminAuth })).json();
    assert.equal(listing.default_category, "research");
    assert.deepEqual(listing.categories.map((category: any) => category.id), ["general", "research"]);
    const info = (await app.inject({ method: "GET", url: "/api/info", headers: adminAuth })).json();
    assert.equal(info.default_category, "research");
    assert.equal(info.categories.length, 2);

    // The override file is 0600 and audit recorded the human edit.
    const file = categoriesOverridePath(settings);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const audit = readFileSync(join(settings.stateDir, "audit.jsonl"), "utf8");
    assert.match(audit, /"kind":"categories_update"/);

    // The NEXT spawn uses the edited profile: model, thinking level, prompt
    // addendum and the shrink-only tool filter (collection selector matches
    // nothing here, so only files + approvals survive).
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "research this", category: "research" } });
    assert.equal(created.statusCode, 202);
    const task = await waitForTerminal(app, created.json().id);
    assert.equal(task.category, "research");
    const request = JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));
    assert.equal(request.model, MODEL_WHITELIST[2]);
    assert.equal(request.thinkingLevel, "high");
    assert.deepEqual(request.appendSystemPrompt, ["Cite sources."]);
    const names = request.tools.map((tool: any) => tool.manifest.name).sort();
    assert.deepEqual(names, ["approvals", "files"]);

    // A fresh app (service restart) loads the override, not the bundled file.
    const restarted = await createApp(settings, { classifier });
    const after = (await restarted.app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json();
    assert.equal(after.config.default_category, "research");
    assert.equal(after.overridden, true);
    assert.equal(after.bundled_config.default_category, "general");
    await restarted.app.close();
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PUT validation failures and stale revisions change nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    settings.categories = bundledConfig();
    const { app } = await createApp(settings, { classifier });
    const before = (await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json();

    // Missing config field.
    assert.equal((await app.inject({ method: "PUT", url: "/api/categories/config", headers: adminAuth, payload: {} })).statusCode, 400);
    // Invalid model: rejected with the parser's message, nothing persisted.
    const invalid = JSON.parse(JSON.stringify(bundledConfig()));
    invalid.categories[0].model = "not-a-model";
    const refused = await app.inject({ method: "PUT", url: "/api/categories/config", headers: adminAuth, payload: { config: invalid } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /not in the built-in model whitelist/);
    assert.equal(existsSync(categoriesOverridePath(settings)), false);
    // Deleting the default category is refused by the shared validation.
    const noDefault = JSON.parse(JSON.stringify(bundledConfig()));
    noDefault.categories = [];
    assert.equal((await app.inject({ method: "PUT", url: "/api/categories/config", headers: adminAuth, payload: { config: noDefault } })).statusCode, 400);
    // Stale expected_revision: 409, config untouched.
    const stale = await app.inject({
      method: "PUT",
      url: "/api/categories/config",
      headers: adminAuth,
      payload: { config: bundledConfig(), expected_revision: "0".repeat(64) },
    });
    assert.equal(stale.statusCode, 409);
    const after = (await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json();
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.config, before.config);
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reset reverts to the bundled config and is audited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    settings.categories = bundledConfig();
    const { app } = await createApp(settings, { classifier });
    const edited = JSON.parse(JSON.stringify(bundledConfig()));
    edited.categories[0].prompt_append = "Edited.";
    assert.equal((await app.inject({ method: "PUT", url: "/api/categories/config", headers: adminAuth, payload: { config: edited } })).statusCode, 200);
    assert.equal(existsSync(categoriesOverridePath(settings)), true);

    const reset = await app.inject({ method: "POST", url: "/api/categories/config/reset", headers: adminAuth });
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.json().overridden, false);
    assert.equal(reset.json().config.categories[0].prompt_append, "Bundled prompt.");
    assert.equal(existsSync(categoriesOverridePath(settings)), false);
    const listing = (await app.inject({ method: "GET", url: "/api/categories", headers: adminAuth })).json();
    assert.equal(listing.default_category, "general");
    assert.match(readFileSync(join(settings.stateDir, "audit.jsonl"), "utf8"), /"kind":"categories_reset"/);
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a disabled store can be enabled from the editor and a saved config survives without bundled config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    // No bundled config: categories start disabled.
    const { app } = await createApp(settings, { classifier });
    const initial = (await app.inject({ method: "GET", url: "/api/categories/config", headers: adminAuth })).json();
    assert.equal(initial.enabled, false);
    assert.equal(initial.config, null);
    assert.equal(initial.revision, null);
    // expected_revision null matches the disabled state.
    const created = await app.inject({
      method: "PUT",
      url: "/api/categories/config",
      headers: adminAuth,
      payload: { config: bundledConfig(), expected_revision: null },
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json().enabled, true);
    const info = (await app.inject({ method: "GET", url: "/api/info", headers: adminAuth })).json();
    assert.equal(info.categories_enabled, true);
    // Reset with no bundled config disables categories again.
    const reset = await app.inject({ method: "POST", url: "/api/categories/config/reset", headers: adminAuth });
    assert.equal(reset.json().enabled, false);
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the /categories page is admin-only and renders the editor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catapi-"));
  try {
    const settings = settingsFor(dir);
    const { app, tokens } = await createApp(settings, { classifier });
    const taskToken = tokens.issue(createTask("page token"));
    assert.equal((await app.inject({ method: "GET", url: "/categories" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/categories", headers: bearer(taskToken) })).statusCode, 401);
    const page = await app.inject({ method: "GET", url: "/categories", headers: adminAuth });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /task category profiles/);
    assert.match(page.body, /prompt addendum/);
    assert.ok(!page.body.includes(ADMIN), "the admin token is never injected into the page");
    await app.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
