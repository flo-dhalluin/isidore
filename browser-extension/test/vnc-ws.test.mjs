import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { createBrowserServer } from '../mcp/server.js';

const CONTROL_SECRET = 'vnc-test-secret';

function parseHeaders(text) {
  const lines = text.split('\r\n');
  const headers = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    headers[name] = value;
  }
  return { statusLine: lines[0], headers };
}

async function startMockWebsockify() {
  const seen = { connections: 0, protocols: [], requests: [] };
  const server = net.createServer((socket) => {
    seen.connections += 1;
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerText = buffer.slice(0, headerEnd).toString('latin1');
        const requestLine = headerText.split('\r\n')[0];
        const headers = parseHeaders(headerText).headers;
        seen.requests.push(requestLine);
        if (headers['sec-websocket-protocol']) {
          seen.protocols.push(headers['sec-websocket-protocol']);
        }
        upgraded = true;
        const rest = buffer.slice(headerEnd + 4);
        buffer = Buffer.alloc(0);
        const protocolLine = headers['sec-websocket-protocol']
          ? `Sec-WebSocket-Protocol: ${headers['sec-websocket-protocol']}\r\n`
          : '';
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: fake-accept\r\n' +
          'X-Upstream-Test: yes\r\n' +
          protocolLine +
          '\r\n' +
          rest.toString('utf8'),
        );
        return;
      }
      const text = buffer.toString('utf8');
      buffer = Buffer.alloc(0);
      if (text) socket.write(`echo:${text}`);
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function rawUpgrade(port, { pathName = '/vnc/ws', headers = {}, key } = {}) {
  return new Promise((resolve, reject) => {
    const wsKey = key || crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('upgrade timeout'));
      }
    }, 2000);
    socket.on('connect', () => {
      const lines = [
        `GET ${pathName} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (settled) return;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      settled = true;
      clearTimeout(timer);
      const headerText = buffer.slice(0, headerEnd).toString('latin1');
      const rest = buffer.slice(headerEnd + 4);
      const parsed = parseHeaders(headerText);
      resolve({
        status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(parsed.statusLine)?.[1] || 0),
        headers: parsed.headers,
        rest,
        wsKey,
        socket,
      });
    });
    socket.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function startAppWithMock(upstreamPort, overrides = {}) {
  const app = createBrowserServer({
    host: '127.0.0.1',
    port: 0,
    controlSecret: CONTROL_SECRET,
    websockifyHost: '127.0.0.1',
    websockifyPort: upstreamPort,
    startReaper: false,
    allowPrivate: true,
    env: {},
    log: () => {},
    ...overrides,
  });
  const { port } = await app.listen(0, '127.0.0.1');
  return { app, port };
}

describe('VNC websocket tunnel', () => {
  it('requires the X-Browser-Control-Secret header and rejects ?secret= query auth', async () => {
    const upstream = await startMockWebsockify();
    const ctx = await startAppWithMock(upstream.port);
    try {
      const noAuth = await rawUpgrade(ctx.port);
      assert.equal(noAuth.status, 401);
      noAuth.socket.destroy();

      const queryOnly = await rawUpgrade(ctx.port, {
        pathName: `/vnc/ws?secret=${encodeURIComponent(CONTROL_SECRET)}`,
      });
      assert.equal(queryOnly.status, 401);
      queryOnly.socket.destroy();

      const wrongHeader = await rawUpgrade(ctx.port, {
        headers: { 'X-Browser-Control-Secret': 'wrong' },
      });
      assert.equal(wrongHeader.status, 401);
      wrongHeader.socket.destroy();
      assert.equal(upstream.seen.connections, 0);
    } finally {
      await ctx.app.close();
      await upstream.close();
    }
  });

  it('forwards Sec-WebSocket-Protocol and 101 headers and relays bytes bidirectionally', async () => {
    const upstream = await startMockWebsockify();
    const ctx = await startAppWithMock(upstream.port);
    try {
      const res = await rawUpgrade(ctx.port, {
        headers: {
          'X-Browser-Control-Secret': CONTROL_SECRET,
          'Sec-WebSocket-Protocol': 'binary',
        },
      });
      assert.equal(res.status, 101);
      assert.equal(res.headers['sec-websocket-protocol'], 'binary');
      assert.equal(res.headers['x-upstream-test'], 'yes');
      assert.equal(upstream.seen.connections, 1);
      assert.deepEqual(upstream.seen.protocols, ['binary']);
      const expectedAccept = crypto
        .createHash('sha1')
        .update(`${res.wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      assert.equal(res.headers['sec-websocket-accept'], expectedAccept);

      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('relay timeout')), 2000);
        res.socket.on('data', (chunk) => {
          clearTimeout(timer);
          resolve(chunk.toString('utf8'));
        });
        res.socket.write('hello');
      });
      assert.equal(reply, 'echo:hello');
      res.socket.destroy();
    } finally {
      await ctx.app.close();
      await upstream.close();
    }
  });

  it('serves vnc.html by default and blocks /novnc traversal', async () => {
    const novncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-ws-'));
    const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-ws-outer-'));
    fs.writeFileSync(path.join(novncDir, 'vnc.html'), '<html>default vnc</html>');
    fs.writeFileSync(path.join(outerDir, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outerDir, 'secret.txt'), path.join(novncDir, 'leak.txt'));
    const upstream = await startMockWebsockify();
    const ctx = await startAppWithMock(upstream.port, { novncDir });
    try {
      const root = await fetch(`http://127.0.0.1:${ctx.port}/novnc/`);
      assert.equal(root.status, 200);
      assert.match(await root.text(), /default vnc/);

      const traversal = await new Promise((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${ctx.port}/novnc/%2e%2e/secret.txt`, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(traversal === 403 || traversal === 404, `got ${traversal}`);

      const symlink = await fetch(`http://127.0.0.1:${ctx.port}/novnc/leak.txt`);
      assert.equal(symlink.status, 403);
    } finally {
      await ctx.app.close();
      await upstream.close();
      fs.rmSync(novncDir, { recursive: true, force: true });
      fs.rmSync(outerDir, { recursive: true, force: true });
    }
  });
});
