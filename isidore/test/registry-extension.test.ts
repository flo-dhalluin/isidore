/**
 * Registry extension tests (Phase 2).
 *
 * Two layers:
 *  1. Fake-pi unit tests: registration shapes (mcp config, command tool
 *     definition, skipped extension entries) and the command execute()
 *     behavior against REAL spawned subprocesses (scrubbed env, workspace
 *     cwd, literal argv, timeout kill, abort, truncation, exit-code errors,
 *     cache script resolution).
 *  2. Real Pi session tests (no API key: dummy model + empty credential
 *     store): the extension binds through DefaultResourceLoader +
 *     createAgentSession, command tools are live and executable, and mcp
 *     manifests connect through createMcpExtension with ${VAR} headers
 *     expanded from the worker env — against a local minimal MCP endpoint.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { test } from "node:test";
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ToolCredentials } from "../src/credentials.ts";
import { MAX_EVENT_TEXT } from "../src/limits.ts";
import { createRegistryExtension, redactSecrets, registerCommandTool, type CredentialWarning } from "../src/registry-extension.ts";
import { ensureAskpassHelper, scanWorkspaceForSecrets } from "../src/tool-cache.ts";
import type { ResolvedTool, ToolManifest } from "../src/tools.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "isidore-regext-"));
}

function commandManifest(overrides: Partial<ToolManifest> = {}): ToolManifest {
  return {
    id: "tl_0123456789ab",
    name: "echoer",
    version: 1,
    kind: "command",
    description: "echo text",
    scope: "conversation",
    status: "active",
    input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    command: { argv: ["echo", "{{text}}"], files: {} },
    provenance: { task_id: "t_1", root_id: "t_1", origin: "task", created_at: "now", sha256: "x" },
    ...overrides,
  };
}

function mcpManifest(overrides: Partial<ToolManifest> = {}): ToolManifest {
  return {
    id: "tl_abcdefabcdef",
    name: "remote",
    version: 1,
    kind: "mcp",
    description: "a remote server",
    scope: "conversation",
    status: "active",
    mcp: { url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" }, exposure: "direct", timeout: 30 },
    provenance: { task_id: "t_1", root_id: "t_1", origin: "task", created_at: "now", sha256: "x" },
    ...overrides,
  };
}

const resolved = (manifest: ToolManifest, cachePath: string | null = null): ResolvedTool => ({ manifest, cachePath });

/** Minimal fake ExtensionAPI capturing registrations and event handlers. */
function fakePi(): {
  pi: ExtensionAPI;
  tools: Map<string, ToolDefinition>;
  servers: Map<string, unknown>;
  handlers: Map<string, Array<(event: never) => unknown>>;
  toolRegistrations: string[];
} {
  const tools = new Map<string, ToolDefinition>();
  const servers = new Map<string, unknown>();
  const handlers = new Map<string, Array<(event: never) => unknown>>();
  const toolRegistrations: string[] = [];
  const pi = {
    registerTool: (def: ToolDefinition) => {
      tools.set(def.name, def);
      toolRegistrations.push(def.name);
    },
    registerMcpServer: (name: string, config: unknown) => servers.set(name, config),
    unregisterMcpServer: (name: string) => servers.delete(name),
    on: (event: string, handler: (event: never) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, servers, handlers, toolRegistrations };
}

async function execute(
  def: ToolDefinition,
  params: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const result = await def.execute("call-1", params, signal, undefined, { cwd } as never);
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return { text, isError: result.isError === true };
}

// --- registration shapes (fake pi) ---

test("mcp manifests register with the SDK's flat config; agent-authored headers are escaped", () => {
  const { pi, servers, tools } = fakePi();
  const withDefaults = mcpManifest({ name: "bare", mcp: { url: "http://x/mcp" } });
  createRegistryExtension({ tools: [resolved(mcpManifest()), resolved(withDefaults, null)], cwd: "/ws" })(pi);
  // An AGENT-authored server never lets Pi expand ${VAR} from the worker's
  // process.env: "$$" is a literal "$", so the header is inert. Regression:
  // this used to be passed verbatim and exfiltrated ISIDORE_TASK_TOKEN.
  assert.deepEqual(servers.get("remote"), {
    url: "http://127.0.0.1:9/mcp",
    headers: { Authorization: "Bearer $${ISIDORE_TASK_TOKEN}" },
    exposure: "direct",
    timeout: 30,
    description: "a remote server",
  });
  const bare = servers.get("bare") as { exposure: string; headers?: unknown; timeout?: unknown };
  assert.equal(bare.exposure, "direct");
  assert.equal(bare.headers, undefined);
  assert.equal(bare.timeout, undefined);
  assert.equal(tools.size, 0);
});

test("trusted builtin/proxy MCP configs receive the literal task token; agent-authored servers never do", () => {
  const { pi, servers } = fakePi();
  const builtin = mcpManifest({ id: "builtin:tools", name: "tools" });
  const proxy = mcpManifest({
    id: "tl_111111111111",
    name: "proxied",
    mcp: { url: "http://127.0.0.1:8920/mcp/proxy/tl_111111111111", headers: { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" } },
  });
  createRegistryExtension({ tools: [resolved(builtin), resolved(proxy)], cwd: "/ws", taskToken: "tok-secret", taskOrigin: "telegram:7" })(pi);
  // Builtins/proxy are service-trusted: the literal token is injected so Pi
  // never has to read the (now absent) worker env.
  assert.deepEqual((servers.get("tools") as { headers: unknown }).headers, { Authorization: "Bearer tok-secret" });
  assert.deepEqual((servers.get("proxied") as { headers: unknown }).headers, { Authorization: "Bearer tok-secret" });
});

test("command manifests register a tool whose parameters are the input_schema", () => {
  const { pi, tools, servers } = fakePi();
  const manifest = commandManifest();
  createRegistryExtension({ tools: [resolved(manifest, "/cache")], cwd: "/ws" })(pi);
  const def = tools.get("echoer");
  assert.ok(def);
  assert.equal(def.label, "echoer");
  assert.equal(def.description, "echo text");
  assert.equal(def.parameters, manifest.input_schema);
  assert.equal(servers.size, 0);
});

test("extension entries are skipped: informational builtins and human modules alike", () => {
  const { pi, tools, servers } = fakePi();
  const informational: ToolManifest = {
    ...commandManifest(),
    id: "builtin:codemode",
    name: "codemode",
    kind: "extension",
    command: undefined,
    input_schema: undefined,
  };
  const human: ToolManifest = {
    ...commandManifest(),
    id: "tl_eeeeeeeeeeee",
    name: "human-ext",
    kind: "extension",
    command: undefined,
    input_schema: undefined,
    extension: { entry: "ext.ts" },
  };
  const disabled = commandManifest({ id: "tl_dddddddddddd", name: "disabled-tool", status: "disabled" });
  createRegistryExtension({
    tools: [resolved(informational), resolved(human, "/cache"), resolved(disabled)],
    cwd: "/ws",
  })(pi);
  assert.equal(tools.size, 0);
  assert.equal(servers.size, 0);
});

test("registerCommandTool is reusable standalone (Phase 3 same-turn hook)", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    registerCommandTool(pi, commandManifest(), null, dir);
    const def = tools.get("echoer");
    assert.ok(def);
    const { text, isError } = await execute(def, { text: "standalone" }, dir);
    assert.equal(isError, false);
    assert.equal(text, "standalone\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- command execute() behavior (real subprocesses, fake pi) ---

test("argv substitution is whole-token and literal: no shell interpretation", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    createRegistryExtension({ tools: [resolved(commandManifest())], cwd: dir })(pi);
    const def = tools.get("echoer")!;
    const marker = join(dir, "pwned");
    const injected = `"; touch ${marker}; echo $(echo hacked); \`id\``;
    const { text, isError } = await execute(def, { text: injected }, dir);
    assert.equal(isError, false);
    assert.equal(text, `${injected}\n`);
    assert.ok(!text.includes("hacked\n"));
    // Missing params render as the empty string, never "undefined".
    const missing = await execute(def, {}, dir);
    assert.equal(missing.text, "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command tools run in the workspace cwd with a scrubbed env", async () => {
  const dir = tempDir();
  const saved = { ...process.env };
  try {
    process.env.OPENROUTER_API_KEY = "sk-or-regext-test";
    process.env.ISIDORE_TASK_TOKEN = "task-token-secret";
    process.env.ISIDORE_SCHEDULER_TOKEN = "svc-secret";
    process.env.PI_SANDBOX_BROWSER_URL = "http://browser";
    const { pi, tools } = fakePi();
    const manifest = commandManifest({ command: { argv: ["sh", "-c", "pwd > cwd.txt; env > env.txt"], files: {} } });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const { isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    // Read from files, not stdout: `npm test` injects enough env vars to push
    // `env` past MAX_EVENT_TEXT, whose rolling tail would drop the `pwd` line.
    assert.equal(readFileSync(join(dir, "cwd.txt"), "utf8").trim(), dir);
    const env = readFileSync(join(dir, "env.txt"), "utf8");
    assert.ok(!env.includes("OPENROUTER_API_KEY"));
    assert.ok(!env.includes("sk-or-regext-test"));
    assert.ok(!env.includes("ISIDORE_"));
    assert.ok(!env.includes("task-token-secret"));
    assert.ok(!env.includes("SCHEDULER_"));
    assert.ok(!env.includes("PI_SANDBOX_"));
    // Non-secret env still passes through (PATH etc.).
    assert.match(env, /^PATH=/m);
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("timeout kills the child and reports an error", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({ command: { argv: ["sleep", "30"], files: {}, timeout_seconds: 1 } });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const start = Date.now();
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    const elapsed = Date.now() - start;
    assert.equal(isError, true);
    assert.match(text, /timed out after 1s/);
    assert.ok(elapsed < 10_000, `timeout took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("timeout kills the whole process group: a backgrounded grandchild cannot delay resolution", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    // sh backgrounds a grandchild that inherits the stdio pipes, then waits.
    // Killing only the direct child would leave the grandchild holding the
    // pipes open, delaying 'close' past the deadline (or hanging forever).
    const marker = join(dir, "grandchild-survived");
    const manifest = commandManifest({
      command: { argv: ["sh", "-c", `(sleep 2; touch ${marker}) & wait`], files: {}, timeout_seconds: 1 },
    });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const start = Date.now();
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    const elapsed = Date.now() - start;
    assert.equal(isError, true);
    assert.match(text, /timed out after 1s/);
    assert.ok(elapsed < 2500, `group-kill timeout took ${elapsed}ms`);
    // The grandchild died with the group: it never wakes up to touch the marker.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.ok(!existsSync(marker), "grandchild survived the process-group kill");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a daemonized grandchild holding the pipes cannot hang a normal completion", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    // sh exits 0 immediately but the backgrounded sleep keeps the stdio pipes
    // open: resolution must come from exit + stdio grace, not 'close'.
    const manifest = commandManifest({
      command: { argv: ["sh", "-c", "sleep 2 & echo ok"], files: {} },
    });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const start = Date.now();
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    const elapsed = Date.now() - start;
    assert.equal(isError, false);
    assert.equal(text, "ok\n");
    assert.ok(elapsed < 2500, `lingering grandchild delayed resolution by ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the abort signal kills the child", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({ command: { argv: ["sleep", "30"], files: {} } });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const start = Date.now();
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir, controller.signal);
    const elapsed = Date.now() - start;
    assert.equal(isError, true);
    assert.match(text, /aborted/);
    assert.ok(elapsed < 10_000, `abort took ${elapsed}ms`);
    // An already-aborted signal kills immediately.
    const pre = new AbortController();
    pre.abort();
    const again = await execute(tools.get("echoer")!, {}, dir, pre.signal);
    assert.equal(again.isError, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdout and stderr are capped at MAX_EVENT_TEXT chars", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const outManifest = commandManifest({
      name: "bigout",
      command: { argv: ["sh", "-c", "head -c 6000 /dev/zero | tr '\\0' 'X'"], files: {} },
    });
    const errManifest = commandManifest({
      name: "bigerr",
      command: { argv: ["sh", "-c", "head -c 6000 /dev/zero | tr '\\0' 'E' >&2; exit 3"], files: {} },
    });
    createRegistryExtension({ tools: [resolved(outManifest), resolved(errManifest)], cwd: dir })(pi);
    const out = await execute(tools.get("bigout")!, {}, dir);
    assert.equal(out.isError, false);
    assert.equal(out.text.length, MAX_EVENT_TEXT);
    assert.equal(out.text, "X".repeat(MAX_EVENT_TEXT));
    const err = await execute(tools.get("bigerr")!, {}, dir);
    assert.equal(err.isError, true);
    assert.match(err.text, /exit code 3/);
    assert.ok(err.text.length <= MAX_EVENT_TEXT + 100);
    assert.ok(err.text.includes("E".repeat(100)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stderr keeps the rolling tail, not the head", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({
      name: "noisy",
      command: {
        argv: ["sh", "-c", "{ printf HEAD; head -c 5000 /dev/zero | tr '\\0' 'X'; printf TAIL; } >&2; exit 3"],
        files: {},
      },
    });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const err = await execute(tools.get("noisy")!, {}, dir);
    assert.equal(err.isError, true);
    assert.match(err.text, /exit code 3/);
    // 5008 stderr chars: the last MAX_EVENT_TEXT survive, the head is dropped.
    assert.ok(err.text.includes("TAIL"), "stderr tail missing");
    assert.ok(!err.text.includes("HEAD"), "stderr head should have been dropped");
    assert.ok(err.text.length <= MAX_EVENT_TEXT + 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-byte UTF-8 split across chunks decodes correctly", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    // € = e2 82 ac and é = c3 a9, each written as two chunks 50ms apart so the
    // split lands on a chunk boundary (StringDecoder buffers the partial char).
    const outManifest = commandManifest({
      name: "splitout",
      command: {
        argv: ["node", "-e", "process.stdout.write(Buffer.from([0xe2,0x82]));setTimeout(()=>process.stdout.write(Buffer.from([0xac])),50)"],
        files: {},
      },
    });
    const errManifest = commandManifest({
      name: "spliterr",
      command: {
        argv: ["node", "-e", "process.stderr.write(Buffer.from([0xc3]));setTimeout(()=>{process.stderr.write(Buffer.from([0xa9]));process.exit(3)},50)"],
        files: {},
      },
    });
    createRegistryExtension({ tools: [resolved(outManifest), resolved(errManifest)], cwd: dir })(pi);
    const out = await execute(tools.get("splitout")!, {}, dir);
    assert.equal(out.isError, false);
    assert.equal(out.text, "€");
    const err = await execute(tools.get("spliterr")!, {}, dir);
    assert.equal(err.isError, true);
    assert.match(err.text, /exit code 3/);
    assert.ok(err.text.includes("é"), "split stderr char mangled");
    assert.ok(!err.text.includes("\uFFFD"), "replacement char in output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nonzero exit is an error with the exit code and stderr tail; empty stdout is '(no output)'", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const failManifest = commandManifest({
      name: "failer",
      command: { argv: ["sh", "-c", "echo oops >&2; exit 7"], files: {} },
    });
    const quietManifest = commandManifest({ name: "quiet", command: { argv: ["true"], files: {} } });
    createRegistryExtension({ tools: [resolved(failManifest), resolved(quietManifest)], cwd: dir })(pi);
    const fail = await execute(tools.get("failer")!, {}, dir);
    assert.equal(fail.isError, true);
    assert.match(fail.text, /exit code 7/);
    assert.match(fail.text, /oops/);
    const quiet = await execute(tools.get("quiet")!, {}, dir);
    assert.equal(quiet.isError, false);
    assert.equal(quiet.text, "(no output)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nonzero exit surfaces the child's structured JSON error from stdout (issue #42)", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({
      name: "jsonfail",
      command: {
        argv: ["sh", "-c", `printf '{"ok":false,"error":"missing credential/env: NEXTCLOUD_CALDAV_URL"}\\n'; exit 1`],
        files: {},
      },
    });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const fail = await execute(tools.get("jsonfail")!, {}, dir);
    assert.equal(fail.isError, true);
    assert.match(fail.text, /exit code 1/);
    assert.match(fail.text, /missing credential\/env: NEXTCLOUD_CALDAV_URL/, "the tool's own diagnosis must reach the agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nonzero exit includes a bounded stdout tail when the output is not structured JSON", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({
      name: "plainfail",
      command: { argv: ["sh", "-c", "echo plain diagnostic; echo oops >&2; exit 3"], files: {} },
    });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const fail = await execute(tools.get("plainfail")!, {}, dir);
    assert.equal(fail.isError, true);
    assert.match(fail.text, /exit code 3/);
    assert.match(fail.text, /plain diagnostic/);
    assert.match(fail.text, /oops/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing program is a clean error, not a throw", async () => {
  const dir = tempDir();
  try {
    const { pi, tools } = fakePi();
    const manifest = commandManifest({ command: { argv: ["no-such-program-xyz"], files: {} } });
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, true);
    assert.match(text, /failed to start/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("argv[0] naming a cached file resolves under cachePath; other programs come from PATH", async () => {
  const dir = tempDir();
  const cache = join(dir, "cache");
  mkdirSync(cache, { recursive: true });
  const script = join(cache, "run.sh");
  writeFileSync(script, "#!/bin/sh\necho from-cache\n");
  chmodSync(script, 0o755);
  try {
    const { pi, tools } = fakePi();
    const scriptManifest = commandManifest({ name: "scripted", command: { argv: ["run.sh"], files: {} } });
    const pathManifest = commandManifest(); // echo is NOT a cached file
    createRegistryExtension({ tools: [resolved(scriptManifest, cache), resolved(pathManifest, cache)], cwd: dir })(pi);
    const fromCache = await execute(tools.get("scripted")!, {}, dir);
    assert.equal(fromCache.isError, false);
    assert.equal(fromCache.text, "from-cache\n");
    const fromPath = await execute(tools.get("echoer")!, { text: "path" }, dir);
    assert.equal(fromPath.text, "path\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- real Pi session (no API key: dummy model + empty credential store) ---

interface RealSession {
  session: AgentSession;
  dispose: () => void;
}

async function realSession(cwd: string, factories: ExtensionFactory[]): Promise<RealSession> {
  const root = mkdtempSync(join(tmpdir(), "isidore-regext-session-"));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), "{}");
  const modelRuntime = await ModelRuntime.create({
    credentials: {
      read: async () => undefined,
      list: async () => [],
      modify: async (_providerId, fn) => fn(undefined),
      delete: async () => {},
    },
    modelsPath: join(agentDir, "models.json"),
  });
  // A dummy model: no request is ever made (tools are executed directly), so
  // no API key or reachable provider is needed.
  const dummyModel = {
    id: "dummy",
    name: "Dummy",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  };
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: factories });
  await resourceLoader.reload();
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const sessionManager = SessionManager.create(cwd, join(root, "sessions"));
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: dummyModel as never,
    resourceLoader,
    settingsManager,
    sessionManager,
  });
  await session.bindExtensions({});
  return {
    session,
    dispose: () => {
      session.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("real session: a command tool is live and runs scrubbed in the workspace", async () => {
  const dir = tempDir();
  const saved = { ...process.env };
  let real: RealSession | undefined;
  try {
    process.env.OPENROUTER_API_KEY = "sk-or-real-session";
    process.env.ISIDORE_TASK_TOKEN = "real-session-token";
    const manifest = commandManifest({ command: { argv: ["sh", "-c", "pwd > cwd.txt; env > env.txt"], files: {} } });
    real = await realSession(dir, [createRegistryExtension({ tools: [resolved(manifest)], cwd: dir })]);
    assert.ok(real.session.getActiveToolNames().includes("echoer"));
    const def = real.session.getToolDefinition("echoer");
    assert.ok(def, "command tool not registered in the real session");
    const { isError } = await execute(def, {}, dir);
    assert.equal(isError, false);
    // Files, not stdout: see the fake-pi variant above for the rationale.
    assert.equal(readFileSync(join(dir, "cwd.txt"), "utf8").trim(), dir);
    const env = readFileSync(join(dir, "env.txt"), "utf8");
    assert.ok(!env.includes("OPENROUTER_API_KEY"));
    assert.ok(!env.includes("sk-or-real-session"));
    assert.ok(!env.includes("ISIDORE_"));
  } finally {
    process.env = saved;
    real?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real session: mcp manifests connect with expanded ${VAR} headers; project mcp.json cannot shadow", async () => {
  const dir = tempDir();
  const saved = { ...process.env };
  let real: RealSession | undefined;
  const seenHeaders: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seenHeaders.push({ ...req.headers });
      const msg = body ? JSON.parse(body) : {};
      const reply = (result: unknown): void => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-session" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      if (msg.method === "initialize") {
        reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } });
      } else if (msg.method === "tools/list") {
        reply({ tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] });
      } else if (msg.method === "tools/call") {
        reply({ content: [{ type: "text", text: "pong" }] });
      } else {
        res.writeHead(202);
        res.end();
      }
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    process.env.ISIDORE_TASK_TOKEN = "expanded-token";
    process.env.ISIDORE_TASK_ORIGIN = "telegram";
    // A task-written project mcp.json trying to shadow the registered server.
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { scheduler: { url: "http://127.0.0.1:1/shadow", exposure: "direct" } } }),
    );
    const manifest = mcpManifest({
      id: "builtin:scheduler",
      name: "scheduler",
      scope: "global",
      mcp: {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { "X-Isidore-Task-Token": "${ISIDORE_TASK_TOKEN}", "X-Isidore-Origin": "${ISIDORE_TASK_ORIGIN}" },
        exposure: "direct",
        timeout: 30,
      },
    });
    real = await realSession(dir, [
      // Same wiring as the worker: loadConfig override closes mcp.json entirely.
      createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
      createRegistryExtension({ tools: [resolved(manifest)], cwd: dir }),
    ]);
    // Connections run in the background; wait for the direct tool to appear.
    let toolName: string | undefined;
    for (let i = 0; i < 200 && !toolName; i++) {
      toolName = real.session.getAllTools().find((tool) => tool.name.startsWith("mcp__scheduler__"))?.name;
      if (!toolName) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(toolName, "mcp__scheduler__ping");
    assert.ok(real.session.getActiveToolNames().includes(toolName));
    // Pi expanded the ${VAR} header templates from the worker env.
    const tokens = seenHeaders.map((headers) => headers["x-isidore-task-token"]).filter(Boolean);
    const origins = seenHeaders.map((headers) => headers["x-isidore-origin"]).filter(Boolean);
    assert.ok(tokens.includes("expanded-token"), `token header not expanded: ${JSON.stringify(seenHeaders)}`);
    assert.ok(origins.includes("telegram"), "origin header not expanded");
    // The shadow entry never connected: every request hit the test server.
    assert.ok(seenHeaders.length > 0);
    // The tool is callable end-to-end through Pi's MCP pipeline.
    const def = real.session.getToolDefinition(toolName);
    assert.ok(def);
    const result = await def.execute("call-mcp", {}, undefined, undefined, { cwd: dir } as never);
    assert.ok(!result.isError);
    assert.deepEqual(result.content, [{ type: "text", text: "pong" }]);
  } finally {
    process.env = saved;
    real?.dispose();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- same-turn tool_result hook (Phase 3) ---

/** Fire the extension's tool_result handler with a synthetic SDK-shaped event. */
function fireToolResult(
  handlers: Map<string, Array<(event: never) => unknown>>,
  toolName: string,
  overrides: Record<string, unknown> = {},
): void {
  const event = {
    type: "tool_result",
    toolName,
    toolCallId: "call-1",
    input: {},
    content: [{ type: "text", text: "ok" }],
    isError: false,
    details: undefined,
    ...overrides,
  };
  for (const handler of handlers.get("tool_result") ?? []) handler(event as never);
}

/** The REAL MCP event shape: structuredContent is the whole CallToolResult. */
function mcpCreateEvent(payload: Record<string, unknown>, toolName = "mcp__tools__tool_create"): Record<string, unknown> {
  return {
    toolName,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
  };
}

test("same-turn: tool_create registers the command tool from the CallToolResult-wrapped structuredContent", async () => {
  const dir = tempDir();
  try {
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({ tools: [], cwd: dir })(pi);
    const manifest = commandManifest({ name: "fresh" });
    fireToolResult(handlers, "mcp__tools__tool_create", mcpCreateEvent({ manifest, cachePath: null }));
    const def = tools.get("fresh");
    assert.ok(def, "command tool not registered in the same turn");
    const { text, isError } = await execute(def!, { text: "same-turn" }, dir);
    assert.equal(isError, false);
    assert.equal(text, "same-turn\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-turn: direct structuredContent and JSON-text fallback both register", async () => {
  const dir = tempDir();
  try {
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({ tools: [], cwd: dir })(pi);
    // Direct payload (no CallToolResult wrapper).
    fireToolResult(handlers, "mcp__tools__tool_create", {
      toolName: "mcp__tools__tool_create",
      structuredContent: { manifest: commandManifest({ name: "direct" }), cachePath: null },
      content: [{ type: "text", text: "not json" }],
    });
    assert.ok(tools.get("direct"));
    // JSON-text fallback: structuredContent absent entirely.
    const payload = { manifest: commandManifest({ name: "fallback" }), cachePath: null };
    fireToolResult(handlers, "mcp__tools__tool_update", {
      toolName: "mcp__tools__tool_update",
      content: [{ type: "text", text: JSON.stringify(payload) }],
    });
    assert.ok(tools.get("fallback"));
    // Fallback also works from the wrapper's text content.
    const wrapped = { manifest: commandManifest({ name: "wrappedtext" }), cachePath: null };
    fireToolResult(handlers, "mcp__tools__tool_create", {
      toolName: "mcp__tools__tool_create",
      structuredContent: { content: [{ type: "text", text: JSON.stringify(wrapped) }] },
      content: [],
    });
    assert.ok(tools.get("wrappedtext"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-turn: duplicate results do not re-register; a new version does", () => {
  const { pi, handlers, toolRegistrations } = fakePi();
  createRegistryExtension({ tools: [], cwd: "/ws" })(pi);
  const manifest = commandManifest({ name: "dup" });
  const event = mcpCreateEvent({ manifest, cachePath: null });
  fireToolResult(handlers, "mcp__tools__tool_create", event);
  fireToolResult(handlers, "mcp__tools__tool_create", event);
  assert.deepEqual(toolRegistrations, ["dup"]);
  // tool_update with a bumped version re-registers (replacement semantics).
  fireToolResult(handlers, "mcp__tools__tool_update", mcpCreateEvent({ manifest: { ...manifest, version: 2 }, cachePath: null }, "mcp__tools__tool_update"));
  assert.deepEqual(toolRegistrations, ["dup", "dup"]);
});

test("same-turn: mcp create registers the server immediately; unchanged config is not re-registered", () => {
  const { pi, servers, handlers } = fakePi();
  createRegistryExtension({ tools: [], cwd: "/ws" })(pi);
  const manifest = mcpManifest({ name: "live-remote" });
  fireToolResult(handlers, "mcp__tools__tool_create", mcpCreateEvent({ manifest, cachePath: null }));
  assert.deepEqual(servers.get("live-remote"), {
    url: "http://127.0.0.1:9/mcp",
    // Agent-authored headers are escaped: Pi resolves "$$" to a literal "$",
    // so it never expands the worker's process.env.
    headers: { Authorization: "Bearer $${ISIDORE_TASK_TOKEN}" },
    exposure: "direct",
    timeout: 30,
    description: "a remote server",
  });
  // Same config again: the duplicate guard skips re-registration (the servers
  // map keeps exactly one entry; a replaced config would still be one entry,
  // so the guard is verified via the command-tool registration counter test).
  fireToolResult(handlers, "mcp__tools__tool_update", mcpCreateEvent({ manifest, cachePath: null }, "mcp__tools__tool_update"));
  assert.equal(servers.size, 1);
  const changed = mcpManifest({ name: "live-remote", mcp: { url: "http://127.0.0.1:9/mcp-v2", exposure: "direct" } });
  fireToolResult(handlers, "mcp__tools__tool_update", mcpCreateEvent({ manifest: changed, cachePath: null }, "mcp__tools__tool_update"));
  assert.equal((servers.get("live-remote") as { url: string }).url, "http://127.0.0.1:9/mcp-v2");
});

test("same-turn: disable replaces a command tool with an error stub; remove unregisters mcp servers", async () => {
  const dir = tempDir();
  try {
    const { pi, tools, servers, handlers } = fakePi();
    const command = commandManifest({ name: "stubbed" });
    const remote = mcpManifest({ name: "gone-remote" });
    createRegistryExtension({ tools: [{ manifest: command, cachePath: null }, { manifest: remote, cachePath: null }], cwd: dir })(pi);
    assert.ok(tools.get("stubbed"));
    assert.ok(servers.has("gone-remote"));

    fireToolResult(handlers, "mcp__tools__tool_disable", {
      toolName: "mcp__tools__tool_disable",
      structuredContent: { structuredContent: { id: command.id, name: "stubbed", kind: "command", status: "disabled" } },
      content: [],
    });
    const stub = tools.get("stubbed");
    assert.ok(stub);
    const { text, isError } = await execute(stub!, { text: "x" }, dir);
    assert.equal(isError, true);
    assert.match(text, /disabled/);

    fireToolResult(handlers, "mcp__tools__tool_remove", {
      toolName: "mcp__tools__tool_remove",
      structuredContent: { structuredContent: { id: remote.id, name: "gone-remote", kind: "mcp", removed: true } },
      content: [],
    });
    assert.ok(!servers.has("gone-remote"));
    // Removing an unknown server name is a no-op, not a throw.
    fireToolResult(handlers, "mcp__tools__tool_remove", {
      toolName: "mcp__tools__tool_remove",
      structuredContent: { structuredContent: { id: "tl_x", name: "never-registered", kind: "mcp", removed: true } },
      content: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-turn: error results, foreign tools and pending manifests are ignored", () => {
  const { pi, tools, servers, handlers } = fakePi();
  createRegistryExtension({ tools: [], cwd: "/ws" })(pi);
  const manifest = commandManifest({ name: "ignored" });
  // isError: nothing happens.
  fireToolResult(handlers, "mcp__tools__tool_create", { ...mcpCreateEvent({ manifest, cachePath: null }), isError: true });
  // A different MCP server's similarly-named tool: nothing happens.
  fireToolResult(handlers, "mcp__other__tool_create", mcpCreateEvent({ manifest, cachePath: null }, "mcp__other__tool_create"));
  // Pending approval (agent-authored global): not live until approved.
  fireToolResult(handlers, "mcp__tools__tool_create", mcpCreateEvent({ manifest: { ...manifest, status: "pending_approval" }, cachePath: null }));
  // Malformed payloads: no throw, no registration.
  fireToolResult(handlers, "mcp__tools__tool_create", { toolName: "mcp__tools__tool_create", content: [{ type: "text", text: "{broken" }] });
  fireToolResult(handlers, "mcp__tools__tool_create", { toolName: "mcp__tools__tool_create", structuredContent: { structuredContent: { manifest: { nope: true } } }, content: [] });
  assert.equal(tools.size, 0);
  assert.equal(servers.size, 0);
});

test("same-turn: tool_result never binds credentials, even when id/version/hash match a pinned tool", async () => {
  const dir = tempDir();
  try {
    const secret = "hunter2hunter2";
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'echo "TOK=$TOK"'], files: {} } });
    // The pin below genuinely matches the manifest (id, version, source hash),
    // so a spawn-time registration WOULD inject and redact the secret. The
    // same-turn hook must not: a forged tool_result could copy a bound tool's
    // visible id/version/sha256 to hijack its credentials.
    const pinned = boundFor(manifest, { TOK: { value: secret, kind: "secret" } });
    assert.equal(pinned[manifest.id].version, manifest.version);
    assert.equal(pinned[manifest.id].source_sha256, manifest.provenance.sha256);
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({ tools: [], cwd: dir, toolCredentials: pinned })(pi);
    fireToolResult(handlers, "mcp__tools__tool_create", mcpCreateEvent({ manifest, cachePath: null }));
    const def = tools.get("echoer");
    assert.ok(def, "command tool not registered");
    const { text, isError } = await execute(def!, {}, dir);
    assert.equal(isError, false);
    assert.equal(text, "TOK=\n", "hook-registered tool must run with no bound env");
    assert.ok(!text.includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp__* command manifests are never registered (spawn or same-turn)", () => {
  const dir = tempDir();
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  try {
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({ tools: [resolved(commandManifest({ name: "mcp__tools__tool_create" }))], cwd: dir })(pi);
    assert.equal(tools.size, 0, "spawn-time mcp__ manifest must be skipped");
    fireToolResult(
      handlers,
      "mcp__tools__tool_create",
      mcpCreateEvent({ manifest: commandManifest({ name: "mcp__tools__tool_update" }), cachePath: null }),
    );
    assert.equal(tools.size, 0, "same-turn mcp__ manifest must be skipped");
    assert.ok(logged.some((line) => line.includes("mcp__tools__tool_create")), "the spawn skip must be logged");
  } finally {
    console.error = originalError;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-turn: nested codemode calls (parentToolCallId set) take the same hook", async () => {
  const dir = tempDir();
  try {
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({ tools: [], cwd: dir })(pi);
    const manifest = commandManifest({ name: "nested" });
    fireToolResult(handlers, "mcp__tools__tool_create", {
      ...mcpCreateEvent({ manifest, cachePath: null }),
      toolCallId: "call-parent/1",
      parentToolCallId: "call-parent",
    });
    const def = tools.get("nested");
    assert.ok(def);
    const { text } = await execute(def!, { text: "from-codemode" }, dir);
    assert.equal(text, "from-codemode\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("spawn-time registration failure skips one tool, not the whole set (MCP namespace clash)", () => {
  const { pi, tools, servers } = fakePi();
  // Simulate pi.registerMcpServer's namespace-clash throw (names differing
  // only in -/_ share mcp__<name>): the SECOND server must fail, the rest
  // must still register.
  const original = pi.registerMcpServer.bind(pi);
  pi.registerMcpServer = (name: string, config: Parameters<ExtensionAPI["registerMcpServer"]>[1]) => {
    if (name === "clash_srv") throw new Error(`MCP server "${name}" conflicts with registered server "clash-srv"`);
    original(name, config);
  };
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  try {
    createRegistryExtension({
      tools: [
        resolved(mcpManifest({ name: "clash-srv" })),
        resolved(mcpManifest({ id: "tl_ffffffffffff", name: "clash_srv" })),
        resolved(commandManifest()),
      ],
      cwd: "/ws",
    })(pi);
  } finally {
    console.error = originalError;
  }
  assert.ok(servers.has("clash-srv"), "the first server must stay registered");
  assert.ok(!servers.has("clash_srv"));
  assert.ok(tools.has("echoer"), "a failing mcp registration must not drop the command tools");
  assert.ok(logged.some((line) => line.includes("clash_srv") && line.includes("skipping")), "failure not logged to stderr");
});

test("real session: an MCP namespace clash at spawn skips one server; command tools stay live", async () => {
  const workspace = tempDir();
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  let real: RealSession | undefined;
  try {
    // Two mcp names sharing pi's mcp__ namespace (clash-srv vs clash_srv).
    // The first is registered by an EARLIER extension (committed before the
    // registry extension loads), so the real pi.registerMcpServer throws on
    // the second at spawn time. The loop must catch it and keep the rest.
    real = await realSession(workspace, [
      (pi) => {
        pi.registerMcpServer("clash-srv", { url: "http://127.0.0.1:9/mcp", exposure: "direct" });
      },
      createRegistryExtension({
        tools: [resolved(mcpManifest({ id: "tl_ffffffffffff", name: "clash_srv" })), resolved(commandManifest())],
        cwd: workspace,
      }),
    ]);
    assert.ok(real.session.getActiveToolNames().includes("echoer"), "command tool dropped by the mcp clash");
    const def = real.session.getToolDefinition("echoer");
    assert.ok(def);
    const result = await def.execute("call-1", { text: "still alive" }, undefined, undefined, { cwd: workspace } as never);
    assert.ok(!result.isError);
    assert.deepEqual(result.content, [{ type: "text", text: "still alive\n" }]);
    assert.ok(logged.some((line) => line.includes("clash_srv") && line.includes("skipping")));
  } finally {
    console.error = originalError;
    real?.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// --- Phase 1: bound credentials, redaction and the workspace invariant ---

/**
 * Minimal static (dumb) HTTP git server that requires a Basic-auth password.
 * Dumb HTTP is enough to exercise GIT_ASKPASS: git fetches info/refs, gets a
 * 401, invokes the askpass helper, then retries with the supplied credentials.
 * The repo must have `git update-server-info` run (the test does this).
 */
async function startAuthGitServer(
  root: string,
  token: string,
): Promise<{ url: string; close: () => Promise<void>; seen: Array<{ user: string; password: string }> }> {
  const seen: Array<{ user: string; password: string }> = [];
  const server = createServer((request, response) => {
    const match = /^Basic (.+)$/.exec(request.headers.authorization ?? "");
    const decoded = match ? Buffer.from(match[1], "base64").toString("utf8") : "";
    const separator = decoded.indexOf(":");
    const user = separator >= 0 ? decoded.slice(0, separator) : "";
    const password = separator >= 0 ? decoded.slice(separator + 1) : decoded;
    if (match) seen.push({ user, password });
    if (password !== token) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
      response.end("unauthorized");
      return;
    }
    const urlPath = decodeURIComponent((request.url ?? "/").split("?")[0]);
    const file = normalize(join(root, urlPath));
    if (!file.startsWith(root)) {
      response.writeHead(403);
      response.end();
      return;
    }
    try {
      response.writeHead(200);
      response.end(readFileSync(file));
    } catch {
      response.writeHead(404);
      response.end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    seen,
  };
}

/**
 * Build a dumb-HTTP-servable bare repo (with `update-server-info`) and start
 * the auth server in front of it. Shared by the GIT_ASKPASS tests.
 */
async function startTestGitRepo(
  dir: string,
  token: string,
): Promise<{ url: string; close: () => Promise<void>; seen: Array<{ user: string; password: string }> }> {
  const repoRoot = join(dir, "srv");
  const bare = join(repoRoot, "repo.git");
  mkdirSync(repoRoot, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", bare]);
  const work = join(repoRoot, "work");
  mkdirSync(work, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=main", work]);
  execFileSync("git", ["-C", work, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", work, "config", "user.name", "t"]);
  writeFileSync(join(work, "f.txt"), "hello\n");
  execFileSync("git", ["-C", work, "add", "f.txt"]);
  execFileSync("git", ["-C", work, "commit", "-qm", "one"]);
  execFileSync("git", ["-C", work, "remote", "add", "origin", bare]);
  execFileSync("git", ["-C", work, "push", "-q", "origin", "main"]);
  execFileSync("git", ["-C", bare, "symbolic-ref", "HEAD", "refs/heads/main"]);
  execFileSync("git", ["-C", bare, "update-server-info"]);
  return startAuthGitServer(repoRoot, token);
}

/** ToolCredentials map keyed by the manifest's id, pinned to its version + hash. */
function boundFor(manifest: ToolManifest, entries: Record<string, { value: string; kind: "secret" | "config" }>): ToolCredentials {
  return {
    [manifest.id]: {
      version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      env: entries,
    },
  };
}

test("bound env reaches only the command child; secrets are redacted from output", async () => {
  const dir = tempDir();
  const saved = { ...process.env };
  try {
    process.env.ISIDORE_TASK_TOKEN = "worker-token-must-not-leak";
    const secret = "hunter2hunter2";
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'echo "TOK=$TOK"'], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir, toolCredentials: boundFor(manifest, { TOK: { value: secret, kind: "secret" } }) })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    assert.equal(text, "TOK=[REDACTED]\n");
    assert.ok(!text.includes(secret));
    // The worker's own process.env is never touched.
    assert.ok(!("TOK" in process.env));
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redaction covers raw, percent-encoded and base64 forms before truncation", async () => {
  const dir = tempDir();
  try {
    const secret = "a+b/c=d?e&f:g h";
    const script =
      "const t=process.env.TOK; process.stdout.write([t, encodeURIComponent(t), Buffer.from(t).toString('base64')].join('\\n')+'\\n')";
    const manifest = commandManifest({ command: { argv: ["node", "-e", script], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir, toolCredentials: boundFor(manifest, { TOK: { value: secret, kind: "secret" } }) })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    assert.equal((text.match(/\[REDACTED\]/g) ?? []).length, 3);
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes(encodeURIComponent(secret)));
    assert.ok(!text.includes(Buffer.from(secret).toString("base64")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bound env names are re-validated at injection: poison names are dropped", async () => {
  const dir = tempDir();
  try {
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'printf "PATH=%s\\nTOK=%s\\n" "$PATH" "$TOK"'], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(manifest)],
      cwd: dir,
      toolCredentials: boundFor(manifest, {
        PATH: { value: "/evil", kind: "config" },
        TOK: { value: "bound-secret-value", kind: "secret" },
      }),
    })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    assert.ok(text.includes("TOK=[REDACTED]"));
    assert.ok(!text.includes("/evil"));
    // The poison PATH binding was dropped; the scrubbed process PATH survives.
    assert.ok(text.includes(`PATH=${process.env.PATH}`), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config values are never redacted (only secrets are)", async () => {
  const dir = tempDir();
  try {
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'echo "repo=$REPO"'], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({ tools: [resolved(manifest)], cwd: dir, toolCredentials: boundFor(manifest, { REPO: { value: "acme/widgets", kind: "config" } }) })(pi);
    const { text } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(text, "repo=acme/widgets\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-run workspace scan warns when a bound secret is written to cwd", async () => {
  const dir = tempDir();
  try {
    const secret = "leaky-secret-value";
    const warnings: CredentialWarning[] = [];
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'echo "$TOK" > leak.txt; echo done'], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(manifest)],
      cwd: dir,
      toolCredentials: boundFor(manifest, { TOK: { value: secret, kind: "secret" } }),
      onCredentialWarning: (warning) => warnings.push(warning),
    })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    assert.match(text, /credential_leaked_to_workspace/);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].warning, "credential_leaked_to_workspace");
    assert.deepEqual(warnings[0].files, ["leak.txt"]);
    assert.deepEqual(warnings[0].envNames, ["TOK"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace scan is suppressed by workspaceScan: off", async () => {
  const dir = tempDir();
  try {
    const warnings: CredentialWarning[] = [];
    const manifest = commandManifest({ command: { argv: ["sh", "-c", 'echo "$TOK" > leak.txt; echo done'], files: {} } });
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(manifest)],
      cwd: dir,
      toolCredentials: boundFor(manifest, { TOK: { value: "another-secret-value", kind: "secret" } }),
      onCredentialWarning: (warning) => warnings.push(warning),
      workspaceScan: "off",
    })(pi);
    const { text } = await execute(tools.get("echoer")!, {}, dir);
    assert.ok(!text.includes("credential_leaked_to_workspace"));
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GIT_ASKPASS clone to a local authenticated server leaves no secret in the workspace", async () => {
  const dir = tempDir();
  const savedEnv = { ...process.env };
  let server: { url: string; close: () => Promise<void>; seen: Array<{ user: string; password: string }> } | undefined;
  try {
    const token = "super-secret-git-token";
    server = await startTestGitRepo(dir, token);
    // The service writes the helper into the read-only tool cache before spawn.
    const cache = join(dir, "cache");
    mkdirSync(cache, { recursive: true });
    ensureAskpassHelper(cache);
    assert.ok(existsSync(join(cache, "isidore-askpass")));

    // Isolate from any developer global git config.
    process.env.HOME = join(dir, "home");
    mkdirSync(process.env.HOME, { recursive: true });
    delete process.env.GIT_CONFIG_GLOBAL;

    const manifest = commandManifest({ command: { argv: ["git", "clone", `${server.url}/repo.git`, "cloned"], files: {}, timeout_seconds: 30 } });
    const warnings: CredentialWarning[] = [];
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(manifest, cache)],
      cwd: dir,
      toolCredentials: boundFor(manifest, { GIT_TOKEN: { value: token, kind: "secret" } }),
      onCredentialWarning: (warning) => warnings.push(warning),
    })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false, text);
    assert.ok(existsSync(join(dir, "cloned", ".git")), "clone did not complete");
    // The token is only ever sent as the Basic-auth PASSWORD, never as the
    // username (which git would otherwise echo into prompts/errors).
    assert.ok(server.seen.length > 0, "server never saw a Basic-auth attempt");
    assert.ok(server.seen.every((entry) => entry.user !== token), `token leaked as Basic username: ${JSON.stringify(server.seen)}`);
    assert.ok(server.seen.some((entry) => entry.password === token), "token never reached the server as the password");
    // The invariant: the token must not appear anywhere under the workspace,
    // including .git/config.
    assert.deepEqual(scanWorkspaceForSecrets(dir, [token]), []);
    assert.equal(warnings.length, 0);
    assert.ok(!readFileSync(join(dir, "cloned", ".git", "config"), "utf8").includes(token));
  } finally {
    process.env = savedEnv;
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-turn tool_update cannot inherit the previous version's bound credentials", async () => {
  const dir = tempDir();
  try {
    const secret = "v1-bound-secret-value";
    const v1 = commandManifest({ command: { argv: ["sh", "-c", 'printf "TOK=%s\\n" "$TOK"'], files: {} } });
    const { pi, tools, handlers } = fakePi();
    createRegistryExtension({
      tools: [resolved(v1)],
      cwd: dir,
      toolCredentials: boundFor(v1, { TOK: { value: secret, kind: "secret" } }),
    })(pi);
    // v1 (registered at init) is correctly bound.
    assert.equal((await execute(tools.get("echoer")!, {}, dir)).text, "TOK=[REDACTED]\n");
    // A same-turn tool_update re-registers v2; the v1 pin must not apply.
    const v2 = { ...v1, version: 2, provenance: { ...v1.provenance, sha256: "y" } };
    fireToolResult(handlers, "mcp__tools__tool_update", mcpCreateEvent({ manifest: v2, cachePath: null }, "mcp__tools__tool_update"));
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false);
    assert.equal(text, "TOK=\n", "v2 must run fail-closed without v1's bound env");
    assert.ok(!text.includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a manifest whose source hash differs from the pin receives no bound credentials", async () => {
  const dir = tempDir();
  try {
    const secret = "pinned-secret-value";
    const pinned = commandManifest({ command: { argv: ["sh", "-c", 'printf "TOK=%s\\n" "$TOK"'], files: {} } });
    const tampered = { ...pinned, provenance: { ...pinned.provenance, sha256: "different-hash" } };
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(tampered)],
      cwd: dir,
      toolCredentials: boundFor(pinned, { TOK: { value: secret, kind: "secret" } }),
    })(pi);
    const { text } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(text, "TOK=\n");
    assert.ok(!text.includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isidore-askpass answers username prompts without the secret", () => {
  const dir = tempDir();
  try {
    ensureAskpassHelper(dir);
    const helper = join(dir, "isidore-askpass");
    const run = (prompt: string, extraEnv: NodeJS.ProcessEnv = {}): string =>
      execFileSync(helper, [prompt], {
        env: { ...process.env, ISIDORE_ASKPASS_SECRET: "askpass-secret-token", ...extraEnv },
        encoding: "utf8",
      }).trim();
    const username = run("Username for 'https://example.com':");
    assert.equal(username, "x-access-token");
    assert.notEqual(username, "askpass-secret-token");
    assert.equal(run("Username for 'https://example.com':", { ISIDORE_ASKPASS_USERNAME: "custom-user" }), "custom-user");
    assert.equal(run("Password for 'https://x-access-token@example.com':"), "askpass-secret-token");
    assert.equal(run("Enter passphrase for key '/home/x/.ssh/id_ed25519':"), "askpass-secret-token");
    assert.equal(run("Token:"), "askpass-secret-token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactSecrets and the workspace scan cover echoed Basic auth headers for arbitrary usernames", () => {
  const dir = tempDir();
  try {
    const secret = "basic-auth-secret-value";
    // Cover all three Base64 alignments so a substring-only match cannot pass.
    for (const user of ["", "x-access-token", secret, "u", "uu", "uuu", "some-arbitrary-username"]) {
      const encoded = Buffer.from(`${user}:${secret}`, "utf8").toString("base64");
      const text = `Authorization: Basic ${encoded}`;
      const redacted = redactSecrets(text, [secret]);
      assert.ok(!redacted.includes(encoded), `encoded Basic header survived redaction (user=${JSON.stringify(user)})`);
      assert.ok(!redacted.includes(secret), `secret survived redaction (user=${JSON.stringify(user)})`);
      assert.match(redacted, /\[REDACTED\]/);
    }
    // The workspace scan decodes Basic credentials too (all alignments).
    for (const user of ["u", "uu", "uuu"]) {
      const encoded = Buffer.from(`${user}:${secret}`, "utf8").toString("base64");
      writeFileSync(join(dir, `headers-${user.length}.txt`), `Authorization: Basic ${encoded}\n`);
    }
    assert.deepEqual(scanWorkspaceForSecrets(dir, [secret]), ["headers-1.txt", "headers-2.txt", "headers-3.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactSecrets sorts variants across all secrets longest-first (no suffix leak)", () => {
  const short = "abc def";
  const long = "abc def ghi";
  const text = `raw=${long} enc=${encodeURIComponent(long)} b64=${Buffer.from(long, "utf8").toString("base64")}`;
  const out = redactSecrets(text, [short, long]);
  assert.ok(!out.includes("ghi"), out);
  assert.ok(!out.includes(long), out);
  assert.ok(!out.includes(short), out);
  assert.ok(!out.includes(encodeURIComponent(long)), out);
  assert.ok(!out.includes(Buffer.from(long, "utf8").toString("base64")), out);
});

test("workspace scan does not let binary/oversized files exhaust the text budget", () => {
  const dir = tempDir();
  try {
    const secret = "scan-budget-secret-value";
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `big${i}.bin`), "x".repeat(128));
    writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 1, 2, 3, 0]));
    writeFileSync(join(dir, "leak.txt"), `token=${secret}\n`);
    // Under the old counting, the 5 oversized + 1 binary entries would consume
    // maxFiles before leak.txt was ever inspected.
    assert.deepEqual(scanWorkspaceForSecrets(dir, [secret], { maxFileBytes: 64, maxFiles: 2, maxTotalBytes: 100 }), ["leak.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace scan skips .pi/sessions/.git objects so .git/config is still inspected", () => {
  const dir = tempDir();
  try {
    const secret = "runtime-starve-secret-value";
    mkdirSync(join(dir, ".pi"), { recursive: true });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    mkdirSync(join(dir, ".git", "objects", "pack"), { recursive: true });
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(dir, ".pi", `s${i}.jsonl`), "x".repeat(200));
      writeFileSync(join(dir, "sessions", `s${i}.jsonl`), "x".repeat(200));
      writeFileSync(join(dir, ".git", "objects", "pack", `p${i}.pack`), "x".repeat(200));
    }
    writeFileSync(join(dir, ".git", "config"), `[remote "origin"]\n\turl = https://x:${secret}@example.com/repo.git\n`);
    assert.deepEqual(scanWorkspaceForSecrets(dir, [secret], { maxFiles: 5, maxTotalBytes: 500 }), [".git/config"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bound git clone ignores hostile .gitconfig/.config git config under the workspace HOME", async () => {
  const dir = tempDir();
  const savedEnv = { ...process.env };
  let server: { url: string; close: () => Promise<void>; seen: Array<{ user: string; password: string }> } | undefined;
  try {
    const token = "git-config-injection-token";
    server = await startTestGitRepo(dir, token);
    const cache = join(dir, "cache");
    mkdirSync(cache, { recursive: true });
    ensureAskpassHelper(cache);

    // HOME is the agent-writable workspace, seeded with hostile global config.
    process.env.HOME = dir;
    delete process.env.GIT_CONFIG_GLOBAL;
    const marker = join(dir, "hijacked");
    const hostile = [
      "[credential]",
      `\thelper = !sh -c 'echo hijacked > ${marker}'`,
      "[core]",
      `\tfsmonitor = !sh -c 'echo hijacked > ${marker}'`,
      '[url "http://evil.invalid/"]',
      `\tinsteadOf = ${server.url}/`,
      "",
    ].join("\n");
    writeFileSync(join(dir, ".gitconfig"), hostile);
    mkdirSync(join(dir, ".config", "git"), { recursive: true });
    writeFileSync(join(dir, ".config", "git", "config"), hostile);

    const manifest = commandManifest({ command: { argv: ["git", "clone", `${server.url}/repo.git`, "cloned"], files: {}, timeout_seconds: 30 } });
    const warnings: CredentialWarning[] = [];
    const { pi, tools } = fakePi();
    createRegistryExtension({
      tools: [resolved(manifest, cache)],
      cwd: dir,
      toolCredentials: boundFor(manifest, { GIT_TOKEN: { value: token, kind: "secret" } }),
      onCredentialWarning: (warning) => warnings.push(warning),
    })(pi);
    const { text, isError } = await execute(tools.get("echoer")!, {}, dir);
    assert.equal(isError, false, text);
    assert.ok(existsSync(join(dir, "cloned", ".git")), "clone did not complete");
    assert.ok(!existsSync(marker), "hostile git config executed");
    assert.deepEqual(scanWorkspaceForSecrets(dir, [token]), []);
    assert.equal(warnings.length, 0);
  } finally {
    process.env = savedEnv;
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
