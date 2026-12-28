import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { startHost, ALLOWED_COMMANDS, HOST_VERSION } from '../host/index.js';
import {
  quitBrowserAllowed,
  jsEvalAllowed,
  allowPrivateNavigation,
  commandTimeoutMs,
  socketTimeoutMs,
  validatePath,
  getIpcDir,
  getSocketPath,
  getAuthTokenPath,
  getPaths,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MIN_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  SOCKET_TIMEOUT_GRACE_MS,
} from '../host/ipc.js';
import { readMessage, sendMessage, MAX_INBOUND_BYTES, MAX_OUTBOUND_BYTES } from '../host/protocol.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(10);
  }
  return false;
}

function sendLine(socketPath, payload, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('socket timeout')), timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      clearTimeout(timer);
      try {
        finish(resolve, JSON.parse(buffer.slice(0, idx)));
      } catch (error) {
        finish(reject, error);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      finish(reject, error);
    });
  });
}

async function startTestHost(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-test-'));
  const env = { CLAUDEZILLA_IPC_DIR: dir, ...extraEnv };
  const host = startHost(env);
  const server = host.startSocketServer();
  const ready = await waitFor(() => fs.existsSync(host.socketPath) && fs.existsSync(host.authTokenPath));
  assert.equal(ready, true, 'host socket/token should appear');
  const token = fs.readFileSync(host.authTokenPath, 'utf8').trim();
  return {
    dir,
    env,
    host,
    server,
    token,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      host.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('host/ipc', () => {
  it('gates quit/evaluate/private flags on exact "1" env opt-ins', () => {
    assert.equal(quitBrowserAllowed({}), false);
    assert.equal(quitBrowserAllowed({ CLAUDEZILLA_ALLOW_QUIT: 'true' }), false);
    assert.equal(quitBrowserAllowed({ CLAUDEZILLA_ALLOW_QUIT: '1' }), true);
    assert.equal(jsEvalAllowed({}), false);
    assert.equal(jsEvalAllowed({ BROWSER_MCP_ALLOW_JS: 'true' }), false);
    assert.equal(jsEvalAllowed({ BROWSER_MCP_ALLOW_JS: '1' }), true);
    assert.equal(allowPrivateNavigation({}), false);
    assert.equal(allowPrivateNavigation({ BROWSER_MCP_ALLOW_PRIVATE: '1' }), true);
  });

  it('clamps command and socket timeouts', () => {
    assert.equal(commandTimeoutMs({}), DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(commandTimeoutMs({ _timeout: 1 }), DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(commandTimeoutMs({ _timeout: 1000 }), DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(commandTimeoutMs({ _timeout: MIN_COMMAND_TIMEOUT_MS }), MIN_COMMAND_TIMEOUT_MS);
    assert.equal(commandTimeoutMs({ _timeout: MAX_COMMAND_TIMEOUT_MS }), MAX_COMMAND_TIMEOUT_MS);
    assert.equal(commandTimeoutMs({ _timeout: MAX_COMMAND_TIMEOUT_MS + 1 }), DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(socketTimeoutMs({ _timeout: 5000 }), 5000 + SOCKET_TIMEOUT_GRACE_MS);
  });

  it('validates paths and resolves per-instance IPC paths', () => {
    assert.equal(validatePath('/tmp/ok'), true);
    assert.throws(() => validatePath(''), /empty or invalid/);
    assert.throws(() => validatePath('bad\0path'), /null byte/);
    assert.throws(() => validatePath('/tmp/../etc/passwd'), /path traversal/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-paths-'));
    try {
      const env = { CLAUDEZILLA_IPC_DIR: dir };
      assert.equal(getIpcDir(env), dir);
      assert.equal(getSocketPath(env), path.join(dir, 'claudezilla.sock'));
      assert.equal(getAuthTokenPath(env), path.join(dir, 'claudezilla-auth.token'));
      const paths = getPaths(env);
      assert.equal(paths.socketPath, getSocketPath(env));
      assert.equal(paths.authTokenPath, getAuthTokenPath(env));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('host/protocol', () => {
  it('round-trips length-prefixed JSON frames', async () => {
    const stream = new PassThrough();
    const message = { id: 'abc', command: 'ping', params: { a: 1 }, ok: true };
    sendMessage(message, stream);
    const parsed = await readMessage(stream);
    assert.deepEqual(parsed, message);
    stream.write(Buffer.alloc(4));
    assert.deepEqual(await readMessage(stream), {});
  });

  it('returns null on clean EOF and marks malformed JSON recoverable', async () => {
    const empty = new PassThrough();
    empty.end();
    assert.equal(await readMessage(empty), null);

    const bad = new PassThrough();
    const payload = Buffer.from('{"id":"req1", broken', 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    bad.write(Buffer.concat([header, payload]));
    await assert.rejects(() => readMessage(bad), (error) => {
      assert.equal(error.recoverable, true);
      assert.equal(error.code, 'INVALID_JSON');
      assert.equal(error.requestId, 'req1');
      return true;
    });
  });

  it('enforces outbound frame size and exposes size limits', () => {
    const stream = new PassThrough();
    const big = { data: 'x'.repeat(MAX_OUTBOUND_BYTES + 1) };
    assert.throws(() => sendMessage(big, stream), /Message too large/);
    assert.ok(MAX_INBOUND_BYTES >= MAX_OUTBOUND_BYTES);
  });
});

describe('native messaging host', () => {
  it('exposes an explicit command whitelist', () => {
    assert.ok(ALLOWED_COMMANDS instanceof Set);
    assert.ok(HOST_VERSION);
    for (const command of ['ping', 'navigate', 'getTrustedInputState', 'resetTrustedInputState', 'evaluate', 'quitBrowser']) {
      assert.equal(ALLOWED_COMMANDS.has(command), true, command);
    }
    assert.equal(ALLOWED_COMMANDS.has('execShell'), false);
    assert.equal(ALLOWED_COMMANDS.has('__proto__'), false);
  });

  it('authenticates socket clients with a timing-safe token and rejects unknown commands', async () => {
    const ctx = await startTestHost();
    try {
      const badToken = await sendLine(ctx.host.socketPath, {
        command: 'ping',
        params: {},
        authToken: 'wrong-token',
      });
      assert.equal(badToken.success, false);
      assert.match(badToken.error, /Invalid or missing auth token/);

      const noToken = await sendLine(ctx.host.socketPath, { command: 'ping', params: {} });
      assert.equal(noToken.success, false);

      const ping = await sendLine(ctx.host.socketPath, {
        command: 'ping',
        params: {},
        authToken: ctx.token,
      });
      assert.equal(ping.success, true);
      assert.equal(ping.result.pong, true);
      assert.equal(ping.result.allowJs, false);
      assert.equal(ping.result.allowPrivate, false);

      const badCommand = await sendLine(ctx.host.socketPath, {
        command: 'execShell',
        params: {},
        authToken: ctx.token,
      });
      assert.equal(badCommand.success, false);
      assert.match(badCommand.error, /Command not allowed/);
    } finally {
      await ctx.close();
    }
  });

  it('rejects evaluate unless BROWSER_MCP_ALLOW_JS=1', async () => {
    const ctx = await startTestHost();
    try {
      const res = await sendLine(ctx.host.socketPath, {
        command: 'evaluate',
        params: { script: 'return 1' },
        authToken: ctx.token,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /evaluate is disabled/);
      assert.equal(ctx.host.pending.size, 0);
    } finally {
      await ctx.close();
    }
  });

  it('gates quitBrowser behind CLAUDEZILLA_ALLOW_QUIT=1', async () => {
    const denied = await startTestHost();
    try {
      const res = await sendLine(denied.host.socketPath, {
        command: 'quitBrowser',
        params: {},
        authToken: denied.token,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /CLAUDEZILLA_ALLOW_QUIT=1/);
      assert.equal(denied.host.pending.size, 0);
    } finally {
      await denied.close();
    }

    const allowed = await startTestHost({ CLAUDEZILLA_ALLOW_QUIT: '1', BROWSER_MCP_ALLOW_JS: '1' });
    try {
      const ping = await sendLine(allowed.host.socketPath, {
        command: 'ping',
        params: {},
        authToken: allowed.token,
      });
      assert.equal(ping.result.allowJs, true);

      const socket = net.connect(allowed.host.socketPath);
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(`${JSON.stringify({
        command: 'quitBrowser',
        params: { _timeout: 5000 },
        authToken: allowed.token,
      })}\n`);
      assert.equal(await waitFor(() => allowed.host.pending.size === 1), true);
      const entry = [...allowed.host.pending.values()][0];
      assert.equal(entry.command, 'quitBrowser');
      socket.destroy();
    } finally {
      await allowed.close();
    }
  });
});
