import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server.ts";
import { TOKEN_COOKIE } from "../src/auth.ts";
import type { CategoriesConfig } from "../src/categories.ts";
import type { ClassifierFn } from "../src/runner.ts";
import { tasksDir, toolCacheDir, toolsDir, uploadsDir, workspacesDir, type Settings } from "../src/config.ts";
import { MAX_FILE_BYTES, MAX_UPLOAD_BYTES } from "../src/limits.ts";
import { ModelCapabilities } from "../src/model-capabilities.ts";
import { DEFAULT_MODEL, MODEL_WHITELIST } from "../src/models.ts";
import { TaskStore, createTask, utcnow } from "../src/store.ts";
import { ToolRegistry, type ToolInput } from "../src/tools.ts";
import { uploadPath, uploadStagingDir } from "../src/uploads.ts";

const ADMIN = "test-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
  writeFileSync(workerScript, "#!/bin/sh\ncat >/dev/null\nprintf 'hello from the agent\\n'\n");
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

/** Create a task as admin and wait for it to finish; returns its public record. */
async function makeTask(app: App, prompt: string): Promise<any> {
  const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt } });
  assert.equal(created.statusCode, 202);
  return waitForTerminal(app, created.json().id);
}

test("serves the UI, API and runs a task end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app } = await createApp(settingsFor(dir));
  try {
    const index = await app.inject({ method: "GET", url: "/", headers: adminAuth });
    assert.equal(index.statusCode, 200);
    assert.match(index.body, /id="run"/);
    assert.match(index.body, /isidore/);
    // The model field is a whitelist dropdown with a free-text fallback.
    assert.match(index.body, /id="model-select"/);
    assert.match(index.body, /id="model-input"/);
    // Auto is the default model choice; an override is only sent when selected.
    assert.match(index.body, /<option value="" selected>Auto \(category\/default\)<\/option>/);
    assert.match(index.body, /if \(model\) payload\.model = model;/);
    // The index links to the tool registry page (token propagated client-side).
    assert.match(index.body, /id="tools-link" href="\/tools"/);
    // Artifacts published with send_file are surfaced in the task list.
    assert.match(index.body, /fileCount/);
    // Image upload UI controls are wired up in index.html.
    assert.match(index.body, /id="attach-btn"/);
    assert.match(index.body, /vision_models/);
    // Optional extensions are chosen per task on the new-task form.
    assert.match(index.body, /id="ext-options"/);
    assert.match(index.body, /optional_extensions/);
    // The approval Deny button has a matching danger style.
    assert.match(index.body, /button\.danger \{ background: transparent; color: #c53030;/);
    // The logo doubles as the favicon; the asset is public (no token needed).
    assert.match(index.body, /<link rel="icon" type="image\/svg\+xml" href="\/loutre-tete.svg">/);
    assert.match(index.body, /<img class="logo" src="\/loutre-tete.svg"/);
    const logo = await app.inject({ method: "GET", url: "/loutre-tete.svg" });
    assert.equal(logo.statusCode, 200);
    assert.match(String(logo.headers["content-type"]), /image\/svg\+xml/);
    assert.match(logo.body, /<svg/);
    // The PNG and JPEG versions are served too, for the bot logo/avatar.
    const logoPng = await app.inject({ method: "GET", url: "/loutre-tete.png" });
    assert.equal(logoPng.statusCode, 200);
    assert.match(String(logoPng.headers["content-type"]), /image\/png/);
    assert.match(logoPng.rawPayload.toString("latin1"), /^\x89PNG/);
    const logoJpg = await app.inject({ method: "GET", url: "/loutre-tete.jpg" });
    assert.equal(logoJpg.statusCode, 200);
    assert.match(String(logoJpg.headers["content-type"]), /image\/jpeg/);
    assert.match(logoJpg.rawPayload.toString("latin1"), /^\xff\xd8\xff/);

    const taskPage = await app.inject({ method: "GET", url: "/tasks/t_abc", headers: adminAuth });
    assert.equal(taskPage.statusCode, 200);
    assert.match(taskPage.body, /id="ask"/);
    assert.match(taskPage.body, /id="model-select"/);
    assert.match(taskPage.body, /<option value="" selected>Auto \/ inherit<\/option>/);
    assert.match(taskPage.body, /if \(model\) payload\.model = model;/);
    // Auto-selected category badges include the model resolved for each turn.
    assert.match(taskPage.body, /task\.category_source !== "user" && task\.effective_model/);
    assert.match(taskPage.body, /t\.effective_model \|\| ""/);
    // The task page renders the download links for published artifacts.
    assert.match(taskPage.body, /artifactList/);
    // The task page renders uploaded image thumbnails and attach controls.
    assert.match(taskPage.body, /uploadList/);
    assert.match(taskPage.body, /id="attach-btn"/);
    // Optional extensions are toggled per conversation on the task page.
    assert.match(taskPage.body, /id="ext-options"/);
    assert.match(taskPage.body, /\/extensions/);

    const toolsPage = await app.inject({ method: "GET", url: "/tools", headers: adminAuth });
    assert.equal(toolsPage.statusCode, 200);
    assert.match(toolsPage.body, /id="tools"/);
    assert.match(toolsPage.body, /tool registry/);
    assert.match(toolsPage.body, /\/api\/tools/);
    // Optional extensions are per task/conversation, not global on /tools.
    assert.doesNotMatch(toolsPage.body, /id="extensions-panel"/);
    // Like the other UI pages, no server-side data (token) is injected.
    assert.ok(!toolsPage.body.includes(ADMIN));

    const health = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().ok, true);

    const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.equal(info.statusCode, 200);
    assert.equal(info.json().scheduler, false);
    assert.equal(info.json().telegram_mode, null);

    const webhook = await app.inject({ method: "POST", url: "/telegram/webhook", payload: {} });
    assert.equal(webhook.statusCode, 404);
    assert.equal(info.json().max_workers, 2);

    const empty = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "" } });
    assert.equal(empty.statusCode, 400);

    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "say hello" },
    });
    assert.equal(created.statusCode, 202);
    const task = created.json();
    assert.equal(task.status, "queued");
    assert.equal(task.done, false);

    const finished = await waitForTerminal(app, task.id);
    assert.equal(finished.status, "succeeded");
    assert.match(finished.output, /hello from the agent/);

    const list = await app.inject({ method: "GET", url: "/api/tasks?limit=50", headers: adminAuth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().length, 1);

    const thread = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/thread`, headers: adminAuth });
    assert.equal(thread.statusCode, 200);
    assert.equal(thread.json().id, task.id);
    assert.equal(thread.json().running, false);
    assert.equal(thread.json().turns.length, 1);

    const followup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "again" },
    });
    assert.equal(followup.statusCode, 202);
    const followTask = followup.json();
    assert.equal(followTask.thread_id, task.id);
    await waitForTerminal(app, followTask.id);

    const thread2 = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/thread`, headers: adminAuth });
    assert.equal(thread2.json().turns.length, 2);

    const deleted = await app.inject({ method: "DELETE", url: `/api/tasks/${task.id}`, headers: adminAuth });
    assert.equal(deleted.statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: "/api/tasks", headers: adminAuth })).json().length, 0);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no token => 401 on every authenticated surface", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app } = await createApp(settingsFor(dir));
  try {
    for (const [method, url] of [
      ["GET", "/api/info"],
      ["GET", "/api/tasks"],
      ["GET", "/api/tasks/t_x/artifacts/a_x"],
      ["POST", "/api/tasks"],
      ["GET", "/api/auth/whoami"],
      ["GET", "/"],
      ["GET", "/tasks/t_abc"],
      ["GET", "/tools"],
      ["GET", "/api/tools"],
      ["GET", "/api/tasks/t_x/extensions"],
      ["POST", "/api/tasks/t_x/extensions/subagent/enable"],
    ] as const) {
      const response = await app.inject({ method, url, payload: method === "POST" ? { prompt: "x" } : undefined });
      assert.equal(response.statusCode, 401, `${method} ${url}`);
    }
    // healthz stays open.
    assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin token via Bearer and ?token=; ?token= is admin-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    assert.equal((await app.inject({ method: "GET", url: "/api/info", headers: adminAuth })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/info?token=${ADMIN}` })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/info?token=wrong` })).statusCode, 401);

    const task = await makeTask(app, "a");
    const taskToken = tokens.issue(task);
    // A task token works as a Bearer...
    assert.equal((await app.inject({ method: "GET", url: "/api/info", headers: bearer(taskToken) })).statusCode, 200);
    // ...but NOT via ?token= (admin-only), and never opens the UI.
    assert.equal((await app.inject({ method: "GET", url: `/api/info?token=${taskToken}` })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/", headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `/tasks/${task.id}`, headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/tools", headers: bearer(taskToken) })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `/tools?token=${taskToken}` })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `/?token=${ADMIN}` })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/tools?token=${ADMIN}` })).statusCode, 200);

    // The client-side session cookie (set by the UI on first load) authenticates
    // subsequent requests without the token in the URL; it is admin-only.
    const cookie = { cookie: `${TOKEN_COOKIE}=${encodeURIComponent(ADMIN)}` };
    assert.equal((await app.inject({ method: "GET", url: "/api/info", headers: cookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/", headers: cookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/tasks/${task.id}`, headers: cookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/tools", headers: cookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/api/info", headers: { cookie: `${TOKEN_COOKIE}=wrong` } })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/api/info", headers: { cookie: `${TOKEN_COOKIE}=${encodeURIComponent(taskToken)}` } })).statusCode, 401);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("whoami reports task scope, admin, or 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const task = await makeTask(app, "a");
    const taskToken = tokens.issue(task);

    const scope = await app.inject({ method: "GET", url: "/api/auth/whoami", headers: bearer(taskToken) });
    assert.equal(scope.statusCode, 200);
    assert.deepEqual(scope.json(), { task_id: task.id, root_id: task.id, origin: "web" });

    const admin = await app.inject({ method: "GET", url: "/api/auth/whoami", headers: adminAuth });
    assert.deepEqual(admin.json(), { admin: true });

    assert.equal((await app.inject({ method: "GET", url: "/api/auth/whoami" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/api/auth/whoami", headers: bearer("bogus") })).statusCode, 401);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task token sees only its own conversation; cross-conversation => 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const taskA = await makeTask(app, "conversation A");
    const taskB = await makeTask(app, "conversation B");
    const tokenA = tokens.issue(taskA);

    const list = await app.inject({ method: "GET", url: "/api/tasks", headers: bearer(tokenA) });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().map((t: any) => t.id), [taskA.id]);
    // Admin still sees both.
    assert.equal((await app.inject({ method: "GET", url: "/api/tasks", headers: adminAuth })).json().length, 2);

    // Own conversation is readable.
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${taskA.id}`, headers: bearer(tokenA) })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${taskA.id}/thread`, headers: bearer(tokenA) })).statusCode, 200);

    // Every cross-conversation surface is a 404 (no existence leak).
    for (const [method, url, payload] of [
      ["GET", `/api/tasks/${taskB.id}`, undefined],
      ["GET", `/api/tasks/${taskB.id}/thread`, undefined],
      ["POST", `/api/tasks/${taskB.id}/cancel`, undefined],
      ["POST", `/api/tasks/${taskB.id}/interrupt`, undefined],
      ["DELETE", `/api/tasks/${taskB.id}`, undefined],
      ["POST", `/api/tasks/${taskB.id}/followup`, { prompt: "x" }],
    ] as const) {
      const response = await app.inject({ method, url, headers: bearer(tokenA), payload });
      assert.equal(response.statusCode, 404, `${method} ${url}`);
    }
    // B is untouched.
    assert.equal((await app.inject({ method: "GET", url: `/api/tasks/${taskB.id}`, headers: adminAuth })).statusCode, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task-token POST /api/tasks derives parent/thread/origin and ignores body overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const taskA = await makeTask(app, "root");
    const tokenA = tokens.issue(taskA);
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(tokenA),
      payload: { prompt: "child", origin: "evil", schedule_id: "s_evil", parent_id: "t_evil", thread_id: "t_evil" },
    });
    assert.equal(created.statusCode, 202);
    const child = created.json();
    assert.equal(child.parent_id, taskA.id);
    assert.equal(child.thread_id, taskA.id);
    assert.equal(child.origin, "web");
    assert.equal(child.schedule_id, null);
    await waitForTerminal(app, child.id);
    // The child shares A's conversation, so A's token sees both turns.
    const thread = await app.inject({ method: "GET", url: `/api/tasks/${taskA.id}/thread`, headers: bearer(tokenA) });
    assert.equal(thread.json().turns.length, 2);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("own-conversation DELETE keeps the running-turn 409 guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  // A worker that stays alive until cancelled, so a turn is running.
  writeFileSync(settings.workerScript, "#!/bin/sh\ncat >/dev/null\nsleep 30\n");
  const { app, tokens } = await createApp(settings);
  try {
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "slow" } });
    const task = created.json();
    const token = tokens.issue(task);
    // Wait until it is running.
    for (let i = 0; i < 100; i++) {
      const got = await app.inject({ method: "GET", url: `/api/tasks/${task.id}`, headers: adminAuth });
      if (got.json().status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const deleted = await app.inject({ method: "DELETE", url: `/api/tasks/${task.id}`, headers: bearer(token) });
    assert.equal(deleted.statusCode, 409);
    // Cancelling own conversation works.
    const cancelled = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel`, headers: bearer(token) });
    assert.equal(cancelled.statusCode, 200);
    await waitForTerminal(app, task.id);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a conversation cascades its registry tools and tool-cache dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  // Seed a finished conversation and its tools BEFORE createApp so the app's
  // registry loads them (mirrors tools authored while the conversation lived).
  const store = new TaskStore(tasksDir(settings), settings.maxOutput);
  const seeded = createTask("seed", { id: "t_cascade" });
  seeded.status = "succeeded";
  seeded.finished_at = utcnow();
  store.add(seeded);
  const input = (name: string): ToolInput => ({
    name,
    kind: "command",
    description: `cascade ${name}`,
    input_schema: { type: "object", properties: {} },
    command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" } },
  });
  const registry = new ToolRegistry(toolsDir(settings), {});
  const mine = registry.create(input("convtool"), { scope: "conversation", rootId: "t_cascade", taskId: "t_cascade", origin: "task" });
  const mineTask = registry.create(input("tasktool"), { scope: "task", rootId: "t_cascade", taskId: "t_cascade-2", origin: "task" });
  const other = registry.create(input("othertool"), { scope: "conversation", rootId: "t_other", taskId: "t_other", origin: "task" });
  // The runner's spawn-time cache copies for the conversation.
  const cacheDir = join(toolCacheDir(settings), "t_cascade", mine.id, "1");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "run.sh"), "#!/bin/sh\necho hi\n");
  // A CHILD conversation holds pinned cache copies of the parent's tools
  // under its own root (inherited_tools at spawn)…
  for (const id of [mine.id, mineTask.id]) {
    const childCopy = join(toolCacheDir(settings), "t_child", id, "1");
    mkdirSync(childCopy, { recursive: true });
    writeFileSync(join(childCopy, "run.sh"), "#!/bin/sh\necho hi\n");
  }
  // …while another conversation's OWN tool cache must survive the delete.
  const otherCopy = join(toolCacheDir(settings), "t_other", other.id, "1");
  mkdirSync(otherCopy, { recursive: true });
  writeFileSync(join(otherCopy, "run.sh"), "#!/bin/sh\necho hi\n");
  const { app } = await createApp(settings);
  try {
    const deleted = await app.inject({ method: "DELETE", url: "/api/tasks/t_cascade", headers: adminAuth });
    assert.equal(deleted.statusCode, 204);
    // Registry records (index + version dirs) are gone for BOTH owned scopes…
    assert.ok(!existsSync(join(toolsDir(settings), mine.id)));
    assert.ok(!existsSync(join(toolsDir(settings), mineTask.id)));
    // …and so is the conversation's tool-cache dir.
    assert.ok(!existsSync(join(toolCacheDir(settings), "t_cascade")));
    // The child's PINNED cache copies of the deleted tools are swept too…
    assert.ok(!existsSync(join(toolCacheDir(settings), "t_child", mine.id)));
    assert.ok(!existsSync(join(toolCacheDir(settings), "t_child", mineTask.id)));
    // …but other conversations' own tools and cache copies are untouched.
    assert.ok(existsSync(join(otherCopy, "run.sh")));
    // A fresh registry no longer resolves the deleted conversation's tools.
    const fresh = new ToolRegistry(toolsDir(settings), {});
    assert.equal(fresh.get(mine.id), undefined);
    assert.equal(fresh.get(mineTask.id), undefined);
    // Other conversations are untouched.
    assert.ok(existsSync(join(toolsDir(settings), other.id, "index.json")));
    assert.ok(fresh.get(other.id));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy sends the conversation header for task tokens only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = "sched-admin";
  const { app, tokens } = await createApp(settings);

  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url: String(url), method, headers: init.headers ?? {}, body: init.body });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "POST") {
      return new Response(JSON.stringify({ id: "s_new", prompt: "p" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ schedules: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const taskA = await makeTask(app, "a");
    const tokenA = tokens.issue(taskA);

    await app.inject({ method: "GET", url: "/api/schedules", headers: bearer(tokenA) });
    await app.inject({ method: "POST", url: "/api/schedules", headers: bearer(tokenA), payload: { prompt: "p", at: "+1h" } });
    await app.inject({ method: "DELETE", url: "/api/schedules/s_new", headers: bearer(tokenA) });
    await app.inject({ method: "GET", url: "/api/schedules", headers: adminAuth });

    assert.equal(calls.length, 4);
    for (const call of calls.slice(0, 3)) {
      assert.equal(call.headers.authorization, "Bearer sched-admin");
      assert.equal(call.headers["x-isidore-conversation-id"], taskA.id, `${call.method} carries conversation`);
    }
    // Plain admin: admin Bearer, no conversation header.
    assert.equal(calls[3].headers.authorization, "Bearer sched-admin");
    assert.equal(calls[3].headers["x-isidore-conversation-id"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy forwards a telegram task's origin as reply_to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = "sched-admin";
  const { app, tokens } = await createApp(settings);

  const bodies: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any = {}) => {
    if ((init.method ?? "GET") === "POST") bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "s_new", prompt: "p" }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    // A Telegram-originated task, as the bot creates them.
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "tg", origin: "telegram:42" },
    });
    const tgTask = await waitForTerminal(app, created.json().id);
    const tgToken = tokens.issue(tgTask);
    await app.inject({ method: "POST", url: "/api/schedules", headers: bearer(tgToken), payload: { prompt: "p", at: "+1h" } });
    assert.equal(bodies[0].reply_to, "telegram:42");

    // A plain admin request has no task origin, so no reply_to is forwarded.
    await app.inject({ method: "POST", url: "/api/schedules", headers: adminAuth, payload: { prompt: "p", at: "+1h" } });
    assert.equal(bodies[1].reply_to, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy validates and forwards categories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = "sched-admin";
  settings.categories = serverCategories();
  const { app } = await createApp(settings);

  const bodies: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any = {}) => {
    if ((init.method ?? "GET") === "POST") bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "s_new", prompt: "p" }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const valid = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "p", at: "+1h", category: "question" },
    });
    assert.equal(valid.statusCode, 201);
    assert.equal(bodies[0].category, "question");

    const omitted = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "q", at: "+1h" },
    });
    assert.equal(omitted.statusCode, 201);
    assert.equal(bodies[1].category, undefined);

    const sentBeforeErrors = bodies.length;
    const unknown = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "p", at: "+1h", category: "ghost" },
    });
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.json().error, /unknown category: ghost/);

    const nonString = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "p", at: "+1h", category: 42 },
    });
    assert.equal(nonString.statusCode, 400);
    assert.match(nonString.json().error, /category must be a string/);
    assert.equal(bodies.length, sentBeforeErrors);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy rejects a category when categories are disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = "sched-admin";
  const { app } = await createApp(settings);

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ id: "s_new", prompt: "p" }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const disabled = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "p", at: "+1h", category: "question" },
    });
    assert.equal(disabled.statusCode, 400);
    assert.match(disabled.json().error, /categories are disabled/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy reads the scheduler token file when no env token is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = null;
  settings.schedulerTokenFile = join(dir, "scheduler-token");
  writeFileSync(settings.schedulerTokenFile, "generated-sched-token\n");
  const { app } = await createApp(settings);

  const calls: { headers: Record<string, string> }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any = {}) => {
    calls.push({ headers: init.headers ?? {} });
    return new Response(JSON.stringify({ schedules: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const response = await app.inject({ method: "GET", url: "/api/schedules", headers: adminAuth });
    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, "Bearer generated-sched-token");
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin POST conversation_id pins inherited_tools and spawns a NEW root with its own workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  // The worker dumps its stdin request so we can verify the composed tools.
  writeFileSync(settings.workerScript, "#!/bin/sh\ncat > request.json\nprintf 'child done\\n'\n");
  const { app, tokens } = await createApp(settings);
  try {
    const parent = await makeTask(app, "parent conversation");
    const tokenParent = tokens.issue(parent);
    // Author a tool in the parent conversation through the tools MCP.
    const created = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(tokenParent),
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "tool_create",
          arguments: {
            name: "heirloom",
            kind: "command",
            description: "inherited tool",
            input_schema: { type: "object", properties: {} },
            argv: ["echo", "hi"],
            files: { "run.sh": "#!/bin/sh\necho hi\n" },
          },
        },
      },
    });
    assert.equal(created.statusCode, 200);
    const manifest = created.json().result.structuredContent.manifest;
    // Move the tool to version 2: the child must pin the CURRENT version at spawn.
    const updated = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(tokenParent),
      payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tool_update", arguments: { id: manifest.id, description: "v2" } } },
    });
    assert.equal(updated.json().result.structuredContent.manifest.version, 2);

    const spawned = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "child of the conversation", conversation_id: parent.id, origin: "scheduler", schedule_id: "s_1" },
    });
    assert.equal(spawned.statusCode, 202);
    const child = spawned.json();
    // Lineage fields are pinned at spawn; the child is a NEW root.
    assert.equal(child.inherited_from, parent.id);
    assert.deepEqual(child.inherited_tools, [{ id: manifest.id, version: 2 }]);
    assert.equal(child.parent_id, null);
    assert.equal(child.thread_id, null);
    assert.equal(child.origin, "scheduler");
    assert.equal(child.schedule_id, "s_1");
    const finished = await waitForTerminal(app, child.id);
    // Own workspace under its OWN root id, not the parent's.
    assert.equal(finished.workspace, join(workspacesDir(settings), child.id));
    assert.notEqual(finished.workspace, join(workspacesDir(settings), parent.id));
    // The worker request carried the pinned tool with a cache copy under the
    // CHILD's root (resolveFor honors Task.inherited_tools).
    const request = JSON.parse(readFileSync(join(finished.workspace, "request.json"), "utf8"));
    const pinned = request.tools.find((tool: { manifest: { id: string } }) => tool.manifest.id === manifest.id);
    assert.ok(pinned, "pinned inherited tool missing from the worker request");
    assert.equal(pinned.manifest.version, 2);
    assert.equal(pinned.manifest.description, "v2");
    assert.equal(pinned.cachePath, join(toolCacheDir(settings), child.id, manifest.id, "2"));
    assert.ok(existsSync(join(pinned.cachePath, "run.sh")));
    // The parent conversation is untouched: its thread still has one turn.
    const thread = await app.inject({ method: "GET", url: `/api/tasks/${parent.id}/thread`, headers: adminAuth });
    assert.equal(thread.json().turns.length, 1);

    // Unknown conversation => 404, nothing spawned.
    const unknown = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "orphan", conversation_id: "t_nope" },
    });
    assert.equal(unknown.statusCode, 404);
    // Without conversation_id the lineage fields stay null.
    const plain = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "plain" } });
    assert.equal(plain.json().inherited_from, null);
    assert.equal(plain.json().inherited_tools, null);
    await waitForTerminal(app, plain.json().id);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task-token POST /api/tasks ignores body conversation_id (no self-service lineage)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const taskA = await makeTask(app, "A");
    const taskB = await makeTask(app, "B");
    const tokenA = tokens.issue(taskA);
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(tokenA),
      payload: { prompt: "followup", conversation_id: taskB.id, inherited_from: taskB.id, inherited_tools: [{ id: "tl_evil", version: 1 }] },
    });
    assert.equal(created.statusCode, 202);
    const child = created.json();
    // Still a plain followup of A's own conversation; body lineage ignored.
    assert.equal(child.parent_id, taskA.id);
    assert.equal(child.thread_id, taskA.id);
    assert.equal(child.inherited_from, null);
    assert.equal(child.inherited_tools, null);
    await waitForTerminal(app, child.id);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createApp generates a fallback admin token when settings.token is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.token = null;
  const { app } = await createApp(settings);
  try {
    // Unauthenticated is refused even though no token was configured.
    assert.equal((await app.inject({ method: "GET", url: "/api/info" })).statusCode, 401);
    // The generated token was published to the shared file and works.
    const { readFileSync } = await import("node:fs");
    const generated = readFileSync(join(settings.stateDir, "shared", "admin-token"), "utf8").trim();
    assert.match(generated, /^[0-9a-f]{64}$/);
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/info", headers: bearer(generated) })).statusCode,
      200,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model whitelist is exposed and enforced on tasks and follow-ups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.models = ["model-a", "model-b"];
  settings.model = "model-b";
  const { app } = await createApp(settings);
  try {
    const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.deepEqual(info.json().models, ["model-a", "model-b"]);
    assert.equal(info.json().default_model, "model-b");

    const rejected = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "hi", model: "model-c" },
    });
    assert.equal(rejected.statusCode, 400);

    const automatic = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "hi" },
    });
    assert.equal(automatic.statusCode, 202);
    const automaticTask = await waitForTerminal(app, automatic.json().id);
    assert.equal(automaticTask.model, null, "omitted model must not be pinned to the server default");

    const accepted = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "hi", model: "model-a" },
    });
    assert.equal(accepted.statusCode, 202);
    const task = await waitForTerminal(app, accepted.json().id);
    assert.equal(task.model, "model-a");

    const followup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "again", model: "model-c" },
    });
    assert.equal(followup.statusCode, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules proxy rejects a model outside the whitelist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.schedulerUrl = "http://scheduler.test";
  settings.schedulerToken = "sched-admin";
  settings.models = ["model-a"];
  const { app } = await createApp(settings);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: adminAuth,
      payload: { prompt: "hi", every: "1h", model: "model-b" },
    });
    assert.equal(response.statusCode, 400);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

function mockedCapabilities(entries: Array<{ id: string; modalities: string[] }> | "fail"): ModelCapabilities {
  return new ModelCapabilities({
    retryCooldownMs: 0,
    fetchFn: (async () => {
      if (entries === "fail") return new Response("down", { status: 503 });
      return new Response(
        JSON.stringify({
          data: entries.map((e) => ({ id: e.id, architecture: { input_modalities: e.modalities } })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
}

test("image uploads: auth, validation, vision gating, serving headers, scoping, and delete cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.models = ["openrouter/vision/m", "openrouter/text/m", "openrouter/unknown/m"];
  settings.model = "openrouter/vision/m";
  writeFileSync(settings.workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");

  const caps = mockedCapabilities([
    { id: "vision/m", modalities: ["text", "image"] },
    { id: "text/m", modalities: ["text"] },
  ]);
  await caps.refresh();

  const { app, tokens } = await createApp(settings, { capabilities: caps });
  try {
    // 1. /api/info exposes vision_models (additive).
    const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
    assert.equal(info.statusCode, 200);
    assert.deepEqual(info.json().vision_models, ["openrouter/vision/m"]);

    // 2. Upload auth: no token => 401; task token => 401 (admin-only).
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/uploads",
          headers: { "content-type": "image/png" },
          payload: PNG_BYTES,
        })
      ).statusCode,
      401,
    );
    const dummy = await makeTask(app, "seed");
    const taskToken = tokens.issue(dummy);
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/uploads",
          headers: { ...bearer(taskToken), "content-type": "image/png" },
          payload: PNG_BYTES,
        })
      ).statusCode,
      401,
    );

    // 3. Oversize => 413.
    const tooBig = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_UPLOAD_BYTES + 1 - PNG_BYTES.length)]);
    const oversize = await app.inject({
      method: "POST",
      url: "/api/uploads",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: tooBig,
    });
    assert.equal(oversize.statusCode, 413);

    // 4. Disguised SVG => 400.
    const disguisedSvg = await app.inject({
      method: "POST",
      url: "/api/uploads?name=evil.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    });
    assert.equal(disguisedSvg.statusCode, 400);

    // 5. Valid upload stages file and returns Upload metadata.
    const upRes = await app.inject({
      method: "POST",
      url: "/api/uploads?name=cat.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: PNG_BYTES,
    });
    assert.equal(upRes.statusCode, 201);
    const upload = upRes.json();
    assert.match(upload.id, /^u_[0-9a-f]{12}$/);
    assert.equal(upload.name, "cat.png");
    assert.equal(upload.content_type, "image/png");
    assert.equal(upload.size, PNG_BYTES.byteLength);
    assert.ok(existsSync(join(uploadStagingDir(uploadsDir(settings)), upload.id)));

    // 6. Non-vision model => 400 (staged upload remains staged).
    const nonVision = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "look", model: "openrouter/text/m", uploads: [upload.id] },
    });
    assert.equal(nonVision.statusCode, 400);
    assert.ok(existsSync(join(uploadStagingDir(uploadsDir(settings)), upload.id)));

    // 7. Unknown model capability => 503 (fail closed).
    const unknownModel = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "look", model: "openrouter/unknown/m", uploads: [upload.id] },
    });
    assert.equal(unknownModel.statusCode, 503);

    // 8. Vision-capable model => 202, moves from staging, worker receives base64 on stdin.
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "describe", model: "openrouter/vision/m", uploads: [upload.id] },
    });
    assert.equal(created.statusCode, 202);
    const task = await waitForTerminal(app, created.json().id);
    assert.equal(task.uploads.length, 1);
    assert.equal(task.uploads[0].id, upload.id);
    assert.ok(!existsSync(join(uploadStagingDir(uploadsDir(settings)), upload.id)));
    assert.ok(existsSync(uploadPath(uploadsDir(settings), task.id, upload.id)));

    const req = JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));
    assert.deepEqual(req.images, [{ data: PNG_BYTES.toString("base64"), mimeType: "image/png" }]);

    // 9. Serving route: auth, headers, and conversation scoping.
    assert.equal(
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/uploads/${upload.id}` })).statusCode,
      401,
    );
    // Other conversation's task token gets 404.
    assert.equal(
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/uploads/${upload.id}`, headers: bearer(taskToken) }))
        .statusCode,
      404,
    );
    const served = await app.inject({
      method: "GET",
      url: `/api/tasks/${task.id}/uploads/${upload.id}`,
      headers: adminAuth,
    });
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers["content-type"], "image/png");
    assert.equal(served.headers["x-content-type-options"], "nosniff");
    assert.match(String(served.headers["content-disposition"]), /^attachment;/);
    assert.match(String(served.headers["cache-control"]), /private/);
    assert.deepEqual(served.rawPayload, PNG_BYTES);

    // 10. Followup with new upload + vision gating + cross-conversation reuse refused.
    const upRes2 = await app.inject({
      method: "POST",
      url: "/api/uploads?name=second.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: PNG_BYTES,
    });
    const upload2 = upRes2.json();

    const badFollowup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "nope", model: "openrouter/text/m", uploads: [upload2.id] },
    });
    assert.equal(badFollowup.statusCode, 400);

    // Cross-conversation upload ID refused on dummy's followup.
    const crossFollowup = await app.inject({
      method: "POST",
      url: `/api/tasks/${dummy.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "steal", model: "openrouter/vision/m", uploads: [upload.id] },
    });
    assert.equal(crossFollowup.statusCode, 400);

    const goodFollowup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "follow", uploads: [upload2.id] },
    });
    assert.equal(goodFollowup.statusCode, 202);
    const followTask = await waitForTerminal(app, goodFollowup.json().id);
    assert.equal(followTask.uploads.length, 1);
    assert.equal(followTask.uploads[0].id, upload2.id);

    // 11. Deleting the conversation deletes its uploads directory.
    const del = await app.inject({ method: "DELETE", url: `/api/tasks/${task.id}`, headers: adminAuth });
    assert.equal(del.statusCode, 204);
    assert.ok(!existsSync(join(uploadsDir(settings), task.id)));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("image uploads fail closed with 503 when OpenRouter capabilities were never fetched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  const caps = mockedCapabilities("fail");
  const { app } = await createApp(settings, { capabilities: caps });
  try {
    const upRes = await app.inject({
      method: "POST",
      url: "/api/uploads?name=cat.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: PNG_BYTES,
    });
    assert.equal(upRes.statusCode, 201);
    const upload = upRes.json();

    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "look", uploads: [upload.id] },
    });
    assert.equal(created.statusCode, 503);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Phase 3: Web UI credentials/binding + pending approvals -----------------

test("tools page exposes credential CRUD and the version-pinned binding review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app } = await createApp(settingsFor(dir));
  try {
    const page = await app.inject({ method: "GET", url: "/tools", headers: adminAuth });
    assert.equal(page.statusCode, 200);
    // Credentials CRUD surface.
    assert.match(page.body, /id="credentials"/);
    assert.match(page.body, /id="cred-form"/);
    assert.match(page.body, /\/api\/credentials/);
    assert.match(page.body, /id="cred-kind"/);
    // The binding form shows the exact source and provenance.sha256 inline.
    assert.match(page.body, /required_credentials/);
    assert.match(page.body, /provenance\.sha256/);
    assert.match(page.body, /source_sha256/);
    assert.match(page.body, /m\.command && m\.command\.files/);
    // Stale bindings are loud and link to a version diff.
    assert.match(page.body, /approved · v/);
    assert.match(page.body, /review &amp; re-bind/);
    assert.match(page.body, /data-diff/);
    assert.match(page.body, /view version diff/);
    // Resource-selection hints flag agent-chosen targets (section 1.2.3).
    assert.match(page.body, /RESOURCE_HINTS/);
    assert.match(page.body, /"repo", "org", "owner", "url", "host", "account", "project", "calendar"/);
    assert.match(page.body, /pinning it as <code>config<\/code>/);
    // A force-deleted bound credential is surfaced, not silently replaced by
    // "(choose credential)", and marked so it cannot be re-submitted.
    assert.match(page.body, /deleted \/ missing/);
    assert.match(page.body, /no longer exists/);
    assert.match(page.body, /data-orphaned/);
    // Like the other UI pages, no server-side data (token) is injected.
    assert.ok(!page.body.includes(ADMIN));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task and index pages poll pending approvals and mark agent summaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const { app } = await createApp(settingsFor(dir));
  try {
    for (const url of ["/", "/tasks/t_abc"] as const) {
      const page = await app.inject({ method: "GET", url, headers: adminAuth });
      assert.equal(page.statusCode, 200, url);
      assert.match(page.body, /id="approvals"/, url);
      assert.match(page.body, /\/api\/approvals/, url);
      assert.match(page.body, /data-approve=/, url);
      assert.match(page.body, /data-deny=/, url);
      // Agent-authored summaries must render the untrusted marker.
      assert.match(page.body, /not verified by isidore/, url);
      assert.match(page.body, /summary_source/, url);
    }
    // The task page scopes the poll to its own conversation.
    const taskPage = await app.inject({ method: "GET", url: "/tasks/t_abc", headers: adminAuth });
    assert.match(taskPage.body, /status=pending&root_id=/);
    // Issue #37: the approval strip sits at the BOTTOM of the conversation
    // view, just above the input box — after the transcript, before the
    // composer form, never on top.
    const turnsAt = taskPage.body.indexOf('id="turns"');
    const approvalsAt = taskPage.body.indexOf('id="approvals"');
    const formAt = taskPage.body.indexOf('<form id="ask">');
    assert.ok(turnsAt !== -1 && approvalsAt !== -1 && formAt !== -1);
    assert.ok(turnsAt < approvalsAt && approvalsAt < formAt, "approvals must render between the transcript and the input box");
    // The index page polls every pending approval.
    const indexPage = await app.inject({ method: "GET", url: "/", headers: adminAuth });
    assert.match(indexPage.body, /api\/approvals\?status=pending/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credential CRUD, version-pinned binding, stale detection and approval resolution flow end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  const { app, tokens } = await createApp(settings);
  try {
    // 1. Store a secret and a config value through the credentials API.
    const secret = "hunter2hunter2";
    const putSecret = await app.inject({
      method: "PUT",
      url: "/api/credentials/github_token",
      headers: adminAuth,
      payload: { value: secret, kind: "secret", description: "fine-grained PAT" },
    });
    assert.equal(putSecret.statusCode, 200, putSecret.body);
    const putConfig = await app.inject({
      method: "PUT",
      url: "/api/credentials/github_repo",
      headers: adminAuth,
      payload: { value: "acme/widgets", kind: "config" },
    });
    assert.equal(putConfig.statusCode, 200, putConfig.body);

    // 2. The list masks the secret and reports config values + bound_to.
    const list = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.body.includes(secret), false, "secret plaintext never returned to the UI");
    const byKey = Object.fromEntries(list.json().credentials.map((c: any) => [c.key, c]));
    assert.equal(byKey.github_token.kind, "secret");
    assert.equal(byKey.github_token.hasValue, true);
    assert.equal(byKey.github_token.value, undefined);
    assert.equal(byKey.github_repo.value, "acme/widgets");

    // 3. Author a command tool that requests the credential and declares an
    //    agent-selectable resource parameter ("repo").
    const task = await makeTask(app, "author a sync tool");
    const token = tokens.issue(task);
    const author = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(token),
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "tool_create",
          arguments: {
            name: "github_sync",
            kind: "command",
            description: "sync a private repo",
            input_schema: { type: "object", properties: { repo: { type: "string" }, title: { type: "string" } } },
            argv: ["echo", "{{title}}"],
            files: { "run.sh": "#!/bin/sh\necho \"$GITHUB_TOKEN\"\n" },
            required_credentials: ["GITHUB_TOKEN"],
          },
        },
      },
    });
    assert.equal(author.statusCode, 200, author.body);
    const tool = author.json().result.structuredContent.manifest;
    assert.deepEqual(tool.required_credentials, ["GITHUB_TOKEN"]);

    // The tool list (what the UI renders) carries the source and hash inline.
    const tools = await app.inject({ method: "GET", url: "/api/tools", headers: adminAuth });
    const entry = tools.json().tools.find((t: any) => t.index.id === tool.id);
    assert.ok(entry, "authored tool missing from /api/tools");
    assert.ok(entry.manifest.command.files["run.sh"]);
    assert.match(entry.manifest.provenance.sha256, /^[0-9a-f]{64}$/);

    // 4. Bind at the reviewed version (1). A moved tool must 409.
    const wrong = await app.inject({
      method: "PUT",
      url: `/api/tools/${tool.id}/credentials`,
      headers: adminAuth,
      payload: { expected_version: 2, env: { GITHUB_TOKEN: "github_token" } },
    });
    assert.equal(wrong.statusCode, 409);
    const bind = await app.inject({
      method: "PUT",
      url: `/api/tools/${tool.id}/credentials`,
      headers: adminAuth,
      payload: { expected_version: 1, env: { GITHUB_TOKEN: "github_token", GITHUB_REPO: "github_repo" }, note: "reviewed run.sh" },
    });
    assert.equal(bind.statusCode, 200, bind.body);
    const fresh = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(fresh.json().stale, false);
    assert.equal(fresh.json().binding.version, 1);
    assert.equal(fresh.json().binding.source_sha256, entry.manifest.provenance.sha256);

    // The bound credential now reports the tool in bound_to.
    const boundList = await app.inject({ method: "GET", url: "/api/credentials", headers: adminAuth });
    const tokenMeta = boundList.json().credentials.find((c: any) => c.key === "github_token");
    assert.ok(tokenMeta.bound_to.some((b: any) => b.tool_id === tool.id && b.version === 1));

    // 5. The agent publishes v2: the binding is orphaned, not inherited.
    const updated = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(token),
      payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tool_update", arguments: { id: tool.id, description: "v2" } } },
    });
    assert.equal(updated.json().result.structuredContent.manifest.version, 2);
    const stale = await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(stale.json().stale, true);
    assert.equal(stale.json().current_version, 2);
    assert.equal(stale.json().binding.version, 1);
    // The version-diff link target is reachable: the bound manifest is served.
    const boundManifest = await app.inject({ method: "GET", url: `/api/tools/${tool.id}?version=1`, headers: adminAuth });
    assert.equal(boundManifest.statusCode, 200);
    assert.equal(boundManifest.json().manifest.version, 1);
    assert.ok(boundManifest.json().manifest.command.files["run.sh"]);

    // 6. Audit log records the human binding, keys only.
    const audit = await app.inject({ method: "GET", url: "/api/audit?kind=credential", headers: adminAuth });
    assert.equal(audit.statusCode, 200);
    const bindingEntry = audit.json().entries.find((e: any) => e.kind === "binding_put" && e.tool_id === tool.id);
    assert.ok(bindingEntry, "binding_put missing from the audit log");
    assert.deepEqual(bindingEntry.credential_keys.sort(), ["github_repo", "github_token"]);
    assert.equal(JSON.stringify(audit.json()).includes(secret), false, "audit log never stores values");

    // 7. An agent-authored approval surfaces as pending for the UI, and only
    //    the admin can resolve it (task token self-approval => 401).
    const created = await app.inject({
      method: "POST",
      url: "/api/approvals",
      headers: bearer(token),
      payload: { summary: "open a PR titled docs", summary_source: "agent", tool_name: "github_open_pr", tool_version: 2, args: { title: "docs" } },
    });
    assert.equal(created.statusCode, 201, created.body);
    const approval = created.json().approval;
    assert.equal(approval.summary_source, "agent");
    assert.equal(approval.task_id, task.id);

    const pending = await app.inject({ method: "GET", url: "/api/approvals?status=pending", headers: adminAuth });
    assert.equal(pending.statusCode, 200);
    assert.ok(pending.json().approvals.some((a: any) => a.id === approval.id));

    for (const action of ["approve", "deny"] as const) {
      const refused = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/${action}`, headers: bearer(token), payload: {} });
      assert.equal(refused.statusCode, 401, `task token must not ${action}`);
    }
    const approved = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/approve`, headers: adminAuth, payload: {} });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().status, "approved");
    assert.equal((await app.inject({ method: "GET", url: "/api/approvals?status=pending", headers: adminAuth })).json().approvals.length, 0);

    // 8. Unbinding removes the grant.
    const unbind = await app.inject({ method: "DELETE", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth });
    assert.equal(unbind.statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: `/api/tools/${tool.id}/credentials`, headers: adminAuth })).json().binding, null);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt gracefully stops a running turn; 409 when not running, 401 unauthenticated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  // A node worker that traps SIGUSR2 like the real worker: emit the
  // additive `interrupted` event and exit 0, keeping streamed partial output.
  const script = join(dir, "worker.js");
  writeFileSync(
    script,
    [
      "process.stdin.resume();",
      "process.on('SIGUSR2', () => {",
      "  process.stdout.write(JSON.stringify({type:'interrupted'}) + '\\n');",
      "  process.exit(0);",
      "});",
      // Ready marker: streamed only AFTER the handler is installed, so the
      // test never signals a worker that is still booting.
      "process.stdout.write(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'partial work'}}) + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  settings.workerScript = script;
  settings.workerBin = process.execPath;
  const { app, tokens } = await createApp(settings);
  try {
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt: "slow" } });
    const task = created.json();
    const token = tokens.issue(task);
    // Wait until it is running AND ready (partial output streamed after the
    // SIGUSR2 handler was installed).
    for (let i = 0; i < 250; i++) {
      const got = await app.inject({ method: "GET", url: `/api/tasks/${task.id}`, headers: adminAuth });
      if (got.json().status === "running" && got.json().output.includes("partial work")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Unauthenticated callers are denied.
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/${task.id}/interrupt` })).statusCode, 401);
    // The conversation's own token can interrupt its running turn.
    const interrupted = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/interrupt`, headers: bearer(token) });
    assert.equal(interrupted.statusCode, 200);
    assert.deepEqual(interrupted.json(), { interrupted: task.id });
    const done = await waitForTerminal(app, task.id);
    assert.equal(done.status, "cancelled");
    assert.equal(done.exit_code, 0);
    assert.ok(done.output.includes("partial work"));
    // The conversation survives: a follow-up is accepted after the stop.
    const followup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "continue" },
    });
    assert.equal(followup.statusCode, 202);
    // The fake worker stays alive until stopped; cancel the follow-up so the
    // test does not hang (acceptance above is the point: the thread lives on).
    await app.inject({ method: "POST", url: `/api/tasks/${followup.json().id}/cancel`, headers: adminAuth });
    await waitForTerminal(app, followup.json().id);
    // Interrupting a finished turn is a 409.
    const again = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/interrupt`, headers: adminAuth });
    assert.equal(again.statusCode, 409);
    // Unknown task is a 404.
    assert.equal((await app.inject({ method: "POST", url: "/api/tasks/t_nosuchtask/interrupt", headers: adminAuth })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file attachments: staging, workspace copy, no vision gating, reuse, scoping, delete cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  writeFileSync(settings.workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  // Capabilities are NEVER fetched successfully: file attachments must not
  // consult vision gating at all (they are workspace data, not model input).
  const caps = mockedCapabilities("fail");
  const { app, tokens } = await createApp(settings, { capabilities: caps });
  const CSV = Buffer.from("a,b\n1,2\n");
  const octet = { "content-type": "application/octet-stream" };
  try {
    // 1. Upload auth: no token => 401; task token => 401 (admin-only).
    assert.equal(
      (await app.inject({ method: "POST", url: "/api/files", headers: octet, payload: CSV })).statusCode,
      401,
    );
    const dummy = await makeTask(app, "seed");
    const taskToken = tokens.issue(dummy);
    assert.equal(
      (await app.inject({ method: "POST", url: "/api/files", headers: { ...bearer(taskToken), ...octet }, payload: CSV }))
        .statusCode,
      401,
    );

    // 2. Empty => 400; oversize => 413.
    assert.equal(
      (await app.inject({ method: "POST", url: "/api/files", headers: { ...adminAuth, ...octet }, payload: Buffer.alloc(0) }))
        .statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/files",
          headers: { ...adminAuth, ...octet },
          payload: Buffer.alloc(MAX_FILE_BYTES + 1),
        })
      ).statusCode,
      413,
    );

    // 3. Stage a CSV (declared type via query) and an xlsx-like binary with its
    //    own Content-Type (the route accepts any content type).
    const upRes = await app.inject({
      method: "POST",
      url: "/api/files?name=data.csv&type=text/csv",
      headers: { ...adminAuth, ...octet },
      payload: CSV,
    });
    assert.equal(upRes.statusCode, 201);
    const upload = upRes.json();
    assert.match(upload.id, /^u_[0-9a-f]{12}$/);
    assert.equal(upload.kind, "file");
    assert.equal(upload.name, "data.csv");
    assert.equal(upload.content_type, "text/csv");
    assert.ok(existsSync(join(uploadStagingDir(uploadsDir(settings)), upload.id)));

    const binRes = await app.inject({
      method: "POST",
      url: "/api/files?name=book.xlsx",
      headers: { ...adminAuth, "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      payload: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    });
    assert.equal(binRes.statusCode, 201);

    // 4. Spawn with files despite unavailable vision capabilities => 202.
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "rework this data", files: [upload.id] },
    });
    assert.equal(created.statusCode, 202);
    const task = await waitForTerminal(app, created.json().id);
    assert.equal(task.status, "succeeded");
    assert.equal(task.uploads.length, 1);
    assert.equal(task.uploads[0].kind, "file");
    assert.ok(!existsSync(join(uploadStagingDir(uploadsDir(settings)), upload.id)));
    assert.ok(existsSync(uploadPath(uploadsDir(settings), task.id, upload.id)));

    // 5. The file was copied into the workspace and the prompt annotated;
    //    nothing travels as a model image.
    assert.deepEqual(readFileSync(join(task.workspace, "uploads", "data.csv")), CSV);
    const req = JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));
    assert.ok(!("images" in req));
    assert.ok(req.prompt.startsWith("rework this data"));
    assert.ok(req.prompt.includes("uploads/data.csv"));
    assert.ok(req.prompt.includes("text/csv"));

    // 6. Serving route: auth, headers, conversation scoping.
    assert.equal(
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/uploads/${upload.id}` })).statusCode,
      401,
    );
    assert.equal(
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/uploads/${upload.id}`, headers: bearer(taskToken) }))
        .statusCode,
      404,
    );
    const served = await app.inject({
      method: "GET",
      url: `/api/tasks/${task.id}/uploads/${upload.id}`,
      headers: adminAuth,
    });
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers["content-type"], "text/csv");
    assert.equal(served.headers["x-content-type-options"], "nosniff");
    assert.match(String(served.headers["content-disposition"]), /^attachment;/);
    assert.deepEqual(served.rawPayload, CSV);

    // 7. Followup reusing the same attachment: no duplicate workspace copy.
    const reuse = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "now summarize it", files: [upload.id] },
    });
    assert.equal(reuse.statusCode, 202);
    const reuseTask = await waitForTerminal(app, reuse.json().id);
    assert.equal(reuseTask.status, "succeeded");
    assert.deepEqual(readdirSync(join(task.workspace, "uploads")).sort(), [".manifest.json", "data.csv"]);

    // 8. A NEW attachment with the same name gets a suffixed workspace path.
    const upRes2 = await app.inject({
      method: "POST",
      url: "/api/files?name=data.csv&type=text/csv",
      headers: { ...adminAuth, ...octet },
      payload: Buffer.from("c,d\n3,4\n"),
    });
    const upload2 = upRes2.json();
    const second = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "compare", files: [upload2.id] },
    });
    assert.equal(second.statusCode, 202);
    const secondTask = await waitForTerminal(app, second.json().id);
    assert.equal(secondTask.status, "succeeded");
    assert.ok(existsSync(join(task.workspace, "uploads", `data-${upload2.id}.csv`)));
    const req2 = JSON.parse(readFileSync(join(task.workspace, "request.json"), "utf8"));
    assert.ok(req2.prompt.includes(`uploads/data-${upload2.id}.csv`));

    // 9. Kind mismatches and duplicates are refused.
    const imgRes = await app.inject({
      method: "POST",
      url: "/api/uploads?name=cat.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: PNG_BYTES,
    });
    const image = imgRes.json();
    const kindMismatch = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "nope", files: [image.id] },
    });
    assert.equal(kindMismatch.statusCode, 400);
    const dup = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "nope", uploads: [upload.id], files: [upload.id] },
    });
    assert.equal(dup.statusCode, 400);
    const tooMany = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "nope", files: Array.from({ length: 9 }, () => upload.id) },
    });
    assert.equal(tooMany.statusCode, 400);

    // 10. Cross-conversation reuse refused; delete cascades the upload store.
    const cross = await app.inject({
      method: "POST",
      url: `/api/tasks/${dummy.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "steal", files: [upload.id] },
    });
    assert.equal(cross.statusCode, 400);
    const del = await app.inject({ method: "DELETE", url: `/api/tasks/${task.id}`, headers: adminAuth });
    assert.equal(del.statusCode, 204);
    assert.ok(!existsSync(join(uploadsDir(settings), task.id)));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


// --- Wave 2: categories, reclassification, vision gating ---

const VISION_MODEL = "openrouter/google/gemma-4-26b-a4b-it";

function serverCategories(overrides: Partial<CategoriesConfig> = {}): CategoriesConfig {
  return {
    version: 1,
    default_category: "basic-agentic",
    classifier: {
      model: MODEL_WHITELIST[1],
      timeout_ms: 8000,
      max_context_chars: 4000,
      reclassify: "every-turn",
      n_turns: 3,
      switch_threshold: 0.7,
    },
    categories: [
      {
        id: "question",
        description: "Answer questions.",
        model: MODEL_WHITELIST[0],
        thinking_level: "low",
        prompt_append: "Be concise.",
        tools: { allow: "*" },
      },
      {
        id: "basic-agentic",
        description: "Do one action.",
        model: VISION_MODEL,
        thinking_level: "medium",
        prompt_append: "Act.",
        tools: { allow: "*" },
      },
    ],
    ...overrides,
  };
}

test("categories disabled/unknown requests are rejected with 400; whitelist parity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  const { app } = await createApp(settings);
  try {
    const disabled = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "hi", category: "question" },
    });
    assert.equal(disabled.statusCode, 400);
    assert.match(disabled.json().error, /categories are disabled/);

    const root = await makeTask(app, "root");
    const disabledFollowup = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "again", category: "question" },
    });
    assert.equal(disabledFollowup.statusCode, 400);
    assert.match(disabledFollowup.json().error, /categories are disabled/);

    // Enabled config: unknown/non-string categories fail before task creation,
    // and category models share the same built-in model whitelist exposed by
    // /api/info and enforced on POST /api/tasks.
    settings.categories = serverCategories();
    const { app: enabled } = await createApp(settings);
    try {
      const unknown = await enabled.inject({
        method: "POST",
        url: "/api/tasks",
        headers: adminAuth,
        payload: { prompt: "hi", category: "ghost" },
      });
      assert.equal(unknown.statusCode, 400);
      assert.match(unknown.json().error, /unknown category: ghost/);

      const nonString = await enabled.inject({
        method: "POST",
        url: "/api/tasks",
        headers: adminAuth,
        payload: { prompt: "hi", category: 42 },
      });
      assert.equal(nonString.statusCode, 400);
      assert.match(nonString.json().error, /category must be a string/);

      const info = await enabled.inject({ method: "GET", url: "/api/info", headers: adminAuth });
      assert.equal(info.statusCode, 200);
      assert.deepEqual(info.json().models, [...MODEL_WHITELIST]);
      for (const category of info.json().categories) {
        assert.ok(MODEL_WHITELIST.includes(category.model), `${category.id} model is whitelisted`);
        assert.ok(info.json().models.includes(category.model), `${category.id} model is in /api/info models`);
      }
      const listing = await enabled.inject({ method: "GET", url: "/api/categories", headers: adminAuth });
      assert.equal(listing.statusCode, 200);
      assert.equal(listing.json().enabled, true);
      assert.deepEqual(
        listing.json().categories.map((category: any) => category.model),
        serverCategories().categories.map((category) => category.model),
      );

      const badModel = await enabled.inject({
        method: "POST",
        url: "/api/tasks",
        headers: adminAuth,
        payload: { prompt: "hi", category: "question", model: "openrouter/not-whitelisted/model" },
      });
      assert.equal(badModel.statusCode, 400);
      assert.match(badModel.json().error, /model not allowed/);

      const good = await enabled.inject({
        method: "POST",
        url: "/api/tasks",
        headers: adminAuth,
        payload: { prompt: "hi", category: "question", model: MODEL_WHITELIST[0] },
      });
      assert.equal(good.statusCode, 202);
      await waitForTerminal(enabled, good.json().id);
    } finally {
      await enabled.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task-token branch ignores category_source, conversation_id and inherited_* fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.categories = serverCategories();
  const other = await (async () => {
    const { app: tmpApp } = await createApp(settings);
    try {
      return await makeTask(tmpApp, "other conversation");
    } finally {
      await tmpApp.close();
    }
  })();
  let calls = 0;
  const classifier: ClassifierFn = async () => {
    calls++;
    return { category: "basic-agentic", confidence: 0.9, source: "classifier" };
  };
  const { app, tokens } = await createApp(settings, { classifier });
  try {
    const root = await (async () => {
      const created = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: adminAuth,
        payload: { prompt: "root", category: "question" },
      });
      assert.equal(created.statusCode, 202);
      return waitForTerminal(app, created.json().id);
    })();
    const token = tokens.issue(root);
    const before = calls;
    const spawned = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(token),
      payload: {
        prompt: "child",
        category_source: "user",
        conversation_id: other.id,
        inherited_from: other.id,
        inherited_tools: [{ id: "tl_evil", version: 1 }],
        parent_id: other.id,
        thread_id: other.id,
      },
    });
    assert.equal(spawned.statusCode, 202);
    const created = spawned.json();
    const child = await waitForTerminal(app, created.id);
    assert.equal(calls, before + 1, "the child ran classifier dispatch");
    assert.equal(child.thread_id, root.id);
    assert.equal(child.parent_id, root.id);
    assert.equal(child.inherited_from, null);
    assert.equal(child.inherited_tools, null);
    assert.equal(child.category, "basic-agentic");
    assert.equal(child.category_source, "classifier");

    // Same for the admin followup branch: no explicit category stays null and
    // reclassifies instead of being pre-marked inherited/user.
    const followup = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "again", category_source: "user" },
    });
    assert.equal(followup.statusCode, 202);
    const followTask = await waitForTerminal(app, followup.json().id);
    assert.equal(calls, before + 2);
    assert.equal(followTask.category_source, "classifier");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server-level every-turn policy reclassifies turn 2+ on both followup paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.categories = serverCategories();
  const historyLengths: number[] = [];
  const classifier: ClassifierFn = async (input) => {
    historyLengths.push(input.history.length);
    if (historyLengths.length === 1) return { category: "question", confidence: 0.9, source: "classifier" };
    if (historyLengths.length === 2) return { category: "basic-agentic", confidence: 0.95, source: "classifier" };
    return { category: "question", confidence: 0.95, source: "classifier" };
  };
  const { app, tokens } = await createApp(settings, { classifier });
  try {
    const firstCreated = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "What is this?" },
    });
    assert.equal(firstCreated.statusCode, 202);
    const first = await waitForTerminal(app, firstCreated.json().id);
    assert.equal(first.category, "question");
    assert.equal(first.category_source, "classifier");
    assert.equal(historyLengths.length, 1);

    // Turn 2 via the task-token POST /api/tasks branch must reclassify.
    const token = tokens.issue(first);
    const secondCreated = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(token),
      payload: { prompt: "Now take action" },
    });
    assert.equal(secondCreated.statusCode, 202);
    const second = await waitForTerminal(app, secondCreated.json().id);
    assert.equal(historyLengths.length, 2, "turn 2 called the classifier under every-turn");
    assert.equal(second.category, "basic-agentic");
    assert.equal(second.category_source, "classifier");

    // Turn 3 via the admin /followup branch must reclassify again.
    const thirdCreated = await app.inject({
      method: "POST",
      url: `/api/tasks/${second.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "Explain the result" },
    });
    assert.equal(thirdCreated.statusCode, 202);
    const third = await waitForTerminal(app, thirdCreated.json().id);
    assert.equal(historyLengths.length, 3, "turn 3 called the classifier under every-turn");
    assert.equal(third.category, "question");
    assert.equal(third.category_source, "classifier");
    assert.ok(historyLengths[2] >= 2, "turn 3 received prior-turn history");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("category-model-driven vision gating applies to task creation and followup hints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(dir);
  settings.models = [...MODEL_WHITELIST];
  settings.model = VISION_MODEL; // vision-capable default
  settings.categories = serverCategories();
  writeFileSync(settings.workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  const caps = mockedCapabilities([
    { id: "deepseek/deepseek-flash-latest", modalities: ["text"] },
    { id: "google/gemma-4-26b-a4b-it", modalities: ["text", "image"] },
  ]);
  await caps.refresh();
  const { app } = await createApp(settings, { capabilities: caps });
  const uploadPng = async (): Promise<string> => {
    const response = await app.inject({
      method: "POST",
      url: "/api/uploads?name=cat.png",
      headers: { ...adminAuth, "content-type": "image/png" },
      payload: PNG_BYTES,
    });
    assert.equal(response.statusCode, 201);
    return response.json().id;
  };
  try {
    // Explicit category whose model is text-only -> rejected using the
    // category's model, not the vision-capable global default.
    const upload1 = await uploadPng();
    const rejected = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "look", uploads: [upload1], category: "question" },
    });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.json().error, new RegExp(`model does not support image inputs: ${MODEL_WHITELIST[0]}`));

    // No category: the default category/basic model is vision-capable.
    const upload2 = await uploadPng();
    const allowed = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "look", uploads: [upload2] },
    });
    assert.equal(allowed.statusCode, 202);
    const allowedTask = await waitForTerminal(app, allowed.json().id);
    assert.equal(allowedTask.status, "succeeded", allowedTask.error ?? "");
    const request = JSON.parse(readFileSync(join(settings.stateDir, "workspaces", allowedTask.id, "request.json"), "utf8"));
    assert.equal(request.model, VISION_MODEL);

    // Followup with no body category uses the parent category only as an early
    // vision hint, so a text-only parent rejects images before spawning.
    const rootCreated = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: adminAuth,
      payload: { prompt: "question root", category: "question" },
    });
    assert.equal(rootCreated.statusCode, 202);
    const root = await waitForTerminal(app, rootCreated.json().id);
    const upload3 = await uploadPng();
    const followupRejected = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "look", uploads: [upload3] },
    });
    assert.equal(followupRejected.statusCode, 400);
    assert.match(
      followupRejected.json().error,
      new RegExp(`model does not support image inputs: ${MODEL_WHITELIST[0]}`),
    );

    // An explicit vision-capable category on the followup overrides the hint.
    const upload4 = await uploadPng();
    const followupAllowed = await app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/followup`,
      headers: adminAuth,
      payload: { prompt: "look", uploads: [upload4], category: "basic-agentic" },
    });
    assert.equal(followupAllowed.statusCode, 202);
    const followupTask = await waitForTerminal(app, followupAllowed.json().id);
    assert.equal(followupTask.status, "succeeded", followupTask.error ?? "");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function rawUpgradeStatus(port: number, pathName: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("upgrade timeout"));
    }, 2000);
    socket.on("connect", () => {
      const key = randomBytes(16).toString("base64");
      socket.write(
        `GET ${pathName} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(buffer);
      if (!match) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(Number(match[1]));
    });
    socket.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

test("/api/info exposes browser_handoff_enabled and createApp mounts browser handoff routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-browser-"));
  try {
    const disabled = await createApp(settingsFor(dir));
    try {
      const info = await disabled.app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
      assert.equal(info.statusCode, 200);
      assert.equal(info.json().browser_handoff_enabled, false);
    } finally {
      await disabled.app.close();
    }

    const settings: Settings = {
      ...settingsFor(dir),
      browserBackend: "extension",
      browserExtUrl: "http://127.0.0.1:9/mcp",
      browserControlSecret: "control-secret",
      liveViewSecret: "live-view-secret",
    };
    const { app } = await createApp(settings);
    try {
      const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
      assert.equal(info.statusCode, 200);
      assert.equal(info.json().browser_handoff_enabled, true);

      const unauthViewer = await app.inject({
        method: "GET",
        url: "/api/tasks/t_x/browser/viewer?token=must-not-leak",
      });
      assert.equal(unauthViewer.statusCode, 401);
      assert.ok(!unauthViewer.body.includes("must-not-leak"));
      const viewer = await app.inject({ method: "GET", url: "/api/tasks/t_x/browser/viewer", headers: adminAuth });
      assert.equal(viewer.statusCode, 200);
      assert.match(String(viewer.headers["content-type"]), /text\/html/);
      assert.match(viewer.body, /novnc\/vnc\.html/);
      assert.match(viewer.body, /view_only=true/);

      const getMcp = await app.inject({ method: "GET", url: "/mcp/browser" });
      assert.equal(getMcp.statusCode, 405);
      const postMcp = await app.inject({
        method: "POST",
        url: "/mcp/browser",
        headers: { ...adminAuth, "x-isidore-task-id": "t_x" },
        payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      });
      assert.ok(postMcp.statusCode === 502 || postMcp.statusCode === 503, `got ${postMcp.statusCode}`);

      await app.listen({ port: 0, host: "127.0.0.1" });
      const port = (app.server.address() as { port: number }).port;
      assert.equal(await rawUpgradeStatus(port, "/api/tasks/t_x/browser/vnc/ws"), 401);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/api/info derives browser_handoff_enabled from process.env fallback in createApp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-server-browser-env-"));
  const saved = {
    backend: process.env.PI_SANDBOX_BROWSER_BACKEND,
    url: process.env.PI_SANDBOX_BROWSER_URL,
    extUrl: process.env.PI_SANDBOX_BROWSER_EXT_URL,
  };
  try {
    // settingsFor() deliberately omits browser fields: createApp must resolve
    // the extension upstream from process.env.
    process.env.PI_SANDBOX_BROWSER_BACKEND = "extension";
    process.env.PI_SANDBOX_BROWSER_URL = "http://127.0.0.1:9/mcp";
    delete process.env.PI_SANDBOX_BROWSER_EXT_URL;
    const { app } = await createApp(settingsFor(dir));
    try {
      const info = await app.inject({ method: "GET", url: "/api/info", headers: adminAuth });
      assert.equal(info.statusCode, 200);
      assert.equal(info.json().browser_handoff_enabled, true);
    } finally {
      await app.close();
    }
  } finally {
    if (saved.backend === undefined) delete process.env.PI_SANDBOX_BROWSER_BACKEND;
    else process.env.PI_SANDBOX_BROWSER_BACKEND = saved.backend;
    if (saved.url === undefined) delete process.env.PI_SANDBOX_BROWSER_URL;
    else process.env.PI_SANDBOX_BROWSER_URL = saved.url;
    if (saved.extUrl === undefined) delete process.env.PI_SANDBOX_BROWSER_EXT_URL;
    else process.env.PI_SANDBOX_BROWSER_EXT_URL = saved.extUrl;
    rmSync(dir, { recursive: true, force: true });
  }
});
