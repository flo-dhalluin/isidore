/**
 * MCP credential proxy tests (Phase 1b).
 *
 * Covers the security-relevant surface only: the upstream receives the
 * human-bound credential headers while the worker only ever sees the
 * task-token header, injected headers are stripped from the proxy response,
 * and cross-conversation access returns 404. The "worker never sees them"
 * assertion exercises the runner's resolve-time URL/header rewrite.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { CollectionRegistry } from "../src/collections.ts";
import { CredentialStore } from "../src/credentials.ts";
import { registerMcpProxy } from "../src/mcp-proxy.ts";
import { Runner } from "../src/runner.ts";
import { createApp } from "../src/server.ts";
import { TaskStore, createTask, rootId } from "../src/store.ts";
import { TokenRegistry } from "../src/tokens.ts";
import { ToolRegistry } from "../src/tools.ts";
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

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A loopback upstream that records every request and answers JSON. */
async function startUpstream(): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.setHeader("content-type", "application/json");
      // Echo the received Authorization as a RESPONSE header: the proxy must
      // strip it before it can reach the worker.
      if (typeof req.headers.authorization === "string") res.setHeader("authorization", req.headers.authorization);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

type App = Awaited<ReturnType<typeof createApp>>["app"];
type Tokens = Awaited<ReturnType<typeof createApp>>["tokens"];

const rpc = (method: string, params?: unknown, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });

/** Author an mcp tool owned by `token`'s conversation and return its manifest. */
async function authorMcp(app: App, token: string, upstreamUrl: string, name = "ghmcp"): Promise<any> {
  const response = await app.inject({
    method: "POST",
    url: "/mcp/tools",
    headers: bearer(token),
    payload: rpc("tools/call", {
      name: "tool_create",
      arguments: {
        name,
        kind: "mcp",
        description: "github mcp",
        url: upstreamUrl,
        headers: { Authorization: "Bearer ${GITHUB_TOKEN}", "X-Static": "keep" },
        required_credentials: ["GITHUB_TOKEN"],
      },
    }) as never,
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json().result;
  assert.ok(!result.isError, response.body);
  return result.structuredContent.manifest;
}

async function bind(app: App, toolId: string, version: number): Promise<void> {
  await app.inject({
    method: "PUT",
    url: "/api/credentials/github_token",
    headers: adminAuth,
    payload: { value: "gh-secret-value-123", kind: "secret", description: "PAT" },
  });
  const bound = await app.inject({
    method: "PUT",
    url: `/api/tools/${toolId}/credentials`,
    headers: adminAuth,
    payload: { expected_version: version, env: { GITHUB_TOKEN: "github_token" } },
  });
  assert.equal(bound.statusCode, 200, bound.body);
}

test("proxy injects the bound header upstream and strips it from the response", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const owner = createTask("owner");
    const ownerToken = tokens.issue(owner);
    const manifest = await authorMcp(app, ownerToken, upstream.url);
    await bind(app, manifest.id, manifest.version);

    const response = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().ok, true);

    assert.equal(upstream.requests.length, 1);
    const received = upstream.requests[0];
    assert.equal(received.headers.authorization, "Bearer gh-secret-value-123", "upstream gets the bound credential");
    assert.equal(received.headers["x-static"], "keep", "non-credential headers pass through");
    assert.notEqual(received.headers.authorization, `Bearer ${ownerToken}`, "the task token is never forwarded");

    // Injected headers are stripped from the response: the worker must not see
    // the credential even if the upstream echoes it back.
    assert.equal(response.headers.authorization, undefined, "credential header stripped from response");
    assert.equal(response.body.includes("gh-secret-value-123"), false);
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy drops a caller header that collides case-insensitively with a bound header", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const owner = createTask("owner");
    const ownerToken = tokens.issue(owner);
    const created = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(ownerToken),
      payload: rpc("tools/call", {
        name: "tool_create",
        arguments: {
          name: "apikey-mcp",
          kind: "mcp",
          description: "api key mcp",
          url: upstream.url,
          headers: { "X-Api-Key": "${API_KEY}" },
          required_credentials: ["API_KEY"],
        },
      }) as never,
    });
    assert.equal(created.statusCode, 200, created.body);
    const manifest = created.json().result.structuredContent.manifest;
    await app.inject({
      method: "PUT",
      url: "/api/credentials/api_key",
      headers: adminAuth,
      payload: { value: "bound-api-secret", kind: "secret", description: "key" },
    });
    const bound = await app.inject({
      method: "PUT",
      url: `/api/tools/${manifest.id}/credentials`,
      headers: adminAuth,
      payload: { expected_version: manifest.version, env: { API_KEY: "api_key" } },
    });
    assert.equal(bound.statusCode, 200, bound.body);

    const proxied = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: { ...bearer(ownerToken), "x-api-key": "caller-supplied" },
      payload: rpc("tools/list") as never,
    });
    assert.equal(proxied.statusCode, 200, proxied.body);
    assert.equal(upstream.requests.length, 1);
    // The caller's lowercased header must not be concatenated onto the bound
    // mixed-case header (fetch/Headers would send "caller-supplied, bound-...").
    assert.equal(upstream.requests[0].headers["x-api-key"], "bound-api-secret");
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-conversation proxy access returns 404 (no existence leak)", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const owner = createTask("owner");
    const ownerToken = tokens.issue(owner);
    const manifest = await authorMcp(app, ownerToken, upstream.url);
    await bind(app, manifest.id, manifest.version);

    const other = createTask("other");
    const otherToken = tokens.issue(other);
    const denied = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(otherToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(denied.statusCode, 404, denied.body);
    assert.equal(upstream.requests.length, 0, "no request reaches the upstream for an invisible tool");

    // No token at all is a 401, not a 404.
    const anonymous = await app.inject({ method: "POST", url: `/mcp/proxy/${manifest.id}`, payload: {} as never });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scope:"task" tool is invisible to a follow-up turn in the same conversation', async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const owner = createTask("owner");
    const ownerToken = tokens.issue(owner);
    const created = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(ownerToken),
      payload: rpc("tools/call", {
        name: "tool_create",
        arguments: {
          name: "taskmcp",
          kind: "mcp",
          description: "task-scoped mcp",
          scope: "task",
          url: upstream.url,
          headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
          required_credentials: ["GITHUB_TOKEN"],
        },
      }) as never,
    });
    assert.equal(created.statusCode, 200, created.body);
    const manifest = created.json().result.structuredContent.manifest;
    assert.equal(manifest.scope, "task");
    await bind(app, manifest.id, manifest.version);

    // The owning task may drive its own task-scoped tool.
    const own = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(upstream.requests.length, 1);

    // A follow-up turn shares the owning task's root id but has a different
    // task id. ToolRegistry records owner_root_id even for scope:"task" tools,
    // so a root-only check would wrongly grant it access here.
    const followup = createTask("follow-up", { thread_id: owner.id });
    const followupToken = tokens.issue(followup);
    assert.equal(rootId(followup), owner.id, "follow-up shares the conversation root");
    const denied = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(followupToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(denied.statusCode, 404, denied.body);
    assert.equal(upstream.requests.length, 1, "the follow-up task must not reach the upstream");
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale binding is not proxied (404) after tool_update", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const owner = createTask("owner");
    const ownerToken = tokens.issue(owner);
    const manifest = await authorMcp(app, ownerToken, upstream.url);
    await bind(app, manifest.id, manifest.version);

    // The agent publishes v2: the v1 binding is orphaned and the proxy refuses.
    const updated = await app.inject({
      method: "POST",
      url: "/mcp/tools",
      headers: bearer(ownerToken),
      payload: rpc("tools/call", {
        name: "tool_update",
        arguments: { id: manifest.id, url: upstream.url, headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } },
      }) as never,
    });
    assert.equal(updated.statusCode, 200, updated.body);

    const stale = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(stale.statusCode, 404, stale.body);
    assert.equal(upstream.requests.length, 0);
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner rewrites mcp.url to the proxy and never ships the credential to the worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  try {
    const store = new TaskStore(join(dir, "tasks"));
    const registry = new ToolRegistry(join(dir, "tools"), {});
    const credentials = new CredentialStore(join(dir, "state"));
    const manifest = registry.create(
      {
        name: "ghmcp",
        kind: "mcp",
        description: "github mcp",
        mcp: { url: "http://upstream.example/mcp", headers: { Authorization: "Bearer ${GITHUB_TOKEN}", "X-Static": "keep", authorization: "Bearer old" } },
        required_credentials: ["GITHUB_TOKEN"],
      },
      { scope: "conversation", rootId: "t_conv", taskId: "t_conv-1", origin: "task" },
    );
    credentials.put({ key: "github_token", value: "gh-secret-value-123", kind: "secret" });
    credentials.putBinding({
      tool_id: manifest.id,
      version: manifest.version,
      source_sha256: manifest.provenance.sha256,
      env: { GITHUB_TOKEN: "github_token" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });

    const script = join(dir, "worker.sh");
    writeFileSync(script, "#!/bin/sh\ncat > request.json\n");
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
      credentials,
      mcpProxyBaseUrl: "http://127.0.0.1:9999",
    });

    const task = createTask("go", { thread_id: "t_conv" });
    runner.submit(task);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !["succeeded", "failed", "cancelled", "timeout"].includes(store.get(task.id)!.status)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(store.get(task.id)!.status, "succeeded");

    const request = JSON.parse(readFileSync(join(runner.workspaceFor(task), "request.json"), "utf8")) as {
      tools: Array<{ manifest: { id: string; mcp?: { url: string; headers?: Record<string, string> } } }>;
      toolCredentials?: Record<string, unknown>;
    };
    const tool = request.tools.find((entry) => entry.manifest.id === manifest.id);
    assert.ok(tool?.manifest.mcp, "mcp tool is in the worker request");
    assert.equal(tool.manifest.mcp.url, `http://127.0.0.1:9999/mcp/proxy/${manifest.id}`);
    assert.deepEqual(tool.manifest.mcp.headers, { "X-Static": "keep", Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" });
    assert.ok(!("authorization" in (tool.manifest.mcp.headers ?? {})), "pre-existing case-variant authorization header must be dropped");
    assert.equal(JSON.stringify(request).includes("gh-secret-value-123"), false, "credential value never reaches the worker");
    assert.equal(JSON.stringify(tool.manifest.mcp.headers).includes("${GITHUB_TOKEN}"), false, "bound header template is removed");
    assert.equal(request.toolCredentials, undefined, "mcp credentials are not shipped via toolCredentials");

    await runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Part 4: collection-binding resolution in the MCP proxy ---

/**
 * Minimal app exposing ONLY the MCP proxy with direct registry/credentials
 * access (the collection credential-binding API is a separate surface), plus
 * TWO collection-bound mcp members pinned in one binding. Mirrors the runner's
 * collection setup so both paths exercise the same reviewed snapshot.
 */
async function collectionProxySetup(
  dir: string,
  upstreamUrl: string,
): Promise<{
  app: FastifyInstance;
  registry: ToolRegistry;
  credentials: CredentialStore;
  ownerToken: string;
  ownerRootId: string;
  collectionId: string;
  manifestA: ReturnType<ToolRegistry["create"]>;
  manifestB: ReturnType<ToolRegistry["create"]>;
}> {
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const credentials = new CredentialStore(join(dir, "state"));
  const tokens = new TokenRegistry();
  const app = Fastify();
  registerMcpProxy(app, { registry, credentials, tokens, adminToken: ADMIN });
  await app.ready();
  const owner = createTask("owner");
  const ownerToken = tokens.issue(owner);
  const ownerSpec = { scope: "conversation" as const, rootId: owner.id, taskId: owner.id, origin: "task" };
  const manifestA = registry.create(
    {
      name: "lister-mcp",
      kind: "mcp",
      description: "list",
      mcp: { url: upstreamUrl, headers: { Authorization: "Bearer ${GITHUB_TOKEN}", "X-Static": "keep" } },
      required_credentials: ["GITHUB_TOKEN"],
    },
    ownerSpec,
  );
  const manifestB = registry.create(
    {
      name: "creator-mcp",
      kind: "mcp",
      description: "create",
      mcp: { url: upstreamUrl, headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } },
      required_credentials: ["GITHUB_TOKEN"],
    },
    ownerSpec,
  );
  const collectionId = "col_0123456789ab";
  registry.setCollection(manifestA.id, collectionId);
  registry.setCollection(manifestB.id, collectionId);
  credentials.put({ key: "github_token", value: "gh-secret-value-123", kind: "secret" });
  credentials.putCollectionBinding({
    collection_id: collectionId,
    revision: 1,
    members: {
      [manifestA.id]: { version: manifestA.version, source_sha256: manifestA.provenance.sha256 },
      [manifestB.id]: { version: manifestB.version, source_sha256: manifestB.provenance.sha256 },
    },
    env: { GITHUB_TOKEN: "github_token" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  return { app, registry, credentials, ownerToken, ownerRootId: owner.id, collectionId, manifestA, manifestB };
}

test("a collection-bound mcp tool is proxied with the bound headers injected upstream", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, ownerToken, manifestA } = await collectionProxySetup(dir, upstream.url);
  try {
    const response = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifestA.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().ok, true);
    assert.equal(upstream.requests.length, 1);
    const received = upstream.requests[0];
    assert.equal(received.headers.authorization, "Bearer gh-secret-value-123", "upstream gets the collection-bound credential");
    assert.equal(received.headers["x-static"], "keep", "non-credential headers pass through");
    assert.equal(response.headers.authorization, undefined, "credential header stripped from response");
    assert.equal(response.body.includes("gh-secret-value-123"), false);
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a collection member update 404s that member while an untouched member still proxies", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, registry, ownerToken, manifestA, manifestB } = await collectionProxySetup(dir, upstream.url);
  try {
    // The agent publishes v2 of one member: its v1 pin no longer matches.
    registry.update(manifestA.id, {
      name: "lister-mcp",
      kind: "mcp",
      description: "list v2",
      mcp: { url: upstream.url, headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } },
      required_credentials: ["GITHUB_TOKEN"],
    });
    const stale = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifestA.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(stale.statusCode, 404, stale.body);
    assert.equal(upstream.requests.length, 0, "the updated member never reaches the upstream");

    const ok = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifestB.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].headers.authorization, "Bearer gh-secret-value-123");
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newly added collection member 404s through the proxy", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const { app, registry, ownerToken, ownerRootId, collectionId } = await collectionProxySetup(dir, upstream.url);
  try {
    const added = registry.create(
      {
        name: "deleter-mcp",
        kind: "mcp",
        description: "delete",
        mcp: { url: upstream.url, headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } },
        required_credentials: ["GITHUB_TOKEN"],
      },
      { scope: "conversation", rootId: ownerRootId, taskId: ownerRootId, origin: "task" },
    );
    registry.setCollection(added.id, collectionId);
    const denied = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${added.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(denied.statusCode, 404, denied.body);
    assert.equal(upstream.requests.length, 0, "an unpinned member never reaches the upstream");
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP proxy expands collection credential_defaults when omitted from binding and allows binding override", async () => {
  const upstream = await startUpstream();
  const dir = mkdtempSync(join(tmpdir(), "isidore-mcp-proxy-"));
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const collections = new CollectionRegistry(join(dir, "collections"));
  const credentials = new CredentialStore(join(dir, "state"));
  const tokens = new TokenRegistry();
  const ownerRootId = "t_owner";
  const owner = { scope: "conversation" as const, rootId: ownerRootId, taskId: ownerRootId, origin: "task" };
  const manifest = registry.create(
    {
      name: "cal-mcp",
      kind: "mcp",
      description: "calendar",
      mcp: { url: upstream.url, headers: { Authorization: "Bearer ${CAL_TOKEN}", "X-Timeout": "${CAL_TIMEOUT}" } },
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
  credentials.putCollectionBinding({
    collection_id: collection.id,
    revision: 1,
    members: { [manifest.id]: { version: manifest.version, source_sha256: manifest.provenance.sha256 } },
    env: { CAL_TOKEN: "cal_tok" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000000+00:00",
  });
  const app = Fastify();
  registerMcpProxy(app, { registry, credentials, tokens, adminToken: "admin-test-token", collections });
  const ownerTask = createTask("owner", { thread_id: ownerRootId });
  const ownerToken = tokens.issue(ownerTask);
  try {
    const res1 = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(res1.statusCode, 200, res1.body);
    assert.equal(upstream.requests[0].headers.authorization, "Bearer cal-secret-token-123");
    assert.equal(upstream.requests[0].headers["x-timeout"], "10");

    // Human override in binding.env takes precedence over credential_defaults.
    credentials.put({ key: "cal_timeout", value: "45", kind: "config" });
    credentials.putCollectionBinding({
      collection_id: collection.id,
      revision: 1,
      members: { [manifest.id]: { version: manifest.version, source_sha256: manifest.provenance.sha256 } },
      env: { CAL_TOKEN: "cal_tok", CAL_TIMEOUT: "cal_timeout" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000000+00:00",
    });
    const res2 = await app.inject({
      method: "POST",
      url: `/mcp/proxy/${manifest.id}`,
      headers: bearer(ownerToken),
      payload: rpc("tools/list") as never,
    });
    assert.equal(res2.statusCode, 200, res2.body);
    assert.equal(upstream.requests[1].headers["x-timeout"], "45");
  } finally {
    await app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
