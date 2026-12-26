import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.ts";
import { tasksDir, workspacesDir, type Settings } from "../src/config.ts";
import { createTask, TaskStore } from "../src/store.ts";

const settingsFor = (stateDir: string): Settings => ({
  stateDir,
  host: "127.0.0.1",
  port: 8920,
  token: "test-admin-token",
  model: null,
  models: [],
  workerScript: "",
  workerBin: process.execPath,
  piMode: "json",
  maxWorkers: 1,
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
  categories: null,
});

test("thread reports usage and raw transcript download is complete and admin-only", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "isidore-server-"));
  const settings = settingsFor(stateDir);
  const task = createTask("hello", { id: "t_abc123", status: "succeeded" });
  new TaskStore(tasksDir(settings)).add(task);
  const sessions = join(workspacesDir(settings), task.id, "sessions");
  mkdirSync(sessions, { recursive: true });
  const usage = {
    input: 10, output: 20, cacheRead: 2, cacheWrite: 3, reasoning: 1, totalTokens: 35,
    cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100, total: 0.125, totalFromProvider: true },
  };
  const records = [
    { type: "session", version: 3, id: task.id, timestamp: new Date().toISOString(), cwd: join(workspacesDir(settings), task.id) },
    { type: "message", id: "a", parentId: null, timestamp: "", message: { role: "assistant", content: [{ type: "toolCall", id: "call1", name: "bash", arguments: { command: "full raw arguments" } }], usage } },
    { type: "message", id: "b", parentId: "a", timestamp: "", message: { role: "toolResult", toolCallId: "call1", toolName: "bash", content: [{ type: "text", text: "full raw reply" }] } },
  ];
  writeFileSync(join(sessions, "session.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const capabilities = {
    refresh: async () => {}, ensureFresh: async () => {}, close: () => {},
    supportsVision: () => true, visionModels: () => [],
  };
  const { app, tokens } = await createApp(settings, { capabilities: capabilities as never });
  t.after(async () => { await app.close(); rmSync(stateDir, { recursive: true, force: true }); });

  const thread = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/thread`, headers: { authorization: "Bearer test-admin-token" } });
  assert.equal(thread.statusCode, 200);
  assert.equal(thread.json().usage.total.total_tokens, 35);
  assert.equal(thread.json().usage.total.cost_usd, 0.125);
  assert.equal(thread.json().usage.total.provider_reported, true);

  const taskToken = tokens.issue(task);
  t.after(() => tokens.revoke(task.id));
  const forbidden = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/transcript`, headers: { authorization: `Bearer ${taskToken}` } });
  assert.equal(forbidden.statusCode, 401);
  const download = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/transcript`, headers: { authorization: "Bearer test-admin-token" } });
  assert.equal(download.statusCode, 200);
  assert.match(download.headers["content-type"] ?? "", /application\/x-ndjson/);
  assert.match(download.headers["content-disposition"] ?? "", /attachment/);
  assert.ok(download.body.includes("full raw arguments"));
  assert.ok(download.body.includes("full raw reply"));
});
