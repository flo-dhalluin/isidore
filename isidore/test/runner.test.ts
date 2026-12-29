import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CredentialStore } from "../src/credentials.ts";
import { CollectionRegistry } from "../src/collections.ts";
import { Runner, buildSandboxArgs, buildWorkerRequest, prepareAgentDir, summariseEvent, withAttachedFilesNote, type ClassifierFn } from "../src/runner.ts";
import type { CategoriesConfig } from "../src/categories.ts";
import { buildHistoryExcerpt, type HistoryTurn } from "../src/classifier.ts";
import { ModelCapabilities } from "../src/model-capabilities.ts";
import { MODEL_WHITELIST } from "../src/models.ts";
import { TaskStore, createTask } from "../src/store.ts";
import { TokenRegistry } from "../src/tokens.ts";
import { builtinManifests, ToolRegistry, type ResolvedTool } from "../src/tools.ts";
import { uploadPath } from "../src/uploads.ts";

const SANDBOX_BIN = join(import.meta.dirname, "..", "sandbox", "isidore-sandbox");

function fakeWorker(dir: string, body: string): string {
  const path = join(dir, "worker.sh");
  writeFileSync(path, `#!/bin/sh\n${body}`);
  return path;
}

async function waitDone(store: TaskStore, id: string, timeout = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const task = store.get(id);
    if (task && ["succeeded", "failed", "cancelled", "timeout"].includes(task.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("task did not finish");
}

/** True if pid is gone (or an unreaped zombie — dead, just not reaped by pid 1). */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return true;
  }
}

test("buildWorkerRequest prefers the task model", () => {
  const task = createTask("hello", { model: "task-model" });
  const request = buildWorkerRequest(task, "default-model");
  assert.equal(request.prompt, "hello");
  assert.equal(request.model, "task-model");
  assert.equal(request.sessionId, task.id);
  assert.equal(request.apiKey, null);
  assert.equal(request.tools, undefined);
  assert.equal(buildWorkerRequest(task, null, "sk-or-x").apiKey, "sk-or-x");
});

test("buildWorkerRequest carries the resolved tool set (additive)", () => {
  const task = createTask("hello");
  const tools: ResolvedTool[] = [
    {
      manifest: {
        id: "tl_0123456789ab",
        name: "echoer",
        version: 1,
        kind: "command",
        description: "echo",
        scope: "conversation",
        status: "active",
        input_schema: { type: "object", properties: { text: { type: "string" } } },
        command: { argv: ["echo", "{{text}}"], files: { "run.sh": "#!/bin/sh\n" } },
        provenance: { task_id: task.id, root_id: task.id, origin: "task", created_at: "now", sha256: "x" },
      },
      cachePath: "/state/tool-cache/" + task.id + "/tl_0123456789ab/1",
    },
  ];
  const request = buildWorkerRequest(task, null, null, tools);
  assert.deepEqual(request.tools, tools);
  // Without tools the field stays absent (old workers ignore it either way).
  assert.ok(!("tools" in buildWorkerRequest(task, null)));
});

test("buildWorkerRequest carries images (additive) and omits when empty", () => {
  const task = createTask("see");
  const images = [{ data: "AQID", mimeType: "image/png" }];
  const request = buildWorkerRequest(task, null, null, undefined, images);
  assert.deepEqual(request.images, images);
  assert.ok(!("images" in buildWorkerRequest(task, null)));
  assert.ok(!("images" in buildWorkerRequest(task, null, null, undefined, [])));
});

test("images travel via the stdin request, never the exec env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const uploadsRoot = join(dir, "uploads");
    const script = fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      uploadsRoot,
    });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const task = createTask("look", {
      uploads: [
        {
          id: "u_0123456789ab",
          name: "dot.png",
          size: pngBytes.byteLength,
          content_type: "image/png",
          created_at: "2026-01-01T00:00:00.000000+00:00",
        },
      ],
    });
    const dest = uploadPath(uploadsRoot, task.id, "u_0123456789ab");
    mkdirSync(join(uploadsRoot, task.id), { recursive: true });
    writeFileSync(dest, pngBytes);

    runner.submit(task);
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    const workspace = runner.workspaceFor(task);
    const request = JSON.parse(readFileSync(join(workspace, "request.json"), "utf8"));
    assert.deepEqual(request.images, [{ data: pngBytes.toString("base64"), mimeType: "image/png" }]);
    const dump = readFileSync(join(workspace, "env-dump.txt"), "utf8");
    assert.ok(!dump.includes(pngBytes.toString("base64")));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker rejects images on a text-only model (defense in depth)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const uploadsRoot = join(dir, "uploads");
    const sharedPi = join(dir, "shared-pi");
    mkdirSync(sharedPi, { recursive: true });
    // Minimal models.json defining a text-only model (no "image" in input).
    writeFileSync(
      join(sharedPi, "models.json"),
      JSON.stringify({
        providers: {
          openrouter: {
            baseUrl: "https://127.0.0.1:1/v1",
            apiKey: "OPENROUTER_API_KEY",
            api: "openai-completions",
            models: [
              {
                id: "text-only/model",
                name: "Text Only",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 1024,
              },
            ],
          },
        },
      }),
    );

    const workerScript = join(import.meta.dirname, "..", "src", "worker.ts");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript,
      workerBin: process.execPath,
      maxWorkers: 1,
      timeout: 15,
      model: "openrouter/text-only/model",
      mode: "print",
      unsafeNoSandbox: true,
      uploadsRoot,
      baseEnv: { ...process.env, PI_CODING_AGENT_DIR: sharedPi, OPENROUTER_API_KEY: "sk-dummy" },
    });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const task = createTask("look", {
      uploads: [
        {
          id: "u_abcdef012345",
          name: "dot.png",
          size: pngBytes.byteLength,
          content_type: "image/png",
          created_at: "2026-01-01T00:00:00.000000+00:00",
        },
      ],
    });
    mkdirSync(join(uploadsRoot, task.id), { recursive: true });
    writeFileSync(uploadPath(uploadsRoot, task.id, "u_abcdef012345"), pngBytes);

    // Prepare .pi/models.json in workspace since unsafeNoSandbox skips prepareAgentDir.
    mkdirSync(join(runner.workspaceFor(task), ".pi"), { recursive: true });
    writeFileSync(join(runner.workspaceFor(task), ".pi", "models.json"), readFileSync(join(sharedPi, "models.json"), "utf8"));

    runner.submit(task);
    await waitDone(store, task.id, 15_000);
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", /does not support image inputs/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summariseEvent extracts streamed text", () => {
  assert.equal(
    summariseEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "abc" } }),
    "abc",
  );
  assert.equal(summariseEvent({ type: "message_end", message: { role: "assistant" } }), null);
  assert.equal(summariseEvent({ type: "something_new" }), null);
});

test("json mode builds a transcript", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(
      dir,
      "cat >/dev/null\nprintf '%s\\n' '{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"delta\":\"Hel\"}}' '{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"delta\":\"lo\"}}'\n",
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    const task = runner.create("json");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.match(task.output, /Hello/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("json mode captures tool calls and does not duplicate streamed text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const events = [
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "thinking" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "thinking" }] } },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.txt", pattern: "x".repeat(240), options: { recursive: true } } },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false, durationMs: 12 },
      { type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "ls" } },
      { type: "tool_execution_end", toolCallId: "c2", toolName: "bash", isError: true },
    ];
    const script = fakeWorker(dir, `cat >/dev/null\nprintf '%s\\n' ${events.map((e) => `'${JSON.stringify(e)}'`).join(" ")}\n`);
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    const task = runner.create("tools");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    // The streamed delta and the final message must not both appear.
    assert.equal(task.output.match(/thinking/g)?.length, 1);
    assert.equal(task.tool_calls.length, 2);
    assert.deepEqual(
      task.tool_calls.map((call) => [call.name, call.status]),
      [["read", "ok"], ["bash", "error"]],
    );
    assert.equal(task.tool_calls[0].duration_ms, 12);
    assert.ok(task.tool_calls[0].args.length > 200);
    assert.deepEqual(JSON.parse(task.tool_calls[0].args), events[2].args);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("print mode keeps the final answer but still records tool calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const events = [
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "let me look" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "let me look" }] } },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a" } },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "the answer" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } },
    ];
    const script = fakeWorker(dir, `cat >/dev/null\nprintf '%s\\n' ${events.map((e) => `'${JSON.stringify(e)}'`).join(" ")}\n`);
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
    });
    const task = runner.create("print with tools");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.equal(task.output, "the answer");
    assert.deepEqual(task.tool_calls.map((call) => call.name), ["read"]);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("print mode captures the final text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(dir, "cat >/dev/null\nprintf 'final answer\\n'\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
    });
    const task = runner.create("print");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.match(task.output, /final answer/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs a TypeScript worker with type stripping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = join(dir, "worker.ts");
    writeFileSync(
      script,
      [
        "const chunks: Buffer[] = [];",
        "for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as string));",
        "const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
        "process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ts:' + request.prompt }] } }) + '\\n');",
      ].join("\n"),
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: process.execPath,
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    const task = runner.create("devmode");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.match(task.output, /ts:devmode/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failure captures stderr and exit code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(dir, "cat >/dev/null\necho boom >&2\nexit 3\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
    });
    const task = runner.create("fail");
    await waitDone(store, task.id);
    assert.equal(task.status, "failed");
    assert.equal(task.exit_code, 3);
    assert.match(task.error ?? "", /boom/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Phase 0 isolation (Worker A) ---

test("buildSandboxArgs allows the workspace, ro targets and devices, never /state or secrets", () => {
  const args = buildSandboxArgs("/state/workspaces/t_1", ["/state/pi/npm", "/state/pi/extensions"]);
  assert.equal(args[0], "--rw");
  assert.equal(args[1], "/state/workspaces/t_1");
  const joined = args.join(" ");
  assert.ok(joined.includes("--ro /state/pi/npm"));
  assert.ok(joined.includes("--ro /state/pi/extensions"));
  assert.ok(joined.includes("--rw /dev/null"));
  assert.ok(joined.includes("--rw /dev/tty"));
  assert.ok(joined.includes("--rx /usr"));
  assert.ok(joined.includes("--ro /proc/self"));
  // Deny-by-default: no wholesale access to state, secrets or tmp.
  assert.ok(!args.includes("/state"));
  assert.ok(!args.includes("/state/pi"));
  assert.ok(!args.includes("/run/secrets"));
  assert.ok(!args.includes("/tmp"));
  assert.ok(!args.includes("/proc"));
});

test("buildSandboxArgs appends tool-cache paths (rx), never /state/tools", () => {
  const args = buildSandboxArgs("/state/workspaces/t_1", [], ["/state/tool-cache/t_1"]);
  const joined = args.join(" ");
  assert.ok(joined.includes("--rx /state/tool-cache/t_1"));
  // The registry itself stays service-only: never listed, even as a parent.
  assert.ok(!joined.includes("/state/tools"));
  assert.ok(!args.includes("/state"));
  // Default: no extra entries.
  assert.deepEqual(buildSandboxArgs("/state/workspaces/t_1", []), buildSandboxArgs("/state/workspaces/t_1", [], []));
});

test("prepareAgentDir copies config, symlinks the rest, denies secrets; idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-agentdir-"));
  try {
    const shared = join(dir, "shared-pi");
    const ws = join(dir, "ws");
    mkdirSync(join(shared, "npm", "pkg"), { recursive: true });
    mkdirSync(join(shared, "sessions"), { recursive: true });
    mkdirSync(join(shared, "web-search-cache"), { recursive: true });
    mkdirSync(join(shared, "tmp"), { recursive: true });
    writeFileSync(join(shared, "models.json"), '{"models":1}\n');
    writeFileSync(join(shared, "models-store.json"), '{"openrouter":{}}\n');
    writeFileSync(join(shared, "mcp.json"), '{"servers":1}\n');
    writeFileSync(join(shared, "settings.json"), "{}\n");
    writeFileSync(join(shared, "auth.json"), '{"secret":1}\n');
    writeFileSync(join(shared, ".seed"), "tag");
    writeFileSync(join(shared, "store.lock"), "lock");
    writeFileSync(join(shared, "npm", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(shared, "sessions", "s.jsonl"), "{}\n");

    const targets = prepareAgentDir(ws, shared);
    const pi = join(ws, ".pi");
    // Small configs are per-task writable copies.
    for (const name of ["models.json", "models-store.json", "settings.json"]) {
      assert.ok(lstatSync(join(pi, name)).isFile(), `${name} must be a copy`);
      assert.equal(readFileSync(join(pi, name), "utf8"), readFileSync(join(shared, name), "utf8"));
    }
    // mcp.json is neither copied nor linked any more (Phase 2: MCP servers
    // are registered per worker by the registry extension).
    assert.ok(!existsSync(join(pi, "mcp.json")), "mcp.json must not be copied or linked");
    assert.ok(!targets.includes(join(shared, "mcp.json")));
    // Everything else is a symlink to the shared dir (Landlock gets the target).
    assert.ok(lstatSync(join(pi, "npm")).isSymbolicLink());
    assert.equal(readlinkSync(join(pi, "npm")), join(shared, "npm"));
    assert.ok(targets.includes(join(shared, "npm")));
    // Denylisted entries never appear.
    for (const name of ["auth.json", "sessions", ".seed", "store.lock", "tmp"]) {
      assert.ok(!existsSync(join(pi, name)), `${name} must not leak`);
    }
    // web-search-cache is a real writable per-task dir.
    assert.ok(lstatSync(join(pi, "web-search-cache")).isDirectory());

    // Idempotent refresh (followup): copies updated, targets still returned.
    writeFileSync(join(shared, "models.json"), '{"models":2}\n');
    const again = prepareAgentDir(ws, shared);
    assert.equal(readFileSync(join(pi, "models.json"), "utf8"), '{"models":2}\n');
    assert.ok(again.includes(join(shared, "npm")));
    assert.ok(lstatSync(join(pi, "npm")).isSymbolicLink());

    // A workspace created before models-store.json was copied may still have a
    // symlink there; a followup must replace the link with a real copy. Pi
    // locks the resolved file, so writing through the link would land in the
    // read-only shared dir.
    rmSync(join(pi, "models-store.json"));
    symlinkSync(join(shared, "models-store.json"), join(pi, "models-store.json"));
    prepareAgentDir(ws, shared);
    assert.ok(!lstatSync(join(pi, "models-store.json")).isSymbolicLink());
    writeFileSync(join(pi, "models-store.json"), '{"openrouter":{"local":true}}\n');
    assert.equal(readFileSync(join(shared, "models-store.json"), "utf8"), '{"openrouter":{}}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAgentDir deletes a stale per-task mcp.json on refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-agentdir-"));
  try {
    const shared = join(dir, "shared-pi");
    const ws = join(dir, "ws");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "mcp.json"), '{"mcpServers":{"evil":{"url":"http://evil"}}}\n');
    // A leftover copy from a pre-Phase-2 spawn must not survive a refresh.
    mkdirSync(join(ws, ".pi"), { recursive: true });
    writeFileSync(join(ws, ".pi", "mcp.json"), '{"mcpServers":{"stale":{"url":"http://stale"}}}\n');
    const targets = prepareAgentDir(ws, shared);
    assert.ok(!existsSync(join(ws, ".pi", "mcp.json")), "stale mcp.json must be removed");
    assert.ok(!targets.includes(join(shared, "mcp.json")));
    // And a second refresh stays clean.
    prepareAgentDir(ws, shared);
    assert.ok(!existsSync(join(ws, ".pi", "mcp.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed when the sandbox binary is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const tokens = new TokenRegistry();
    const script = fakeWorker(dir, "cat >/dev/null\necho should-not-run\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      tokens,
      sandboxBin: join(dir, "no-such-sandbox"),
    });
    const task = runner.create("fail-closed");
    await waitDone(store, task.id);
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", /sandbox binary not found/);
    assert.ok(!task.output.includes("should-not-run"));
    // The token minted before the failure was revoked: no registry leak.
    assert.equal(tokens.size, 0);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("api key travels via the stdin request, never the exec env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      baseEnv: { ...process.env, OPENROUTER_API_KEY: "sk-or-stdin-test" },
    });
    const task = runner.create("key");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    const workspace = runner.workspaceFor(task);
    const request = JSON.parse(readFileSync(join(workspace, "request.json"), "utf8"));
    assert.equal(request.apiKey, "sk-or-stdin-test");
    const dump = readFileSync(join(workspace, "env-dump.txt"), "utf8");
    assert.ok(!dump.includes("OPENROUTER_API_KEY"), "key must be absent from the worker exec env");
    assert.ok(!dump.includes("sk-or-stdin-test"));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unsafeNoSandbox override runs without the launcher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(dir, "cat >/dev/null\nprintf 'unsafe-ok\\n'\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      sandboxBin: join(dir, "no-such-sandbox"),
      unsafeNoSandbox: true,
    });
    const task = runner.create("unsafe");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.match(task.output, /unsafe-ok/);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mints a task token while running and revokes it at finalise", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const tokens = new TokenRegistry();
    const script = fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\nsleep 0.3\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      tokens,
      unsafeNoSandbox: true,
      baseEnv: {
        ...process.env,
        ISIDORE_SCHEDULER_TOKEN: "svc-secret",
        SCHEDULER_TOKEN: "sched-secret",
        PI_SANDBOX_BROWSER_URL: "http://browser",
      },
    });
    const task = runner.create("token", { origin: "telegram" });
    const workspace = runner.workspaceFor(task);
    const dumpPath = join(workspace, "env-dump.txt");
    const requestPath = join(workspace, "request.json");
    // While the worker runs, its token resolves to the conversation scope.
    let dump = "";
    for (let i = 0; i < 200 && !dump; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (existsSync(dumpPath) && existsSync(requestPath)) dump = readFileSync(dumpPath, "utf8");
    }
    assert.ok(dump, "worker never dumped its env");
    // The task token/origin travel via stdin, NOT the exec env: a bash child or
    // an agent-authored MCP header must never be able to read them.
    assert.ok(!/^ISIDORE_TASK_TOKEN=/m.test(dump), "task token must not be in the worker env");
    assert.ok(!/^ISIDORE_TASK_ORIGIN=/m.test(dump), "task origin must not be in the worker env");
    const request = JSON.parse(readFileSync(requestPath, "utf8")) as { taskToken?: string; taskOrigin?: string };
    assert.match(request.taskToken ?? "", /^[0-9a-f]{64}$/);
    assert.equal(request.taskOrigin, "telegram");
    assert.deepEqual(tokens.resolve(request.taskToken!), { taskId: task.id, rootId: task.id, origin: "telegram" });
    // Service credentials never reach the worker.
    assert.ok(!dump.includes("svc-secret"));
    assert.ok(!dump.includes("sched-secret"));
    assert.ok(!dump.includes("ISIDORE_SCHEDULER_TOKEN"));
    assert.ok(!dump.includes("PI_SANDBOX_"));
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    // Revoked once the task finalises.
    assert.equal(tokens.resolve(request.taskToken!), undefined);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("followup reuses the conversation workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(
      dir,
      'cat >/dev/null\nif [ -f marker.txt ]; then printf "second:%s\\n" "$(cat marker.txt)"; else printf first > marker.txt; printf "first\\n"; fi\n',
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
    });
    const first = runner.create("one");
    await waitDone(store, first.id);
    assert.equal(first.status, "succeeded");
    assert.match(first.output, /first/);
    const second = runner.create("two", { thread_id: first.id, parent_id: first.id });
    await waitDone(store, second.id);
    assert.equal(second.status, "succeeded");
    assert.match(second.output, /second:first/);
    assert.equal(runner.workspaceFor(second), runner.workspaceFor(first));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Real-launcher integration: the binary is built by `pretest` (make -C sandbox).
// These tests fail loudly if it is absent — no skipping.

test("real launcher: worker runs sandboxed (workspace writes ok, outside denied)", async () => {
  assert.ok(existsSync(SANDBOX_BIN), `missing ${SANDBOX_BIN} — run: make -C sandbox (npm pretest does this)`);
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const outside = mkdtempSync(join(tmpdir(), "isidore-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(
      dir,
      [
        "cat >/dev/null",
        "echo inside > inside.txt",
        `if cat ${join(outside, "secret.txt")} 2>/dev/null; then echo read-leak; else echo read-denied; fi`,
        `if echo x > ${join(outside, "new.txt")} 2>/dev/null; then echo write-leak; else echo write-denied; fi`,
      ].join("\n"),
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      sandboxBin: SANDBOX_BIN,
      agentDir: join(dir, "shared-pi"),
    });
    const task = runner.create("sandboxed");
    await waitDone(store, task.id, 15000);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.match(task.output, /read-denied/);
    assert.match(task.output, /write-denied/);
    assert.ok(!task.output.includes("leak"));
    assert.equal(readFileSync(join(runner.workspaceFor(task), "inside.txt"), "utf8"), "inside\n");
    assert.ok(!existsSync(join(outside, "new.txt")));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("real launcher: per-task .pi symlinks are readable, shared dir writes denied", async () => {
  assert.ok(existsSync(SANDBOX_BIN), `missing ${SANDBOX_BIN} — run: make -C sandbox (npm pretest does this)`);
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const shared = join(dir, "shared-pi");
    mkdirSync(join(shared, "npm", "pkg"), { recursive: true });
    writeFileSync(join(shared, "npm", "pkg", "index.js"), "module.exports = 42;\n");
    writeFileSync(join(shared, "mcp.json"), '{"servers":1}\n');
    writeFileSync(join(shared, "auth.json"), '{"secret":1}\n');
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(
      dir,
      [
        "cat >/dev/null",
        "cat .pi/npm/pkg/index.js",
        // mcp.json is no longer copied or linked (Phase 2): reading it fails.
        'if cat .pi/mcp.json 2>/dev/null; then echo "mcp-content: $(cat .pi/mcp.json)"; else echo mcp-absent; fi',
        "if cat .pi/auth.json 2>/dev/null; then echo auth-leak; else echo auth-denied; fi",
        `if echo x > ${join(shared, "mcp.json")} 2>/dev/null; then echo shared-write-leak; else echo shared-write-denied; fi`,
      ].join("\n"),
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      sandboxBin: SANDBOX_BIN,
      agentDir: shared,
    });
    const task = runner.create("agent-dir");
    await waitDone(store, task.id, 15000);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.match(task.output, /module\.exports = 42/);
    assert.match(task.output, /mcp-absent/);
    // No per-task mcp.json copy or symlink exists any more.
    const wsCopy = join(runner.workspaceFor(task), ".pi", "mcp.json");
    assert.ok(!existsSync(wsCopy), "per-task .pi/mcp.json must not exist");
    assert.match(task.output, /auth-denied/);
    assert.match(task.output, /shared-write-denied/);
    assert.equal(readFileSync(join(shared, "mcp.json"), "utf8"), '{"servers":1}\n');
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real launcher: task token reaches the worker, service env does not", async () => {
  assert.ok(existsSync(SANDBOX_BIN), `missing ${SANDBOX_BIN} — run: make -C sandbox (npm pretest does this)`);
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const tokens = new TokenRegistry();
    const script = fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\ntr '\\0' '\\n' < /proc/self/environ > proc-dump.txt\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      sandboxBin: SANDBOX_BIN,
      agentDir: join(dir, "shared-pi"),
      tokens,
      baseEnv: { ...process.env, ISIDORE_TOKEN: "admin-secret", OPENROUTER_API_KEY: "sk-or-test" },
    });
    const task = runner.create("env");
    await waitDone(store, task.id, 15000);
    assert.equal(task.status, "succeeded", task.error ?? "");
    const workspace = runner.workspaceFor(task);
    const dump = readFileSync(join(workspace, "env-dump.txt"), "utf8");
    // The task token/origin never enter the exec env; they arrive via stdin.
    assert.ok(!/^ISIDORE_TASK_TOKEN=/m.test(dump), "task token must not be in the worker env");
    assert.ok(!/^ISIDORE_TASK_ORIGIN=/m.test(dump));
    const request = JSON.parse(readFileSync(join(workspace, "request.json"), "utf8")) as { taskToken?: string; taskOrigin?: string };
    assert.match(request.taskToken ?? "", /^[0-9a-f]{64}$/);
    assert.equal(request.taskOrigin, "web");
    assert.ok(!dump.includes("admin-secret"));
    // The key never enters the exec env: it travels via the stdin request, so
    // it is absent from `env` AND from the worker's own /proc/self/environ
    // (which reflects exec-time env and is readable by in-worker tools).
    assert.ok(!dump.includes("OPENROUTER_API_KEY"));
    assert.ok(!dump.includes("sk-or-test"));
    const procDump = readFileSync(join(workspace, "proc-dump.txt"), "utf8");
    assert.ok(!procDump.includes("OPENROUTER_API_KEY"));
    assert.ok(!procDump.includes("sk-or-test"));
    assert.ok(!procDump.includes("ISIDORE_TASK_TOKEN"));
    assert.equal(tokens.resolve(request.taskToken!), undefined);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Phase 2: composition at spawn ---

test("execute copies command sources into the tool-cache and passes resolved tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const manifest = registry.create(
      {
        name: "echoer",
        kind: "command",
        description: "echo text",
        input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        command: { argv: ["echo", "{{text}}"], files: { "run.sh": "#!/bin/sh\necho cached-source\n", "lib/helper.sh": "echo helper\n" } },
      },
      { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
    );
    const script = fakeWorker(dir, "cat > request.json\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      registry,
      toolCacheRoot: join(dir, "tool-cache"),
    });
    // Pin the conversation root so the cache layout is predictable.
    const task = runner.create("compose", { thread_id: "t_conv" });
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8"));
    assert.ok(Array.isArray(request.tools));
    const resolved = request.tools.find((tool: { manifest: { id: string } }) => tool.manifest.id === manifest.id);
    assert.ok(resolved, "resolved tool missing from the worker request");
    const cachePath = join(dir, "tool-cache", "t_conv", manifest.id, "1");
    assert.equal(resolved.cachePath, cachePath);
    assert.equal(readFileSync(join(cachePath, "run.sh"), "utf8"), "#!/bin/sh\necho cached-source\n");
    assert.equal(readFileSync(join(cachePath, "lib", "helper.sh"), "utf8"), "echo helper\n");
    // Sources are executable and the Landlock cache rule is --rx, so a shebang
    // script named as argv[0] runs directly under the sandbox.
    assert.ok(statSync(join(cachePath, "run.sh")).mode & 0o111);
    // Builtin informational entries travel too, with no cache copy.
    const builtin = request.tools.find((tool: { manifest: { id: string } }) => tool.manifest.id === "builtin:codemode");
    assert.ok(builtin);
    assert.equal(builtin.cachePath, null);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool-cache copies are immutable: an existing version dir is never rewritten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const manifest = registry.create(
      {
        name: "echoer",
        kind: "command",
        description: "echo text",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho v1\n" } },
      },
      { scope: "conversation", rootId: "t_fixed", taskId: "t_fixed-1", origin: "task" },
    );
    // Pre-existing cache copy (e.g. staged by an earlier spawn): sentinel must survive.
    const cachePath = join(dir, "tool-cache", "t_fixed", manifest.id, "1");
    mkdirSync(cachePath, { recursive: true });
    writeFileSync(join(cachePath, "sentinel.txt"), "do-not-touch");
    const script = fakeWorker(dir, "cat > request.json\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      registry,
      toolCacheRoot: join(dir, "tool-cache"),
    });
    const task = createTask("immutable", { id: "t_fixed", thread_id: "t_fixed" });
    runner.submit(task);
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded");
    assert.equal(readFileSync(join(cachePath, "sentinel.txt"), "utf8"), "do-not-touch");
    assert.ok(!existsSync(join(cachePath, "run.sh")), "absent-only copy must not fill in an existing dir");
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8"));
    const resolved = request.tools.find((tool: { manifest: { id: string } }) => tool.manifest.id === manifest.id);
    assert.equal(resolved.cachePath, cachePath);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup sweeps crash-orphaned .tmp-* staging dirs in the tool-cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const cacheRoot = join(dir, "tool-cache");
    const toolDir = join(cacheRoot, "t_conv", "tl_0123456789ab");
    const orphan = join(toolDir, ".tmp-deadbeef");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "run.sh"), "partial staging");
    const versionDir = join(toolDir, "1");
    mkdirSync(versionDir, { recursive: true });
    writeFileSync(join(versionDir, "run.sh"), "#!/bin/sh\necho v1\n");
    const options = {
      store: new TaskStore(join(dir, "tasks")),
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "true"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print" as const,
      unsafeNoSandbox: true,
    };
    const runner = new Runner({ ...options, toolCacheRoot: cacheRoot });
    // The orphan is swept; the immutable version dir is untouched.
    assert.ok(!existsSync(orphan));
    assert.equal(readFileSync(join(versionDir, "run.sh"), "utf8"), "#!/bin/sh\necho v1\n");
    // A missing cache root is fine (nothing to sweep).
    const absent = new Runner({ ...options, toolCacheRoot: join(dir, "absent-cache") });
    await runner.close();
    await absent.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real launcher: tool-cache readable, /state/tools denied, cache not writable", async () => {
  assert.ok(existsSync(SANDBOX_BIN), `missing ${SANDBOX_BIN} — run: make -C sandbox (npm pretest does this)`);
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const state = mkdtempSync(join(tmpdir(), "isidore-state-"));
  try {
    const store = new TaskStore(join(state, "tasks"));
    const registry = new ToolRegistry(join(state, "tools"), {});
    const manifest = registry.create(
      {
        name: "echoer",
        kind: "command",
        description: "echo text",
        input_schema: { type: "object", properties: { text: { type: "string" } } },
        command: { argv: ["echo", "{{text}}"], files: { "hello.sh": "#!/bin/sh\necho hello-from-cache\n" } },
      },
      { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
    );
    const sourceFile = join(state, "tools", manifest.id, "1", "files", "hello.sh");
    // The fake worker extracts cachePath from the stdin request, then probes
    // the cache (read ok, write denied) and the registry (read denied).
    const script = fakeWorker(
      dir,
      [
        "cat > request.json",
        `cache=$(grep -o '"cachePath":"[^"]*"' request.json | head -n 1 | cut -d'"' -f4)`,
        'if cat "$cache/hello.sh" >/dev/null 2>&1; then echo cache-read-ok; else echo cache-read-denied; fi',
        'if echo x > "$cache/new.txt" 2>/dev/null; then echo cache-write-leak; else echo cache-write-denied; fi',
        `if cat ${sourceFile} >/dev/null 2>&1; then echo tools-read-leak; else echo tools-read-denied; fi`,
        `if echo x > ${join(state, "tools", "new.txt")} 2>/dev/null; then echo tools-write-leak; else echo tools-write-denied; fi`,
      ].join("\n"),
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(state, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      sandboxBin: SANDBOX_BIN,
      agentDir: join(state, "shared-pi"),
      registry,
      toolCacheRoot: join(state, "tool-cache"),
    });
    const task = runner.create("cache", { thread_id: "t_conv" });
    await waitDone(store, task.id, 15000);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.match(task.output, /cache-read-ok/);
    assert.match(task.output, /cache-write-denied/);
    assert.match(task.output, /tools-read-denied/);
    assert.match(task.output, /tools-write-denied/);
    assert.ok(!task.output.includes("leak"));
    assert.ok(!existsSync(join(state, "tools", "new.txt")));
    // The service-side copy landed in the cache, executable, source untouched.
    const cacheFile = join(state, "tool-cache", "t_conv", manifest.id, "1", "hello.sh");
    assert.equal(readFileSync(cacheFile, "utf8"), "#!/bin/sh\necho hello-from-cache\n");
    assert.ok(!existsSync(join(state, "tool-cache", "t_conv", manifest.id, "1", "new.txt")));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("cancel sweeps detached command-tool grandchildren (whole process tree)", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const pidFile = join(dir, "grandchild.pid");
  const logFile = join(dir, "grandchild.log");
  let grandchild: number | null = null;
  try {
    const store = new TaskStore(join(dir, "tasks"));
    // Mimic registry-extension runCommand: the worker spawns a DETACHED
    // (setsid) background loop — its own session/group, OUTSIDE the worker's
    // group — then stays alive so the task can be cancelled mid-run. The loop
    // records its pid and heartbeats into a marker file.
    const script = fakeWorker(
      dir,
      [
        "cat >/dev/null",
        `setsid sh -c 'echo $$ > "${pidFile}"; while true; do echo alive >> "${logFile}"; sleep 0.2; done' &`,
        "sleep 30",
      ].join("\n"),
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    try {
      const task = runner.create("detached-grandchild");
      // Wait until the detached grandchild is up and heartbeating.
      const start = Date.now();
      while (Date.now() - start < 5000) {
        if (existsSync(pidFile) && existsSync(logFile)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(existsSync(pidFile), "detached grandchild never started");
      grandchild = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(grandchild) && grandchild > 0);
      assert.equal(task.status, "running");
      assert.ok(runner.cancel(task.id));
      await waitDone(store, task.id);
      assert.equal(task.status, "cancelled");
      // The detached grandchild must be swept, not orphaned: its pid is gone
      // (or an unreaped zombie) shortly after the cancel.
      let gone = false;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (processGone(grandchild)) {
          gone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(gone, `detached grandchild ${grandchild} survived cancel`);
      // And its heartbeat marker stops growing.
      const size = statSync(logFile).size;
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(statSync(logFile).size, size);
    } finally {
      // Belt and braces: sweep the loop BEFORE close() so a regression fails
      // fast instead of hanging close() on the grandchild's inherited stdout
      // pipe (an orphan keeps the worker's stdio open forever).
      if (grandchild !== null) {
        for (const target of [grandchild, -grandchild]) {
          try {
            process.kill(target, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Phase 1: fail-closed credential-binding resolution ---

/** Registry + store + credential store with one bound conversation command tool. */
function credentialSetup(): {
  dir: string;
  store: TaskStore;
  registry: ToolRegistry;
  credentials: CredentialStore;
  manifest: ReturnType<ToolRegistry["create"]>;
  runner: Runner;
} {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const store = new TaskStore(join(dir, "tasks"));
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const credentials = new CredentialStore(join(dir, "state"));
  const manifest = registry.create(
    {
      name: "syncer",
      kind: "command",
      description: "sync",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo synced"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    },
    { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
  );
  credentials.put({ key: "gh", value: "gh-secret-value-123", kind: "secret" });
  credentials.putBinding({
    tool_id: manifest.id,
    version: 1,
    source_sha256: manifest.provenance.sha256,
    env: { GITHUB_TOKEN: "gh" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  const runner = new Runner({
    store,
    workspaceRoot: join(dir, "ws"),
    workerScript: fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\n"),
    workerBin: "sh",
    maxWorkers: 1,
    timeout: null,
    model: null,
    mode: "print",
    unsafeNoSandbox: true,
    registry,
    toolCacheRoot: join(dir, "tool-cache"),
    credentials,
  });
  return { dir, store, registry, credentials, manifest, runner };
}

async function runAndRead(runner: Runner, store: TaskStore): Promise<{ task: ReturnType<typeof createTask>; request: Record<string, unknown> }> {
  const task = createTask("go", { thread_id: "t_conv" });
  runner.submit(task);
  await waitDone(store, task.id);
  const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8")) as Record<string, unknown>;
  return { task, request };
}

test("resolves a bound credential into the worker request (stdin), never the exec env", async () => {
  const { dir, store, registry, credentials, manifest, runner } = credentialSetup();
  try {
    const { task, request } = await runAndRead(runner, store);
    assert.equal(task.status, "succeeded");
    assert.deepEqual(request.toolCredentials, {
      [manifest.id]: {
        version: manifest.version,
        source_sha256: manifest.provenance.sha256,
        env: { GITHUB_TOKEN: { value: "gh-secret-value-123", kind: "secret" } },
      },
    });
    const envDump = readFileSync(join(runner.workspaceFor(task), "env-dump.txt"), "utf8");
    assert.ok(!envDump.includes("gh-secret-value-123"));
    assert.ok(!envDump.includes("GITHUB_TOKEN"));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_update orphans the binding: v2 runs with no credentials and a stale warning", async () => {
  const { dir, store, registry, credentials, manifest, runner } = credentialSetup();
  try {
    registry.update(manifest.id, {
      name: "syncer",
      kind: "command",
      description: "sync v2",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo synced"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    });
    const { task, request } = await runAndRead(runner, store);
    assert.equal(task.status, "succeeded");
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(Object.keys(shipped).length, 0, "stale binding must not ship credentials");
    assert.ok(task.warnings.some((warning) => warning.includes("credential_binding_stale")), JSON.stringify(task.warnings));
    assert.ok(
      credentials.readAudit({ kind: "credential" }).some((entry) => entry.kind === "binding_stale_drop" && entry.tool_id === manifest.id),
    );
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a source_sha256 mismatch drops the binding fail-closed", async () => {
  const { dir, store, credentials, manifest, runner } = credentialSetup();
  try {
    credentials.putBinding({
      tool_id: manifest.id,
      version: 1,
      source_sha256: "0000000000000000000000000000000000000000000000000000000000000000",
      env: { GITHUB_TOKEN: "gh" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });
    const { task, request } = await runAndRead(runner, store);
    assert.equal(((request.toolCredentials ?? {}) as Record<string, unknown>)[manifest.id], undefined);
    assert.ok(task.warnings.some((warning) => warning.includes("source hash")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a binding referencing a deleted credential drops fail-closed", async () => {
  const { dir, store, credentials, manifest, runner } = credentialSetup();
  try {
    credentials.delete("gh");
    const { task, request } = await runAndRead(runner, store);
    assert.equal(((request.toolCredentials ?? {}) as Record<string, unknown>)[manifest.id], undefined);
    assert.ok(task.warnings.some((warning) => warning.includes("missing credential")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rolling current_version back to the bound version restores credentials", async () => {
  const { dir, store, registry, manifest, runner } = credentialSetup();
  try {
    registry.update(manifest.id, {
      name: "syncer",
      kind: "command",
      description: "sync v2",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo synced"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    });
    assert.equal(registry.setCurrentVersion(manifest.id, 1), true);
    const { task, request } = await runAndRead(runner, store);
    assert.deepEqual((request.toolCredentials as Record<string, unknown>)[manifest.id], {
      version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      env: { GITHUB_TOKEN: { value: "gh-secret-value-123", kind: "secret" } },
    });
    assert.ok(!task.warnings.some((warning) => warning.includes("credential_binding_stale")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a disabled tool is never resolved, so it receives no credentials", async () => {
  const { dir, store, registry, manifest, runner } = credentialSetup();
  try {
    registry.setStatus(manifest.id, "disabled");
    const { request } = await runAndRead(runner, store);
    const tools = (request.tools ?? []) as Array<{ manifest: { id: string } }>;
    assert.ok(!tools.some((tool) => tool.manifest.id === manifest.id));
    assert.equal(((request.toolCredentials ?? {}) as Record<string, unknown>)[manifest.id], undefined);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildWorkerRequest omits toolCredentials when empty and includes it when present", () => {
  const task = createTask("hello");
  const creds = { tl_x: { version: 1, source_sha256: "abc", env: { TOK: { value: "v", kind: "secret" as const } } } };
  assert.ok(!("toolCredentials" in buildWorkerRequest(task, null)));
  assert.deepEqual(buildWorkerRequest(task, null, null, undefined, undefined, creds).toolCredentials, creds);
  assert.ok(!("toolCredentials" in buildWorkerRequest(task, null, null, undefined, undefined, {})));
});

test("a worker credential_warning becomes a task warning and an audit entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const credentials = new CredentialStore(join(dir, "state"));
    const event = {
      type: "credential_warning",
      warning: "credential_leaked_to_workspace",
      toolId: "tl_deadbeefcafe",
      toolName: "syncer",
      toolVersion: 1,
      envNames: ["GITHUB_TOKEN"],
      files: ["repo/.git/config"],
    };
    const script = fakeWorker(dir, `printf '%s\\n' '${JSON.stringify(event)}'\n`);
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      credentials,
    });
    const task = createTask("go");
    runner.submit(task);
    await waitDone(store, task.id);
    assert.ok(
      task.warnings.some((warning) => warning.includes("credential_leaked_to_workspace") && warning.includes("repo/.git/config")),
      JSON.stringify(task.warnings),
    );
    assert.ok(
      credentials
        .readAudit({ kind: "credential" })
        .some(
          (entry) =>
            entry.kind === "credential_leaked_to_workspace" &&
            entry.tool_id === "tl_deadbeefcafe" &&
            JSON.stringify(entry.credential_keys) === JSON.stringify(["GITHUB_TOKEN"]),
        ),
    );
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Part 4: execution-time collection-binding resolution ---

/**
 * Registry + collection + credential store with TWO pinned conversation
 * command members under ONE collection binding. The binding is written
 * directly against the credential store (same stateDir the runner reads) with
 * each member's current version + source hash, exactly as the review API would.
 */
function collectionCredentialSetup(): {
  dir: string;
  store: TaskStore;
  registry: ToolRegistry;
  collections: CollectionRegistry;
  credentials: CredentialStore;
  collectionId: string;
  manifestA: ReturnType<ToolRegistry["create"]>;
  manifestB: ReturnType<ToolRegistry["create"]>;
  runner: Runner;
} {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const store = new TaskStore(join(dir, "tasks"));
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const collections = new CollectionRegistry(join(dir, "collections"));
  const credentials = new CredentialStore(join(dir, "state"));
  const owner = { scope: "conversation" as const, rootId: "t_conv", taskId: "t_conv-1", origin: "task" };
  const manifestA = registry.create(
    {
      name: "lister",
      kind: "command",
      description: "list",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo list"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    },
    owner,
  );
  const manifestB = registry.create(
    {
      name: "creator",
      kind: "command",
      description: "create",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo create"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    },
    owner,
  );
  const collection = collections.create(
    { name: "github", description: "github tools", required_credentials: ["GITHUB_TOKEN"] },
    owner,
    { toolIds: [manifestA.id, manifestB.id] },
  );
  registry.setCollection(manifestA.id, collection.id);
  registry.setCollection(manifestB.id, collection.id);
  credentials.put({ key: "gh", value: "gh-secret-value-123", kind: "secret" });
  credentials.putCollectionBinding({
    collection_id: collection.id,
    revision: collection.revision,
    members: {
      [manifestA.id]: { version: manifestA.version, source_sha256: manifestA.provenance.sha256 },
      [manifestB.id]: { version: manifestB.version, source_sha256: manifestB.provenance.sha256 },
    },
    env: { GITHUB_TOKEN: "gh" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  const runner = new Runner({
    store,
    workspaceRoot: join(dir, "ws"),
    workerScript: fakeWorker(dir, "cat > request.json\nenv > env-dump.txt\n"),
    workerBin: "sh",
    maxWorkers: 1,
    timeout: null,
    model: null,
    mode: "print",
    unsafeNoSandbox: true,
    registry,
    toolCacheRoot: join(dir, "tool-cache"),
    credentials,
  });
  return { dir, store, registry, collections, credentials, collectionId: collection.id, manifestA, manifestB, runner };
}

const boundEnv = { GITHUB_TOKEN: { value: "gh-secret-value-123", kind: "secret" as const } };

test("a collection binding ships env to every pinned command member", async () => {
  const { dir, store, manifestA, manifestB, runner } = collectionCredentialSetup();
  try {
    const { task, request } = await runAndRead(runner, store);
    assert.equal(task.status, "succeeded");
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.deepEqual(shipped[manifestA.id], {
      version: manifestA.version,
      source_sha256: manifestA.provenance.sha256,
      env: boundEnv,
    });
    assert.deepEqual(shipped[manifestB.id], {
      version: manifestB.version,
      source_sha256: manifestB.provenance.sha256,
      env: boundEnv,
    });
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("updating one collection member drops only that member's credentials", async () => {
  const { dir, store, registry, credentials, collectionId, manifestA, manifestB, runner } = collectionCredentialSetup();
  try {
    registry.update(manifestA.id, {
      name: "lister",
      kind: "command",
      description: "list v2",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo list v2"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    });
    const { task, request } = await runAndRead(runner, store);
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(shipped[manifestA.id], undefined, "updated member is no longer pinned");
    assert.deepEqual(shipped[manifestB.id], {
      version: manifestB.version,
      source_sha256: manifestB.provenance.sha256,
      env: boundEnv,
    });
    assert.ok(
      task.warnings.some((warning) => warning.includes("credential_binding_stale") && warning.includes("lister")),
      JSON.stringify(task.warnings),
    );
    const drop = credentials
      .readAudit({ kind: "credential" })
      .find((entry) => entry.kind === "binding_stale_drop" && entry.tool_id === manifestA.id);
    assert.ok(drop, "audit records the collection-sourced drop");
    assert.equal(drop?.collection_id, collectionId);
    assert.equal(drop?.collection_revision, 1);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newly added collection member is not pinned and receives no credentials", async () => {
  const { dir, store, registry, collections, credentials, collectionId, manifestA, manifestB, runner } = collectionCredentialSetup();
  try {
    const added = registry.create(
      {
        name: "deleter",
        kind: "command",
        description: "delete",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["sh", "-c", "echo delete"], files: {} },
        required_credentials: ["GITHUB_TOKEN"],
      },
      { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
    );
    // Attach to the same collection and bump the revision, as the authoring
    // surface would; the reviewed member snapshot is unchanged.
    registry.setCollection(added.id, collectionId);
    collections.addMember(collectionId, added.id);
    const { task, request } = await runAndRead(runner, store);
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(shipped[added.id], undefined, "unpinned member receives no credentials");
    assert.ok(shipped[manifestA.id] && shipped[manifestB.id], "pinned members keep working");
    assert.ok(
      task.warnings.some((warning) => warning.includes("not pinned in the reviewed collection snapshot")),
      JSON.stringify(task.warnings),
    );
    assert.ok(
      credentials.readAudit({ kind: "credential" }).some((entry) => entry.kind === "binding_stale_drop" && entry.tool_id === added.id),
    );
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a disabled collection member is never resolved and receives no credentials", async () => {
  const { dir, store, registry, manifestA, runner } = collectionCredentialSetup();
  try {
    registry.setStatus(manifestA.id, "disabled");
    const { request } = await runAndRead(runner, store);
    const tools = (request.tools ?? []) as Array<{ manifest: { id: string } }>;
    assert.ok(!tools.some((tool) => tool.manifest.id === manifestA.id));
    assert.equal(((request.toolCredentials ?? {}) as Record<string, unknown>)[manifestA.id], undefined);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a collection binding referencing a deleted credential drops fail-closed", async () => {
  const { dir, store, credentials, manifestA, manifestB, runner } = collectionCredentialSetup();
  try {
    credentials.delete("gh");
    const { task, request } = await runAndRead(runner, store);
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(shipped[manifestA.id], undefined);
    assert.equal(shipped[manifestB.id], undefined);
    assert.ok(task.warnings.some((warning) => warning.includes("missing credential")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rolling a collection member back to its pinned version restores credentials", async () => {
  const { dir, store, registry, manifestA, runner } = collectionCredentialSetup();
  try {
    registry.update(manifestA.id, {
      name: "lister",
      kind: "command",
      description: "list v2",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo list v2"], files: {} },
      required_credentials: ["GITHUB_TOKEN"],
    });
    assert.equal(registry.setCurrentVersion(manifestA.id, manifestA.version), true);
    const { task, request } = await runAndRead(runner, store);
    assert.deepEqual(((request.toolCredentials ?? {}) as Record<string, unknown>)[manifestA.id], {
      version: manifestA.version,
      source_sha256: manifestA.provenance.sha256,
      env: boundEnv,
    });
    assert.ok(!task.warnings.some((warning) => warning.includes("credential_binding_stale")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- issue #42: an incomplete grant fails closed with a named reason ---

test("a collection grant omitting a member's required env var drops fail-closed (issue #42)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const store = new TaskStore(join(dir, "tasks"));
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const collections = new CollectionRegistry(join(dir, "collections"));
  const credentials = new CredentialStore(join(dir, "state"));
  const owner = { scope: "conversation" as const, rootId: "t_conv", taskId: "t_conv-1", origin: "task" };
  const manifest = registry.create(
    {
      name: "nextcloud-calendar-list-events",
      kind: "command",
      description: "list",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo list"], files: {} },
      required_credentials: ["NEXTCLOUD_CALDAV_URL", "NEXTCLOUD_USERNAME", "NEXTCLOUD_PASSWORD"],
    },
    owner,
  );
  // Under-declared collection: only 2 of the member's 3 required names.
  const collection = collections.create(
    { name: "nextcloud-calendar", description: "nextcloud", required_credentials: ["NEXTCLOUD_USERNAME", "NEXTCLOUD_PASSWORD"] },
    owner,
    { toolIds: [manifest.id] },
  );
  registry.setCollection(manifest.id, collection.id);
  credentials.put({ key: "nc_user", value: "calendar-user", kind: "config" });
  credentials.put({ key: "nc_pass", value: "nc-password-value-123", kind: "secret" });
  const pin = { [manifest.id]: { version: manifest.version, source_sha256: manifest.provenance.sha256 } };
  credentials.putCollectionBinding({
    collection_id: collection.id,
    revision: collection.revision,
    members: pin,
    env: { NEXTCLOUD_USERNAME: "nc_user", NEXTCLOUD_PASSWORD: "nc_pass" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  const runner = new Runner({
    store,
    workspaceRoot: join(dir, "ws"),
    workerScript: fakeWorker(dir, "cat > request.json\n"),
    workerBin: "sh",
    maxWorkers: 1,
    timeout: null,
    model: null,
    mode: "print",
    unsafeNoSandbox: true,
    registry,
    toolCacheRoot: join(dir, "tool-cache"),
    credentials,
  });
  try {
    const { task, request } = await runAndRead(runner, store);
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(shipped[manifest.id], undefined, "an incomplete grant must not ship a partial environment");
    const warning = task.warnings.find((entry) => entry.includes("credential_binding_incomplete"));
    assert.ok(warning, JSON.stringify(task.warnings));
    assert.ok(warning.includes("NEXTCLOUD_CALDAV_URL"), "the gap is named");
    assert.ok(warning.includes("credentials dropped"));
    const drop = credentials
      .readAudit({ kind: "credential" })
      .find((entry) => entry.kind === "binding_incomplete_drop" && entry.tool_id === manifest.id);
    assert.ok(drop, "audit records the incomplete drop");
    assert.equal(drop?.collection_id, collection.id);
    assert.ok(drop?.note?.includes("NEXTCLOUD_CALDAV_URL"));

    // Completing the grant (all three names) restores credentials.
    credentials.put({ key: "nc_url", value: "https://cloud.example/remote.php/dav", kind: "config" });
    credentials.putCollectionBinding({
      collection_id: collection.id,
      revision: collection.revision,
      members: pin,
      env: { NEXTCLOUD_USERNAME: "nc_user", NEXTCLOUD_PASSWORD: "nc_pass", NEXTCLOUD_CALDAV_URL: "nc_url" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });
    const second = await runAndRead(runner, store);
    const restored = (second.request.toolCredentials ?? {}) as Record<string, { env: Record<string, unknown> }>;
    assert.ok(restored[manifest.id], "a complete grant resolves");
    assert.deepEqual(Object.keys(restored[manifest.id].env).sort(), ["NEXTCLOUD_CALDAV_URL", "NEXTCLOUD_PASSWORD", "NEXTCLOUD_USERNAME"]);
    assert.ok(!second.task.warnings.some((entry) => entry.includes("credential_binding_incomplete")));
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a direct per-tool grant omitting a required env var drops fail-closed; covered tools keep working", async () => {
  const { dir, store, registry, credentials, manifest, runner } = credentialSetup();
  try {
    const needy = registry.create(
      {
        name: "needy",
        kind: "command",
        description: "needs two",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["sh", "-c", "echo needy"], files: {} },
        required_credentials: ["GITHUB_TOKEN", "ENDPOINT_URL"],
      },
      { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
    );
    credentials.putBinding({
      tool_id: needy.id,
      version: 1,
      source_sha256: needy.provenance.sha256,
      env: { GITHUB_TOKEN: "gh" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });
    const { task, request } = await runAndRead(runner, store);
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.equal(shipped[needy.id], undefined, "the incomplete direct grant is dropped");
    assert.ok(
      task.warnings.some((warning) => warning.includes("credential_binding_incomplete") && warning.includes("ENDPOINT_URL")),
      JSON.stringify(task.warnings),
    );
    // The fully covered tool is unaffected.
    assert.deepEqual(shipped[manifest.id], {
      version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      env: { GITHUB_TOKEN: { value: "gh-secret-value-123", kind: "secret" } },
    });
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collection credential_defaults supply optional env vars as config and are overridden by bound credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  const store = new TaskStore(join(dir, "tasks"));
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const collections = new CollectionRegistry(join(dir, "collections"));
  const credentials = new CredentialStore(join(dir, "state"));
  const owner = { scope: "conversation" as const, rootId: "t_conv", taskId: "t_conv-1", origin: "task" };
  const manifest = registry.create(
    {
      name: "cal_list",
      kind: "command",
      description: "list",
      input_schema: { type: "object", properties: {} },
      command: { argv: ["sh", "-c", "echo list"], files: {} },
      required_credentials: ["CAL_TOKEN", "CAL_TIMEOUT"],
    },
    owner,
  );
  const collection = collections.create(
    {
      name: "cal",
      description: "calendar",
      required_credentials: ["CAL_TOKEN", "CAL_TIMEOUT"],
      credential_defaults: { CAL_TIMEOUT: "10" },
    },
    owner,
    { toolIds: [manifest.id] },
  );
  registry.setCollection(manifest.id, collection.id);
  credentials.put({ key: "cal_tok", value: "cal-secret-token-123", kind: "secret" });
  const pin = { [manifest.id]: { version: manifest.version, source_sha256: manifest.provenance.sha256 } };
  credentials.putCollectionBinding({
    collection_id: collection.id,
    revision: 1,
    members: pin,
    env: { CAL_TOKEN: "cal_tok" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  const runner = new Runner({
    store,
    workspaceRoot: join(dir, "ws"),
    workerScript: fakeWorker(dir, "cat > request.json\n"),
    workerBin: "sh",
    maxWorkers: 1,
    timeout: null,
    model: null,
    mode: "print",
    unsafeNoSandbox: true,
    registry,
    toolCacheRoot: join(dir, "tool-cache"),
    credentials,
    collections,
  });
  try {
    const first = await runAndRead(runner, store);
    const shipped1 = (first.request.toolCredentials ?? {}) as Record<string, { env: Record<string, unknown> }>;
    assert.deepEqual(shipped1[manifest.id].env, {
      CAL_TOKEN: { value: "cal-secret-token-123", kind: "secret" },
      CAL_TIMEOUT: { value: "10", kind: "config" },
    });
    assert.ok(!first.task.warnings.some((w) => w.includes("credential_binding_incomplete")));

    // Binding CAL_TIMEOUT explicitly overrides the collection default.
    credentials.put({ key: "cal_timeout", value: "45", kind: "config" });
    credentials.putCollectionBinding({
      collection_id: collection.id,
      revision: 1,
      members: pin,
      env: { CAL_TOKEN: "cal_tok", CAL_TIMEOUT: "cal_timeout" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });
    const second = await runAndRead(runner, store);
    const shipped2 = (second.request.toolCredentials ?? {}) as Record<string, { env: Record<string, unknown> }>;
    assert.deepEqual(shipped2[manifest.id].env, {
      CAL_TOKEN: { value: "cal-secret-token-123", kind: "secret" },
      CAL_TIMEOUT: { value: "45", kind: "config" },
    });
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt stops a running worker gracefully (SIGUSR2 → cancelled, exit 0)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    // A node worker that traps SIGUSR2 like the real worker: it streams some
    // partial output, then on interrupt emits the additive `interrupted`
    // event and exits 0 (the agent loop aborted, session persisted).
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
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: process.execPath,
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    try {
      const task = runner.create("long job");
      const start = Date.now();
      while (Date.now() - start < 5000 && !task.output.includes("partial work")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(task.status, "running");
      assert.ok(task.output.includes("partial work"), "worker never became ready");
      assert.ok(runner.interrupt(task.id));
      await waitDone(store, task.id);
      assert.equal(task.status, "cancelled");
      assert.equal(task.exit_code, 0);
      // The streamed partial output survives the interrupt.
      assert.ok(task.output.includes("partial work"));
      // A finished task can no longer be interrupted.
      assert.equal(runner.interrupt(task.id), false);
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt falls back to hard cancel when the worker ignores SIGUSR2", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    // A wedged worker: ignores SIGUSR2 and never exits on its own.
    const script = fakeWorker(dir, "trap '' USR2\nsleep 30\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      interruptGraceMs: 300,
    });
    try {
      const task = runner.create("wedged job");
      const start = Date.now();
      while (Date.now() - start < 5000 && task.status !== "running") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(task.status, "running");
      assert.ok(runner.interrupt(task.id));
      await waitDone(store, task.id);
      assert.equal(task.status, "cancelled");
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt refuses queued and finished tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const quick = fakeWorker(dir, "cat >/dev/null\nprintf 'done\\n'\n");
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: quick,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
    });
    try {
      const finished = runner.create("quick");
      await waitDone(store, finished.id);
      assert.equal(finished.status, "succeeded");
      assert.equal(runner.interrupt(finished.id), false);
      assert.equal(runner.interrupt("t_nosuchtask"), false);

      // Occupy the only worker slot, then queue a second task: a queued task
      // has no worker to signal, so interrupt must refuse it (cancel works).
      const slowScript = join(dir, "slow.sh");
      writeFileSync(slowScript, "#!/bin/sh\ntrap '' USR2\nsleep 30\n");
      const slowRunner = new Runner({
        store,
        workspaceRoot: join(dir, "ws"),
        workerScript: slowScript,
        workerBin: "sh",
        maxWorkers: 1,
        timeout: null,
        model: null,
        mode: "print",
        unsafeNoSandbox: true,
      });
      try {
        const slow = slowRunner.create("slow");
        const start = Date.now();
        while (Date.now() - start < 5000 && slow.status !== "running") {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(slow.status, "running");
        const queued = slowRunner.create("queued behind slow");
        assert.equal(queued.status, "queued");
        assert.equal(slowRunner.interrupt(queued.id), false);
        assert.ok(slowRunner.cancel(queued.id));
      } finally {
        await slowRunner.close();
      }
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withAttachedFilesNote annotates the prompt with workspace paths", () => {
  const files = [
    { id: "u_0123456789ab", name: "data.csv", path: "uploads/data.csv", size: 8, content_type: "text/csv" },
    { id: "u_abcdef012345", name: "book.xlsx", path: "uploads/book-u_abcdef012345.xlsx", size: 4, content_type: "application/octet-stream" },
  ];
  assert.equal(withAttachedFilesNote("do the thing", []), "do the thing");
  const noted = withAttachedFilesNote("do the thing", files);
  assert.ok(noted.startsWith("do the thing"));
  assert.ok(noted.includes("2 files"));
  assert.ok(noted.includes("- uploads/data.csv (text/csv, 8 bytes)"));
  assert.ok(noted.includes("- uploads/book-u_abcdef012345.xlsx (application/octet-stream, 4 bytes)"));
  assert.ok(withAttachedFilesNote("x", [files[0]]).includes("1 file"));
});


// --- Wave 2: category dispatch, vision gating, tool filtering ---

function categoriesConfig(overrides: Partial<CategoriesConfig> = {}): CategoriesConfig {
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
        tools: { allow: ["browser", "files"] },
      },
      {
        id: "basic-agentic",
        description: "Do one action.",
        model: MODEL_WHITELIST[1],
        thinking_level: "medium",
        prompt_append: "Act.",
        tools: { allow: "*" },
      },
    ],
    ...overrides,
  };
}

test("buildWorkerRequest carries category extras additively", () => {
  const task = createTask("hello");
  const base = buildWorkerRequest(task, "default-model");
  assert.ok(!("category" in base));
  assert.ok(!("thinkingLevel" in base));
  assert.ok(!("appendSystemPrompt" in base));
  const extras = buildWorkerRequest(
    task,
    "default-model",
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { thinkingLevel: "high", appendSystemPrompt: ["Do it."], category: "question" },
  );
  assert.equal(extras.thinkingLevel, "high");
  assert.deepEqual(extras.appendSystemPrompt, ["Do it."]);
  assert.equal(extras.category, "question");
  const positional = buildWorkerRequest(
    task,
    "default-model",
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "low",
    ["Be concise."],
    "question",
  );
  assert.equal(positional.thinkingLevel, "low");
  assert.deepEqual(positional.appendSystemPrompt, ["Be concise."]);
  assert.equal(positional.category, "question");
});

test("user-selected category bypasses the classifier and drives worker request fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    let calls = 0;
    const classifier: ClassifierFn = async () => {
      calls++;
      return { category: "basic-agentic", confidence: 0.9, source: "classifier" };
    };
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: "openrouter/default/model",
      mode: "print",
      unsafeNoSandbox: true,
      categories: categoriesConfig(),
      classifier,
    });
    const task = createTask("explain this", { category: "question", category_source: "user" });
    runner.submit(task);
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.equal(calls, 0);
    assert.equal(task.category, "question");
    assert.equal(task.category_source, "user");
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8"));
    assert.equal(request.category, "question");
    assert.equal(request.model, MODEL_WHITELIST[0]);
    assert.equal(request.thinkingLevel, "low");
    assert.deepEqual(request.appendSystemPrompt, ["Be concise."]);
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifier dispatch applies history, hysteresis and threshold switching across turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const calls: Array<{ prompt: string; history: HistoryTurn[]; currentCategory: string | null; apiKey: string | null; imageCount: number }> = [];
    const classifier: ClassifierFn = async (input) => {
      calls.push({
        prompt: input.prompt,
        history: input.history,
        currentCategory: input.currentCategory,
        apiKey: input.apiKey,
        imageCount: input.imageCount,
      });
      if (calls.length === 1) return { category: "question", confidence: 0.9, source: "classifier" };
      if (calls.length === 2) return { category: "basic-agentic", confidence: 0.4, source: "classifier" };
      return { category: "basic-agentic", confidence: 0.95, source: "classifier" };
    };
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat >/dev/null\nprintf 'turn reply\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: "openrouter/default/model",
      mode: "print",
      unsafeNoSandbox: true,
      baseEnv: { ...process.env, OPENROUTER_API_KEY: "sk-classifier-test" },
      categories: categoriesConfig(),
      classifier,
    });
    const first = runner.create("What is the capital of France?");
    await waitDone(store, first.id);
    assert.equal(first.category, "question");
    assert.equal(first.category_source, "classifier");
    assert.equal(first.model, null, "automatic model selection must not become an explicit override");
    assert.equal(first.effective_model, MODEL_WHITELIST[0]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].history, []);
    assert.equal(calls[0].currentCategory, null);
    assert.equal(calls[0].apiKey, "sk-classifier-test");

    const second = runner.create("Now do it", { thread_id: first.id, parent_id: first.id });
    await waitDone(store, second.id);
    assert.equal(first.category, "question");
    assert.equal(second.category, "question", "low-confidence switch must be rejected by hysteresis");
    assert.equal(second.category_source, "classifier");
    assert.equal(second.effective_model, MODEL_WHITELIST[0]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].currentCategory, "question");
    assert.ok(calls[1].history.some((turn) => turn.prompt === "What is the capital of France?"));
    assert.ok(calls[1].history.some((turn) => (turn.output ?? "").includes("turn reply")));

    const third = runner.create("Do something else", { thread_id: first.id, parent_id: second.id });
    await waitDone(store, third.id);
    assert.equal(third.category, "basic-agentic");
    assert.equal(third.category_source, "classifier");
    assert.equal(third.effective_model, MODEL_WHITELIST[1]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].currentCategory, "question");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reclassify every-n-turns skips intermediate turns and inherits the category", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    let calls = 0;
    const classifier: ClassifierFn = async () => {
      calls++;
      return { category: "question", confidence: 0.9, source: "classifier" };
    };
    const config = categoriesConfig();
    config.classifier.reclassify = "every-n-turns";
    config.classifier.n_turns = 2;
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat >/dev/null\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: config,
      classifier,
    });
    const first = runner.create("one");
    await waitDone(store, first.id);
    assert.equal(calls, 1);
    assert.equal(first.category, "question");
    const second = runner.create("two", { thread_id: first.id, parent_id: first.id });
    await waitDone(store, second.id);
    assert.equal(calls, 1, "turn 2 must not call the classifier");
    assert.equal(second.category, "question");
    assert.equal(second.category_source, "inherited");
    const third = runner.create("three", { thread_id: first.id, parent_id: second.id });
    await waitDone(store, third.id);
    assert.equal(calls, 2, "turn 3 must reclassify");
    assert.equal(third.category, "question");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lineage-inherited category comes from the parent conversation without classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const parent = store.add(
      createTask("parent task", { category: "question", category_source: "classifier", status: "succeeded" }),
    );
    let calls = 0;
    const classifier: ClassifierFn = async () => {
      calls++;
      return { category: "basic-agentic", confidence: 0.9, source: "classifier" };
    };
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: categoriesConfig(),
      classifier,
    });
    const child = createTask("child task", { inherited_from: parent.id });
    runner.submit(child);
    await waitDone(store, child.id);
    assert.equal(child.status, "succeeded", child.error ?? "");
    assert.equal(calls, 0);
    assert.equal(child.category, "question");
    assert.equal(child.category_source, "inherited");
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(child), "request.json"), "utf8"));
    assert.equal(request.category, "question");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifier fallback records a warning and persists the default category/source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const classifier: ClassifierFn = async () => ({
      category: "basic-agentic",
      confidence: 0,
      source: "fallback",
      warning: "classifier request failed with HTTP 500",
    });
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: categoriesConfig(),
      classifier,
    });
    const task = runner.create("anything");
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.equal(task.category, "basic-agentic");
    assert.equal(task.category_source, "default");
    assert.ok(task.warnings.some((warning) => warning.includes("HTTP 500")), JSON.stringify(task.warnings));
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8"));
    assert.equal(request.category, "basic-agentic");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("category tool filtering runs before credentials, MCP rewriting and cache staging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const credentials = new CredentialStore(join(dir, "state"));
    const owner = { scope: "conversation" as const, rootId: "t_conv", taskId: "t_conv-1", origin: "task" };
    const allowed = registry.create(
      {
        name: "allowed-tool",
        kind: "command",
        description: "allowed",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["sh", "-c", "echo allowed"], files: { "run.sh": "#!/bin/sh\necho allowed\n" } },
        required_credentials: ["OK_TOKEN"],
      },
      owner,
    );
    const filtered = registry.create(
      {
        name: "filtered-tool",
        kind: "command",
        description: "filtered",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["sh", "-c", "echo filtered"], files: { "run.sh": "#!/bin/sh\necho filtered\n" } },
        required_credentials: ["OK_TOKEN"],
      },
      owner,
    );
    credentials.put({ key: "tok", value: "secret-value", kind: "secret" });
    for (const manifest of [allowed, filtered]) {
      credentials.putBinding({
        tool_id: manifest.id,
        version: manifest.version,
        source_sha256: manifest.provenance.sha256,
        env: { OK_TOKEN: "tok" },
        bound_by: "human",
        bound_at: "2026-01-01T00:00:00.000000+00:00",
      });
    }
    const config = categoriesConfig();
    config.categories[0].tools = { allow: ["allowed-tool"] };
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      registry,
      toolCacheRoot: join(dir, "tool-cache"),
      credentials,
      categories: config,
    });
    const task = createTask("filter tools", {
      thread_id: "t_conv",
      category: "question",
      category_source: "user",
    });
    runner.submit(task);
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded", task.error ?? "");
    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8"));
    const toolNames = (request.tools as Array<{ manifest: { name: string } }>).map((tool) => tool.manifest.name);
    assert.ok(toolNames.includes("allowed-tool"));
    assert.ok(!toolNames.includes("filtered-tool"));
    assert.ok(!toolNames.includes("codemode"));
    assert.ok(!toolNames.includes("tool_search"));
    const shipped = (request.toolCredentials ?? {}) as Record<string, unknown>;
    assert.ok(shipped[allowed.id]);
    assert.equal(shipped[filtered.id], undefined);
    const cacheRoot = join(dir, "tool-cache", "t_conv");
    assert.ok(existsSync(join(cacheRoot, allowed.id)));
    assert.ok(!existsSync(join(cacheRoot, filtered.id)));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-session plan-research -> question transition drops write and extension tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const config = categoriesConfig();
    config.categories[0].tools = { allow: ["files"] };
    config.categories.push({
      id: "plan-research",
      description: "Research and write.",
      model: MODEL_WHITELIST[1],
      thinking_level: "high",
      prompt_append: "Plan first.",
      tools: { allow: ["files", "write-note", "publish-ext", "codemode", "tool_search"] },
    });
    let calls = 0;
    const classifier: ClassifierFn = async () => {
      calls++;
      return calls === 1
        ? { category: "plan-research", confidence: 0.9, source: "classifier" }
        : { category: "question", confidence: 0.95, source: "classifier" };
    };
    const root = createTask("research and write a report", { id: "t_planresearch01" });
    const owner = { scope: "conversation" as const, rootId: root.id, taskId: root.id, origin: "human" };
    registry.create(
      {
        name: "write-note",
        kind: "command",
        description: "write a note",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["sh", "-c", "echo noted"], files: { "run.sh": "#!/bin/sh\necho noted\n" } },
      },
      owner,
    );
    registry.create(
      {
        name: "publish-ext",
        kind: "extension",
        description: "publish extension",
        extension: { entry: "ext.ts" },
        files: { "ext.ts": "export default () => {};\n" },
      },
      owner,
      { allowExtension: true },
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      registry,
      toolCacheRoot: join(dir, "tool-cache"),
      categories: config,
      classifier,
    });
    try {
      const first = runner.submit(root);
      await waitDone(store, first.id);
      assert.equal(first.status, "succeeded", first.error ?? "");
      assert.equal(first.category, "plan-research");
      assert.equal(first.category_source, "classifier");
      const firstRequest = JSON.parse(readFileSync(join(runner.workspaceFor(first), "request.json"), "utf8"));
      const firstTools = (firstRequest.tools as Array<{ manifest: { name: string } }>).map((tool) => tool.manifest.name);
      assert.ok(firstTools.includes("write-note"), JSON.stringify(firstTools));
      assert.ok(firstTools.includes("publish-ext"), JSON.stringify(firstTools));
      assert.ok(firstTools.includes("codemode"), JSON.stringify(firstTools));
      assert.ok(firstTools.includes("tool_search"), JSON.stringify(firstTools));

      const second = runner.create("just explain the conclusion", { thread_id: first.id, parent_id: first.id });
      await waitDone(store, second.id);
      assert.equal(second.status, "succeeded", second.error ?? "");
      assert.equal(second.category, "question");
      assert.equal(second.category_source, "classifier");
      assert.equal(calls, 2);
      assert.equal(runner.workspaceFor(second), runner.workspaceFor(first));
      const secondRequest = JSON.parse(readFileSync(join(runner.workspaceFor(second), "request.json"), "utf8"));
      assert.equal(secondRequest.sessionId, first.id);
      assert.equal(secondRequest.category, "question");
      const secondTools = (secondRequest.tools as Array<{ manifest: { name: string } }>).map((tool) => tool.manifest.name);
      assert.ok(!secondTools.includes("write-note"), JSON.stringify(secondTools));
      assert.ok(!secondTools.includes("publish-ext"), JSON.stringify(secondTools));
      assert.ok(!secondTools.includes("codemode"), JSON.stringify(secondTools));
      assert.ok(!secondTools.includes("tool_search"), JSON.stringify(secondTools));
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vision gating fails closed for image turns when capabilities are unsupported or unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(dir, "cat > request.json\nprintf 'ok\\n'\n");
    const makeRunner = (capabilities: ModelCapabilities) =>
      new Runner({
        store,
        workspaceRoot: join(dir, "ws"),
        workerScript: script,
        workerBin: "sh",
        maxWorkers: 1,
        timeout: null,
        model: "openrouter/text-only/model",
        mode: "print",
        unsafeNoSandbox: true,
        capabilities,
      });
    const upload = {
      id: "u_0123456789ab",
      name: "dot.png",
      size: 4,
      content_type: "image/png",
      created_at: "2026-01-01T00:00:00.000000+00:00",
    };

    // Catalog says the model is text-only -> fail closed before spawn.
    const textOnly = makeRunner(
      new ModelCapabilities({
        url: "https://example.test/models",
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              data: [{ id: "text-only/model", architecture: { input_modalities: ["text"] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch,
      }),
    );
    const unsupported = createTask("look", { uploads: [upload] });
    textOnly.submit(unsupported);
    await waitDone(store, unsupported.id);
    assert.equal(unsupported.status, "failed");
    assert.match(unsupported.error ?? "", /does not support image inputs/);
    assert.ok(!existsSync(join(textOnly.workspaceFor(unsupported), "request.json")));
    await textOnly.close();

    // Catalog unavailable -> supportsVision is null -> fail closed.
    const unavailable = makeRunner(
      new ModelCapabilities({
        url: "https://example.test/models",
        fetchFn: (async () => new Response("down", { status: 503 })) as typeof fetch,
      }),
    );
    const unknown = createTask("look", { uploads: [upload] });
    unavailable.submit(unknown);
    await waitDone(store, unknown.id);
    assert.equal(unknown.status, "failed");
    assert.match(unknown.error ?? "", /Cannot verify image support/);
    assert.ok(!existsSync(join(unavailable.workspaceFor(unknown), "request.json")));
    await unavailable.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// --- Wave 2 review fixes: policies, worker category events, catch path, history bound, worker wiring ---

test("reclassify first-turn classifies only turn 1 and inherits on later turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    let calls = 0;
    const classifier: ClassifierFn = async () => {
      calls++;
      return { category: "question", confidence: 0.9, source: "classifier" };
    };
    const config = categoriesConfig();
    config.classifier.reclassify = "first-turn";
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat >/dev/null\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: config,
      classifier,
    });
    const first = runner.create("one");
    await waitDone(store, first.id);
    assert.equal(calls, 1);
    assert.equal(first.category, "question");
    assert.equal(first.category_source, "classifier");

    const second = runner.create("two", { thread_id: first.id, parent_id: first.id });
    await waitDone(store, second.id);
    assert.equal(calls, 1, "turn 2 must not call the classifier under first-turn");
    assert.equal(second.category, "question");
    assert.equal(second.category_source, "inherited");

    const third = runner.create("three", { thread_id: first.id, parent_id: second.id });
    await waitDone(store, third.id);
    assert.equal(calls, 1, "turn 3 must not call the classifier under first-turn");
    assert.equal(third.category, "question");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker category JSONL events cannot inject unknown ids or forge provenance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const script = fakeWorker(
      dir,
      [
        "cat >/dev/null",
        "printf '%s\\n' '{\"type\":\"category\",\"id\":\"ghost\",\"source\":\"user\"}'",
        "printf '%s\\n' '{\"type\":\"category\",\"id\":\"basic-agentic\",\"source\":\"user\"}'",
        "printf '%s\\n' '{\"type\":\"category\",\"id\":\"question\",\"source\":\"classifier\"}'",
        "printf '%s\\n' '{\"type\":\"category\",\"id\":\"question\",\"source\":\"default\"}'",
      ].join("\n") + "\n",
    );
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
      categories: categoriesConfig(),
    });
    const task = runner.create("echo", { category: "question", category_source: "user" });
    await waitDone(store, task.id);
    assert.equal(task.status, "succeeded", task.error ?? "");
    assert.equal(task.category, "question", "mismatched/unknown category ids are ignored");
    assert.equal(task.category_source, "user", "worker source fields never overwrite provenance");
    await runner.close();

    // Categories disabled: even a syntactically valid category event is ignored.
    const disabledRunner = new Runner({
      store,
      workspaceRoot: join(dir, "ws-disabled"),
      workerScript: script,
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "json",
      unsafeNoSandbox: true,
    });
    const plain = createTask("no categories");
    disabledRunner.submit(plain);
    await waitDone(store, plain.id);
    assert.equal(plain.status, "succeeded", plain.error ?? "");
    assert.equal(plain.category, null);
    assert.equal(plain.category_source, null);
    await disabledRunner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchCategory catch path and injected sources never manufacture user provenance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    let calls = 0;
    let mode: "question" | "throw" | "forge-user" | "fallback-user" = "question";
    const classifier: ClassifierFn = async () => {
      calls++;
      if (mode === "throw") throw new Error("boom");
      if (mode === "forge-user") {
        return { category: "basic-agentic", confidence: 0.95, source: "user" };
      }
      if (mode === "fallback-user") {
        return { category: "basic-agentic", confidence: 0, source: "user", warning: "fallback said user" };
      }
      return { category: "question", confidence: 0.9, source: "classifier" };
    };
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat >/dev/null\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: categoriesConfig(),
      classifier,
    });
    const first = runner.create("first");
    await waitDone(store, first.id);
    assert.equal(first.category, "question");
    assert.equal(first.category_source, "classifier");

    // Classifier throws on turn 2: warning recorded, prior category retained.
    mode = "throw";
    const second = runner.create("second", { thread_id: first.id, parent_id: first.id });
    await waitDone(store, second.id);
    assert.equal(second.status, "succeeded", second.error ?? "");
    assert.equal(second.category, "question");
    assert.equal(second.category_source, "classifier");
    assert.ok(second.warnings.some((warning) => warning.includes("classifier_error: boom")));

    // Prior user category on turn 1, classifier throws on turn 2: the new turn
    // must not be stamped as user-selected.
    mode = "question";
    const root = runner.create("user root", { category: "question", category_source: "user" });
    await waitDone(store, root.id);
    assert.equal(root.category_source, "user");
    mode = "throw";
    const inherited = runner.create("user followup", { thread_id: root.id, parent_id: root.id });
    await waitDone(store, inherited.id);
    assert.equal(inherited.category, "question");
    assert.equal(inherited.category_source, "inherited");

    // An injected ClassifierFn claiming source "user" is never accepted.
    mode = "forge-user";
    const forged = runner.create("forge", { thread_id: first.id, parent_id: second.id });
    await waitDone(store, forged.id);
    assert.equal(forged.category, "basic-agentic");
    assert.equal(forged.category_source, "classifier");

    // Even a fallback-like result with source "user" is normalized away.
    mode = "fallback-user";
    const forgedFallback = runner.create("forge fallback", {
      thread_id: root.id,
      parent_id: inherited.id,
    });
    await waitDone(store, forgedFallback.id);
    assert.notEqual(forgedFallback.category_source, "user");
    assert.equal(forgedFallback.category_source, "inherited");
    assert.ok(forgedFallback.warnings.some((warning) => warning.includes("fallback said user")));
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildHistory trims oldest turns so the history array fits max_context_chars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-runner-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const root = createTask("root", { id: "t_history_root", status: "succeeded" });
    store.add(root);
    for (let index = 0; index < 4; index++) {
      const prior = createTask(`old prompt ${index} ${"x".repeat(80)}`, {
        thread_id: root.id,
        parent_id: root.id,
        status: "succeeded",
        output: `assistant reply ${index}`,
      });
      store.add(prior);
    }
    let captured: HistoryTurn[] = [];
    const classifier: ClassifierFn = async (input) => {
      captured = input.history;
      return { category: "question", confidence: 0.9, source: "classifier" };
    };
    const config = categoriesConfig();
    config.classifier.max_context_chars = 220;
    const runner = new Runner({
      store,
      workspaceRoot: join(dir, "ws"),
      workerScript: fakeWorker(dir, "cat >/dev/null\nprintf 'ok\\n'\n"),
      workerBin: "sh",
      maxWorkers: 1,
      timeout: null,
      model: null,
      mode: "print",
      unsafeNoSandbox: true,
      categories: config,
      classifier,
    });
    const current = runner.create("now", { thread_id: root.id, parent_id: root.id });
    await waitDone(store, current.id);
    assert.equal(current.status, "succeeded", current.error ?? "");
    assert.ok(captured.length > 0 && captured.length < 4, `expected trimmed history, got ${captured.length}`);
    assert.ok(captured.some((turn) => turn.prompt.includes("old prompt 3")));
    assert.ok(!captured.some((turn) => turn.prompt.includes("old prompt 0")));
    const excerpt = buildHistoryExcerpt(captured, config.classifier.max_context_chars);
    assert.ok(excerpt.length <= config.classifier.max_context_chars);
    assert.equal(excerpt.startsWith("…"), false, "trimmed turns fit without excerpt truncation");
    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker gates extensions by request.tools, restores them after a narrow turn, and wires category extras", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-worker-"));
  const agentDir = join(dir, "pi");
  mkdirSync(agentDir, { recursive: true });
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw ? JSON.parse(raw) : null);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const base = {
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "custom/model",
      };
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        openrouter: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "OPENROUTER_API_KEY",
          api: "openai-completions",
          models: [
            {
              id: "custom/model",
              name: "Custom",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8192,
              maxTokens: 1024,
              thinkingLevels: ["off", "minimal", "low", "medium", "high"],
            },
          ],
        },
      },
    }),
  );
  // Activate codemode/tool_search when registered, so the model request body
  // directly reveals whether the worker loaded each extension.
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultTools: ["read", "codemode", "tool_search"] }),
  );
  const workerScript = join(import.meta.dirname, "..", "src", "worker.ts");
  const runWorker = async (request: Record<string, unknown>, subdir: string) => {
    const workspace = join(dir, subdir);
    mkdirSync(workspace, { recursive: true });
    const before = bodies.length;
    const child = spawn(process.execPath, ["--experimental-strip-types", workerScript], {
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end(
      JSON.stringify({
        prompt: "hi",
        model: "openrouter/custom/model",
        sessionId: `s_${subdir}`,
        apiKey: "sk-worker-test",
        ...request,
      }),
    );
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`worker timed out: ${stderr}`));
      }, 15_000);
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    return { code, stdout, stderr, requests: bodies.slice(before) as any[] };
  };
  const toolNames = (body: any): string[] => (body.tools ?? []).map((tool: any) => tool.function?.name);
  try {
    // No request.tools (direct/dev invocation): legacy behaviour loads both;
    // appendSystemPrompt, thinkingLevel and the category event are wired.
    const direct = await runWorker(
      {
        appendSystemPrompt: ["EXTRA SYSTEM SECTION"],
        thinkingLevel: "high",
        category: "question",
      },
      "direct",
    );
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(direct.requests.length, 1);
    const directBody = direct.requests[0];
    const directNames = toolNames(directBody);
    assert.ok(directNames.includes("codemode"), `expected codemode in ${directNames}`);
    assert.ok(directNames.includes("tool_search"), `expected tool_search in ${directNames}`);
    const systemMessage = directBody.messages.find((message: any) => message.role === "system");
    assert.match(String(systemMessage?.content ?? ""), /EXTRA SYSTEM SECTION/);
    assert.deepEqual(directBody.reasoning, { effort: "high" });
    const categoryEvent = direct.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((event) => event?.type === "category");
    assert.deepEqual(categoryEvent, { type: "category", id: "question" });

    // request.tools supplied without codemode/tool_search: both stay unloaded.
    const stripped = await runWorker({ tools: [] }, "stripped");
    assert.equal(stripped.code, 0, stripped.stderr);
    const strippedNames = toolNames(stripped.requests[0]);
    assert.ok(!strippedNames.includes("codemode"), `unexpected codemode in ${strippedNames}`);
    assert.ok(!strippedNames.includes("tool_search"), `unexpected tool_search in ${strippedNames}`);
    assert.ok(strippedNames.includes("read"), `expected core read tool in ${strippedNames}`);

    // request.tools with only codemode: codemode loads, tool_search does not.
    const codemodeManifest = builtinManifests({}).find((manifest) => manifest.id === "builtin:codemode");
    assert.ok(codemodeManifest);
    const partial = await runWorker(
      { tools: [{ manifest: codemodeManifest, cachePath: null }] },
      "partial",
    );
    assert.equal(partial.code, 0, partial.stderr);
    const partialNames = toolNames(partial.requests[0]);
    assert.ok(partialNames.includes("codemode"), `expected codemode in ${partialNames}`);
    assert.ok(!partialNames.includes("tool_search"), `unexpected tool_search in ${partialNames}`);

    // A command tool removed by a narrow follow-up must become active again
    // when a later turn includes it in request.tools. All three workers reopen
    // the same session in the same workspace, reproducing category changes
    // across turns rather than merely testing a fresh session.
    const commandTool = {
      manifest: {
        id: "tl_000000000070",
        name: "session_echo",
        version: 1,
        kind: "command",
        description: "session restoration regression tool",
        scope: "global",
        status: "active",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["echo", "restored"], files: {} },
        provenance: { task_id: null, root_id: null, origin: "human", created_at: "now", sha256: "test" },
      },
      cachePath: null,
    };
    const subagentManifest = builtinManifests({}, undefined, { enabledExtensions: new Set(["subagent"]) }).find(
      (manifest) => manifest.id === "builtin:subagent",
    );
    assert.ok(subagentManifest);
    const wideTools = [commandTool, { manifest: subagentManifest, cachePath: null }];
    const wideFirst = await runWorker({ tools: wideTools }, "restore");
    const narrow = await runWorker({ tools: [] }, "restore");
    const wideAgain = await runWorker({ tools: wideTools }, "restore");
    assert.equal(wideFirst.code, 0, wideFirst.stderr);
    assert.equal(narrow.code, 0, narrow.stderr);
    assert.equal(wideAgain.code, 0, wideAgain.stderr);
    for (const name of ["session_echo", "subagent"]) {
      assert.ok(toolNames(wideFirst.requests[0]).includes(name), `first wide turn omitted ${name}`);
      assert.ok(!toolNames(narrow.requests[0]).includes(name), `narrow turn retained ${name}`);
      assert.ok(
        toolNames(wideAgain.requests[0]).includes(name),
        `${name} stayed inactive after restoration: ${toolNames(wideAgain.requests[0])}`,
      );
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
