import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { test } from "node:test";
import { LiveViewTokenRegistry } from "../src/live-view-tokens.ts";
import { TokenRegistry } from "../src/tokens.ts";
import { createTask } from "../src/store.ts";
import { createViewOnlyGuard, registerVncProxy } from "../src/vnc-proxy.ts";

const ADMIN = "vnc-admin-token";
const SECRET = "vnc-control-secret";

function parseHeaderText(text: string): { statusLine: string; headers: Record<string, string> } {
  const lines = text.split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return { statusLine: lines[0] ?? "", headers };
}

async function startMockUpstream(): Promise<{
  port: number;
  connections: number;
  requests: Array<{ line: string; headers: Record<string, string> }>;
  received: Buffer[];
  close: () => Promise<void>;
}> {
  const state = {
    port: 0,
    connections: 0,
    requests: [] as Array<{ line: string; headers: Record<string, string> }>,
    received: [] as Buffer[],
  };
  const server = net.createServer((socket) => {
    state.connections += 1;
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const headerText = buffer.subarray(0, end).toString("latin1");
        const parsed = parseHeaderText(headerText);
        state.requests.push({ line: parsed.statusLine, headers: parsed.headers });
        upgraded = true;
        const rest = buffer.subarray(end + 4);
        buffer = Buffer.alloc(0);
        const protocol = parsed.headers["sec-websocket-protocol"];
        const protocolLine = protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : "";
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: fake-accept\r\n" +
            "X-Upstream-Test: yes\r\n" +
            protocolLine +
            "\r\n",
        );
        if (rest.length) socket.write(rest);
        return;
      }
      if (buffer.length) state.received.push(Buffer.from(buffer));
      const text = buffer.toString("utf8");
      buffer = Buffer.alloc(0);
      if (text) socket.write(`echo:${text}`);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  state.port = (server.address() as AddressInfo).port;
  return {
    get port() {
      return state.port;
    },
    get connections() {
      return state.connections;
    },
    get requests() {
      return state.requests;
    },
    get received() {
      return state.received;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
  };
}

interface UpgradeResult {
  status: number;
  headers: Record<string, string>;
  rest: Buffer;
  socket: net.Socket;
}

function rawUpgrade(
  port: number,
  options: { pathName?: string; headers?: Record<string, string> } = {},
): Promise<UpgradeResult> {
  const pathName = options.pathName ?? "/api/tasks/t1/browser/vnc/ws";
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("upgrade timeout"));
    }, 3000);
    socket.on("connect", () => {
      const lines = [
        `GET ${pathName} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        lines.push(`${name}: ${value}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (settled) return;
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      settled = true;
      clearTimeout(timer);
      const parsed = parseHeaderText(buffer.subarray(0, end).toString("latin1"));
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(parsed.statusLine)?.[1] ?? 0);
      resolve({
        status,
        headers: parsed.headers,
        rest: buffer.subarray(end + 4),
        socket,
      });
    });
    socket.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function makeApp(options: {
  upstream?: string | null;
  handoffActive?: () => boolean;
  registryHandoff?: () => boolean;
  secret?: string;
  controlSecret?: string;
  controlSecretFile?: string;
} = {}) {
  const liveViewTokens = new LiveViewTokenRegistry({
    secret: options.secret ?? "live-secret",
    ...(options.registryHandoff ? { isHandoffActive: options.registryHandoff } : {}),
  });
  const tokens = new TokenRegistry();
  const task = createTask("browser task");
  const taskToken = tokens.issue(task);
  const app = Fastify();
  const vnc = registerVncProxy(app, {
    liveViewTokens,
    tokens,
    adminToken: ADMIN,
    getUpstreamUrl: () =>
      options.upstream === undefined ? "http://127.0.0.1:1" : options.upstream,
    ...(options.controlSecretFile !== undefined
      ? { controlSecretFile: options.controlSecretFile }
      : { controlSecret: options.controlSecret ?? SECRET }),
    ...(options.handoffActive ? { isHandoffActive: options.handoffActive } : {}),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  return { app, port, liveViewTokens, tokens, task, taskToken, vnc };
}

test("valid live-view token opens a tunnel, forwards auth headers and relays bytes", async () => {
  const upstream = await startMockUpstream();
  const ctx = await makeApp({ upstream: `http://127.0.0.1:${upstream.port}` });
  try {
    const taskId = "t_valid";
    const { token } = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" });
    const res = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
      headers: { "Sec-WebSocket-Protocol": "binary" },
    });
    assert.equal(res.status, 101);
    assert.equal(res.headers["x-upstream-test"], "yes");
    assert.equal(res.headers["sec-websocket-protocol"], "binary");
    assert.equal(upstream.connections, 1);
    const seen = upstream.requests[0];
    assert.match(seen.line, /^GET \/vnc\/ws HTTP\/1\.1$/);
    assert.equal(seen.headers["x-browser-control-secret"], SECRET);
    assert.ok(seen.headers["sec-websocket-key"]);

    const frame = buildClientFrame(RFB_HANDSHAKE);
    res.socket.write(frame);
    const deadline = Date.now() + 2000;
    const receivedLength = () =>
      upstream.received.reduce((sum, chunk) => sum + chunk.length, 0);
    while (receivedLength() < frame.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(receivedLength(), frame.length, "view-mode tunnel forwards safe RFB frames");
    assert.ok(Buffer.concat(upstream.received).equals(frame));
    res.socket.destroy();
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("rejects missing, expired, wrong-task and task-bearer credentials without touching upstream", async () => {
  const upstream = await startMockUpstream();
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    registryHandoff: () => true,
    handoffActive: () => true,
  });
  try {
    const taskId = "t_auth";
    const view = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" });
    const wrongTask = ctx.liveViewTokens.issue({ taskId: "t_other", rootId: "t_other", mode: "view" });
    const expiredRegistry = new LiveViewTokenRegistry({
      secret: "live-secret",
      now: () => Date.now() - 3_600_000,
    });
    const expired = expiredRegistry.issue({ taskId, rootId: taskId, mode: "view" });

    const cases: Array<{ path: string; headers?: Record<string, string>; status: number }> = [
      { path: `/api/tasks/${taskId}/browser/vnc/ws`, status: 401 },
      { path: `/api/tasks/${taskId}/browser/vnc/ws?token=nope`, status: 401 },
      {
        path: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(expired.token)}`,
        status: 401,
      },
      {
        path: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(wrongTask.token)}`,
        status: 401,
      },
      {
        path: `/api/tasks/${taskId}/browser/vnc/ws`,
        headers: { Authorization: `Bearer ${ctx.taskToken}` },
        status: 401,
      },
      {
        path: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(view.token)}`,
        headers: { Authorization: `Bearer ${ctx.taskToken}` },
        status: 101,
      },
    ];
    for (const entry of cases) {
      const res = await rawUpgrade(ctx.port, {
        pathName: entry.path,
        ...(entry.headers ? { headers: entry.headers } : {}),
      });
      assert.equal(res.status, entry.status, entry.path);
      res.socket.destroy();
    }
    assert.equal(upstream.connections, 1, "only the valid query token reached upstream");
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("control tokens are rejected with 403 when no handoff is active", async () => {
  const upstream = await startMockUpstream();
  let active = true;
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    registryHandoff: () => active,
    handoffActive: () => active,
  });
  try {
    const taskId = "t_control";
    const { token } = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "control" });
    active = false;
    const inactive = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
    });
    assert.equal(inactive.status, 403);
    inactive.socket.destroy();
    assert.equal(upstream.connections, 0);

    active = true;
    const activeRes = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
    });
    assert.equal(activeRes.status, 101);
    activeRes.socket.destroy();
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("admin bearer, cookie and query token authenticate the tunnel", async () => {
  const upstream = await startMockUpstream();
  const ctx = await makeApp({ upstream: `http://127.0.0.1:${upstream.port}` });
  try {
    const taskId = "t_admin";
    const variants: Array<{ path?: string; headers?: Record<string, string> }> = [
      { headers: { Authorization: `Bearer ${ADMIN}` } },
      { headers: { Cookie: `isidore_token=${ADMIN}` } },
      { path: `/api/tasks/${taskId}/browser/vnc/ws?token=${ADMIN}` },
    ];
    for (const variant of variants) {
      const res = await rawUpgrade(ctx.port, {
        pathName: variant.path ?? `/api/tasks/${taskId}/browser/vnc/ws`,
        ...(variant.headers ? { headers: variant.headers } : {}),
      });
      assert.equal(res.status, 101);
      res.socket.destroy();
    }
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("returns 503 when no upstream is configured and ignores unrelated upgrade paths", async () => {
  const ctx = await makeApp({ upstream: null });
  try {
    const taskId = "t_no_upstream";
    const { token } = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" });
    const res = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
    });
    assert.equal(res.status, 503);
    res.socket.destroy();

    // A second upgrade listener still receives non-matching paths: our proxy
    // must ignore them rather than swallowing/denying the socket.
    let otherListenerSaw = false;
    ctx.app.server.on("upgrade", (req, socket) => {
      if ((req.url ?? "").startsWith("/some/other/")) {
        otherListenerSaw = true;
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    const unrelated = await rawUpgrade(ctx.port, { pathName: "/some/other/ws" });
    assert.equal(otherListenerSaw, true);
    assert.equal(unrelated.status, 404);
    unrelated.socket.destroy();
  } finally {
    await ctx.app.close();
  }
});

test("closeControlSockets tears down only control-mode tunnels for the task", async () => {
  const upstream = await startMockUpstream();
  let active = true;
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    registryHandoff: () => active,
    handoffActive: () => active,
  });
  try {
    const taskId = "t_close";
    const controlToken = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "control" }).token;
    const viewToken = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" }).token;
    const control = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(controlToken)}`,
    });
    const view = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(viewToken)}`,
    });
    assert.equal(control.status, 101);
    assert.equal(view.status, 101);

    const controlClosed = new Promise<void>((resolve) => control.socket.once("close", () => resolve()));
    const viewClosed = new Promise<boolean>((resolve) => {
      view.socket.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 150);
    });
    ctx.vnc.closeControlSockets(taskId);
    await controlClosed;
    assert.equal(await viewClosed, false, "view tunnel stays open");
    view.socket.destroy();
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});


function buildClientFrame(
  payload: Buffer,
  opts: { opcode?: number; fin?: boolean; masked?: boolean; forceExtended?: 16 | 64 } = {},
): Buffer {
  const opcode = opts.opcode ?? 0x2;
  const fin = opts.fin ?? true;
  const masked = opts.masked ?? true;
  const len = payload.length;
  let header: Buffer;
  if (opts.forceExtended === 64 || (opts.forceExtended === undefined && len > 65535)) {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  } else if (opts.forceExtended === 16 || (opts.forceExtended === undefined && len > 125)) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(2);
    header[1] = len;
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (!masked) return Buffer.concat([header, payload]);
  header[1] |= 0x80;
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const maskedPayload = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) maskedPayload[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, maskedPayload]);
}

const RFB_VERSION = Buffer.from("RFB 003.008\n", "latin1");
const RFB_HANDSHAKE = Buffer.concat([RFB_VERSION, Buffer.from([0x01, 0x01])]);
const RFB_SET_PIXEL_FORMAT = (() => {
  const b = Buffer.alloc(20);
  b[0] = 0;
  return b;
})();
const RFB_SET_ENCODINGS = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]);
const RFB_FB_UPDATE = (() => {
  const b = Buffer.alloc(10);
  b[0] = 3;
  return b;
})();

test("createViewOnlyGuard allows normal noVNC view traffic across framing variants", () => {
  const forwarded: Buffer[] = [];
  const violations: string[] = [];
  const guard = createViewOnlyGuard({
    onForward: (frame) => forwarded.push(frame),
    onViolation: (reason) => violations.push(reason),
  });

  // Handshake split across frames.
  const versionFrame = buildClientFrame(RFB_VERSION);
  const securityInitFrame = buildClientFrame(Buffer.from([0x01, 0x01]));
  guard.feed(versionFrame);
  guard.feed(securityInitFrame);

  // Control frame interleaved with data.
  const pingFrame = buildClientFrame(Buffer.from("hi"), { opcode: 0x9 });
  guard.feed(pingFrame);

  // SetPixelFormat split across a fragmented binary + continuation frame.
  const pfPart1 = buildClientFrame(RFB_SET_PIXEL_FORMAT.subarray(0, 10), { fin: false });
  const pfPart2 = buildClientFrame(RFB_SET_PIXEL_FORMAT.subarray(10), {
    opcode: 0x0,
    fin: true,
  });
  guard.feed(Buffer.concat([pfPart1, pfPart2]));

  // SetEncodings with 16-bit extended length, FramebufferUpdateRequest with
  // 64-bit extended length.
  const encFrame = buildClientFrame(RFB_SET_ENCODINGS, { forceExtended: 16 });
  const fbFrame = buildClientFrame(RFB_FB_UPDATE, { forceExtended: 64 });
  guard.feed(encFrame);
  guard.feed(fbFrame);

  assert.deepEqual(violations, []);
  assert.equal(forwarded.length, 7);
  assert.ok(forwarded.some((frame) => frame.equals(pfPart1)));
  assert.ok(forwarded.some((frame) => frame.equals(pfPart2)));
  assert.ok(forwarded.some((frame) => frame.equals(encFrame)));
  assert.ok(forwarded.some((frame) => frame.equals(fbFrame)));
});

test("createViewOnlyGuard allows VNCAuth response, then rejects input messages immediately", () => {
  const vncHandshake = Buffer.concat([
    RFB_VERSION,
    Buffer.from([0x02]),
    Buffer.alloc(16, 0xab),
    Buffer.from([0x01]),
  ]);
  for (const [type, payload] of [
    [4, Buffer.from([4, 0, 0, 0, 0, 0, 0, 0])],
    [5, Buffer.from([5, 0, 0, 0, 0, 0])],
    [6, Buffer.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x41])],
    [99, Buffer.from([99, 0, 0])],
  ] as Array<[number, Buffer]>) {
    const forwarded: Buffer[] = [];
    const violations: string[] = [];
    const guard = createViewOnlyGuard({
      onForward: (frame) => forwarded.push(frame),
      onViolation: (reason) => violations.push(reason),
    });
    guard.feed(buildClientFrame(vncHandshake));
    guard.feed(buildClientFrame(RFB_FB_UPDATE));
    assert.equal(forwarded.length, 2, `type ${type} setup`);
    assert.deepEqual(violations, []);

    guard.feed(buildClientFrame(payload));
    assert.equal(violations.length, 1, `type ${type} rejected`);
    assert.match(violations[0], new RegExp(`forbidden RFB client message type ${type}`));
    assert.equal(forwarded.length, 2, `type ${type} frame never forwarded`);
  }
});

test("view-mode token blocks PointerEvent/KeyEvent/ClientCutText during an active handoff", async () => {
  const upstream = await startMockUpstream();
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    registryHandoff: () => true,
    handoffActive: () => true,
  });
  try {
    const taskId = "t_view_only";
    const { token } = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" });
    const receivedLength = () =>
      upstream.received.reduce((sum, chunk) => sum + chunk.length, 0);
    const handshakeFrame = buildClientFrame(RFB_HANDSHAKE);
    const safeFrame = buildClientFrame(RFB_FB_UPDATE);
    const expectedSafe = handshakeFrame.length + safeFrame.length;
    let totalExpected = 0;

    const maliciousFrames = [
      buildClientFrame(Buffer.from([4, 0, 0, 0, 0, 0, 0, 0])),
      buildClientFrame(Buffer.from([5, 0, 0, 0, 0, 0])),
      buildClientFrame(Buffer.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x41])),
    ];
    for (const malicious of maliciousFrames) {
      const res = await rawUpgrade(ctx.port, {
        pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
      });
      assert.equal(res.status, 101);
      const start = receivedLength();
      res.socket.write(handshakeFrame);
      res.socket.write(safeFrame);
      const deadline = Date.now() + 2000;
      while (receivedLength() < start + expectedSafe && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        receivedLength(),
        start + expectedSafe,
        "safe noVNC traffic reaches upstream",
      );
      totalExpected += expectedSafe;

      const closed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        res.socket.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      res.socket.write(malicious);
      assert.equal(await closed, true, "forbidden input closes the client socket");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        receivedLength(),
        totalExpected,
        "forbidden RFB input never reaches websockify/upstream",
      );
      res.socket.destroy();
    }
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("upstream non-101 response becomes 502", async () => {
  const server = net.createServer((socket) => {
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (server.address() as AddressInfo).port;
  const ctx = await makeApp({ upstream: `http://127.0.0.1:${upstreamPort}` });
  try {
    const taskId = "t_non101";
    const { token } = ctx.liveViewTokens.issue({ taskId, rootId: taskId, mode: "view" });
    const res = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws?token=${encodeURIComponent(token)}`,
    });
    assert.equal(res.status, 502);
    res.socket.destroy();
  } finally {
    await ctx.app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("upgrade forwarding strips CRLF from injected control secret", async () => {
  const upstream = await startMockUpstream();
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    controlSecret: "secret-value\r\nX-Injected: yes",
  });
  try {
    const taskId = "t_crlf";
    const res = await rawUpgrade(ctx.port, {
      pathName: `/api/tasks/${taskId}/browser/vnc/ws`,
      headers: { Authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(res.status, 101);
    res.socket.destroy();
    const seen = upstream.requests[0];
    assert.equal(seen.headers["x-injected"], undefined);
    assert.equal(seen.headers["x-browser-control-secret"], "secret-valueX-Injected: yes");
  } finally {
    await ctx.app.close();
    await upstream.close();
  }
});

test("controlSecretFile is read dynamically on each WebSocket upgrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-vnc-secret-"));
  const secretFile = join(dir, "control-secret");
  const upstream = await startMockUpstream();
  const ctx = await makeApp({
    upstream: `http://127.0.0.1:${upstream.port}`,
    controlSecretFile: secretFile,
  });
  try {
    // The shared-volume file may be created after isidore starts.
    writeFileSync(secretFile, "first-secret\n", { mode: 0o600 });
    const first = await rawUpgrade(ctx.port, {
      pathName: "/api/tasks/t_secret/browser/vnc/ws",
      headers: { Authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(first.status, 101);
    first.socket.destroy();
    assert.equal(upstream.requests[0].headers["x-browser-control-secret"], "first-secret");

    // Rotating the file takes effect without recreating the app.
    writeFileSync(secretFile, "second-secret\n", { mode: 0o600 });
    const second = await rawUpgrade(ctx.port, {
      pathName: "/api/tasks/t_secret/browser/vnc/ws",
      headers: { Authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(second.status, 101);
    second.socket.destroy();
    assert.equal(upstream.requests[1].headers["x-browser-control-secret"], "second-secret");
  } finally {
    await ctx.app.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
