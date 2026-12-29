import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createBrowserServer } from '../mcp/server.js';

const TOKEN = 'test-auth-token-0123456789abcdef';
const CONTROL_SECRET = 'control-secret-xyz';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(10);
  }
  return false;
}

function makeVnc() {
  const calls = [];
  return {
    calls,
    viewOnly: true,
    async setInteractive(interactive) {
      calls.push(['setInteractive', interactive]);
      this.viewOnly = !interactive;
    },
    state() {
      return { viewOnly: this.viewOnly, interactive: !this.viewOnly };
    },
  };
}

/**
 * Fake claudezilla-compatible Unix socket host. Records every request and
 * replies with newline-delimited JSON.
 */
async function startMockHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-ext-test-'));
  const socketPath = path.join(dir, 'claudezilla.sock');
  const tokenPath = path.join(dir, 'claudezilla-auth.token');
  fs.writeFileSync(tokenPath, TOKEN, { mode: 0o600 });

  const requests = [];
  let customResponder = null;

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          socket.write(JSON.stringify({ success: false, error: 'Invalid JSON' }) + '\n');
          continue;
        }
        requests.push(req);
        let response;
        if (customResponder) {
          response = customResponder(req);
        }
        if (!response) {
          if (req.command === 'screenshot') {
            response = { success: true, result: { dataUrl: 'data:image/png;base64,QUJD', width: 800, height: 600 } };
          } else if (req.command === 'snapshot' || req.command === 'getAccessibilitySnapshot' || req.command === 'getPageState') {
            response = {
              success: true,
              result: { url: 'https://example.com/', title: 'Example', snapshot: '[ref=e1] button Click' },
            };
          } else if (req.command === 'screenshot') {
            response = { success: true, result: { dataUrl: 'data:image/png;base64,QUJD', width: 800, height: 600 } };
          } else if (req.command === 'quitBrowser') {
            response = { success: true, result: { quitting: true } };
          } else {
            response = {
              success: true,
              result: {
                command: req.command,
                ok: true,
                agentId: req.params?.agentId,
              },
            };
          }
        }
        socket.write(`${JSON.stringify(response)}\n`);
      }
    });
    socket.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  return {
    dir,
    socketPath,
    tokenPath,
    requests,
    setResponder(fn) { customResponder = fn; },
    clear() { requests.length = 0; },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function startApp(host, overrides = {}) {
  const vnc = makeVnc();
  const app = createBrowserServer({
    host: '127.0.0.1',
    port: 0,
    socketPath: host.socketPath,
    tokenPath: host.tokenPath,
    controlSecret: CONTROL_SECRET,
    allowJs: false,
    allowPrivate: true,
    startReaper: false,
    vnc,
    env: {},
    log: () => {},
    ...overrides,
  });
  const { port } = await app.listen(0, '127.0.0.1');
  return { app, vnc, baseUrl: `http://127.0.0.1:${port}` };
}

let nextId = 1;

async function mcpPost(baseUrl, body, headers = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function initSession(baseUrl, extraHeaders = {}) {
  const r = await mcpPost(baseUrl, {
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  }, extraHeaders);
  assert.equal(r.status, 200);
  assert.equal(r.json.result.serverInfo.name, 'browser');
  const sessionId = r.headers.get('mcp-session-id');
  assert.ok(sessionId, 'initialize must return Mcp-Session-Id');
  return sessionId;
}

async function callTool(baseUrl, sessionId, name, args = {}) {
  const r = await mcpPost(baseUrl, {
    jsonrpc: '2.0',
    id: nextId++,
    method: 'tools/call',
    params: { name, arguments: args },
  }, { 'mcp-session-id': sessionId });
  const result = r.json?.result;
  const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { r, result, text, isError: result?.isError === true, json: r.json };
}

describe('browser MCP server', () => {
  let host;
  let appCtx;

  before(async () => {
    host = await startMockHost();
    appCtx = await startApp(host);
  });

  after(async () => {
    await appCtx.app.close();
    await host.close();
  });

  it('GET /healthz reports mode and hostConnected', async () => {
    const res = await fetch(`${appCtx.baseUrl}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, mode: 'agent', hostConnected: true });
  });

  it('initialize returns capabilities and creates distinct 128-bit agentIds per session/task', async () => {
    host.clear();
    const sessionA = await initSession(appCtx.baseUrl, { 'X-Isidore-Task-Id': 'task-a' });
    const sessionB = await initSession(appCtx.baseUrl, { 'X-Isidore-Task-Id': 'task-b' });
    assert.notEqual(sessionA, sessionB);

    const rA = await callTool(appCtx.baseUrl, sessionA, 'browser_get_text', {});
    const rB = await callTool(appCtx.baseUrl, sessionB, 'browser_get_text', {});
    assert.equal(rA.isError, false);
    assert.equal(rB.isError, false);

    const agentA = host.requests.at(-2).params.agentId;
    const agentB = host.requests.at(-1).params.agentId;
    assert.match(agentA, /^agent_[0-9a-f]{32}$/);
    assert.match(agentB, /^agent_[0-9a-f]{32}$/);
    assert.notEqual(agentA, agentB);

    // A third session without an explicit task header also gets its own id.
    const sessionC = await initSession(appCtx.baseUrl);
    await callTool(appCtx.baseUrl, sessionC, 'browser_get_text', {});
    const agentC = host.requests.at(-1).params.agentId;
    assert.match(agentC, /^agent_[0-9a-f]{32}$/);
    assert.notEqual(agentC, agentA);
    assert.notEqual(agentC, agentB);
  });

  it('tools/list returns the 17 base tools without browser_evaluate and never triggers autostart', async () => {
    let execCount = 0;
    let probeCount = 0;
    const ctx = await startApp(host, {
      allowJs: false,
      env: { CLAUDEZILLA_AUTOSTART_CMD: '["/opt/browser-ext/start-browser.sh"]' },
      execFileFn: () => { execCount += 1; },
      probeFn: async () => { probeCount += 1; return false; },
    });
    try {
      const sessionId = await initSession(ctx.baseUrl);
      const r = await mcpPost(ctx.baseUrl, {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/list',
        params: {},
      }, { 'mcp-session-id': sessionId });
      assert.equal(r.status, 200);
      const names = r.json.result.tools.map((t) => t.name);
      assert.equal(names.length, 17);
      assert.ok(names.includes('browser_handoff'));
      assert.ok(!names.includes('browser_evaluate'));
      assert.equal(execCount, 0, 'tools/list must not run CLAUDEZILLA_AUTOSTART_CMD');
      assert.equal(probeCount, 0, 'tools/list must not probe/autostart the browser');

      // Annotations match browser-tool/server.py.
      const byName = Object.fromEntries(r.json.result.tools.map((t) => [t.name, t]));
      assert.equal(byName.browser_snapshot.annotations.readOnlyHint, true);
      assert.equal(byName.browser_snapshot.annotations.openWorldHint, true);
      assert.equal(byName.browser_click.annotations.readOnlyHint, false);
      assert.equal(byName.browser_click.annotations.destructiveHint, false);
      assert.equal(byName.browser_tabs.annotations.openWorldHint, true);
    } finally {
      await ctx.app.close();
    }
  });

  it('advertises browser_evaluate only when allowJs is enabled and gates calls', async () => {
    const sessionId = await initSession(appCtx.baseUrl);
    const list = await mcpPost(appCtx.baseUrl, {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/list',
      params: {},
    }, { 'mcp-session-id': sessionId });
    assert.ok(!list.json.result.tools.some((t) => t.name === 'browser_evaluate'));

    host.clear();
    const denied = await callTool(appCtx.baseUrl, sessionId, 'browser_evaluate', { script: 'return 1' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /disabled/);
    assert.equal(host.requests.length, 0);

    const ctx = await startApp(host, { allowJs: true });
    try {
      const sid = await initSession(ctx.baseUrl);
      const list2 = await mcpPost(ctx.baseUrl, {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/list',
        params: {},
      }, { 'mcp-session-id': sid });
      assert.equal(list2.json.result.tools.length, 18);
      const evalTool = list2.json.result.tools.find((t) => t.name === 'browser_evaluate');
      assert.equal(evalTool.annotations.destructiveHint, true);
      assert.equal(evalTool.annotations.readOnlyHint, false);

      host.clear();
      const allowed = await callTool(ctx.baseUrl, sid, 'browser_evaluate', { script: 'return document.title' });
      assert.equal(allowed.isError, false);
      assert.equal(host.requests.at(-1).command, 'evaluate');
    } finally {
      await ctx.app.close();
    }
  });

  it('forwards all browser tools over the Unix socket with auth token and agent identity', async () => {
    const ctx = await startApp(host, { allowJs: true });
    try {
      const sessionId = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'task-forward' });
      host.clear();

      const calls = [
        ['browser_navigate', { url: 'http://example.com/' }],
        ['browser_back', {}],
        ['browser_forward', {}],
        ['browser_reload', {}],
        ['browser_snapshot', { max_chars: 2000 }],
        ['browser_get_text', { format: 'markdown', max_chars: 1000 }],
        ['browser_click', { ref: 'e1' }],
        ['browser_type', { ref: 'e2', text: 'hello' }],
        ['browser_fill_form', { fields: [{ ref: 'e3', value: 'abc' }] }],
        ['browser_select_option', { ref: 'e4', values: ['A'] }],
        ['browser_hover', { ref: 'e5' }],
        ['browser_press_key', { key: 'Enter' }],
        ['browser_wait_for', { text: 'Done', timeout: 1 }],
        ['browser_screenshot', {}],
        ['browser_tabs', { action: 'list' }],
        ['browser_reset', {}],
        ['browser_evaluate', { script: 'return 1' }],
      ];

      const pageStateTools = new Set([
        'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload',
        'browser_click', 'browser_type', 'browser_fill_form', 'browser_select_option',
        'browser_hover', 'browser_press_key',
      ]);
      for (const [tool, args] of calls) {
        const before = host.requests.length;
        const result = await callTool(ctx.baseUrl, sessionId, tool, args);
        assert.equal(result.isError, false, `${tool}: ${result.text}`);
        const delta = host.requests.length - before;
        if (pageStateTools.has(tool)) {
          assert.ok(delta >= 1, `${tool} should issue at least the action command`);
          assert.match(result.text, /^URL: /, `${tool} returns a page state`);
        } else {
          assert.equal(delta, 1, `${tool} should issue one socket command`);
        }
        const req = host.requests[before];
        assert.equal(req.authToken, TOKEN, `${tool} must send auth token`);
        assert.match(req.params.agentId, /^agent_[0-9a-f]{32}$/, `${tool} must send agentId`);
        assert.equal(req.params.agentId, req.agentId);
        assert.ok(typeof req.command === 'string' && req.command.length > 0);
      }

      // Screenshot returns MCP image content from dataUrl.
      const shot = await callTool(ctx.baseUrl, sessionId, 'browser_screenshot', {});
      assert.ok(shot.result.content.some((c) => c.type === 'image' && c.data === 'QUJD'));
    } finally {
      await ctx.app.close();
    }
  });

  it('enforces handoff lock, returns result after human end, and requires re-snapshot', async () => {
    const ctx = await startApp(host);
    try {
      const sessionId = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'task-handoff' });

      // Start a blocking browser_handoff call.
      const handoffPromise = callTool(ctx.baseUrl, sessionId, 'browser_handoff', {
        reason: '2FA code',
        instructions: 'Enter the code',
        timeout: 60,
      });

      assert.ok(await waitFor(async () => {
        const res = await fetch(`${ctx.baseUrl}/control/status`, {
          headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
        });
        const body = await res.json();
        return body.mode === 'handoff';
      }), 'handoff should enter handoff mode');

      assert.equal(ctx.vnc.viewOnly, false);
      assert.ok(ctx.vnc.calls.some(([method, arg]) => method === 'setInteractive' && arg === true));

      // Mutating tools are locked; read-only snapshot remains allowed.
      host.clear();
      const clickLocked = await callTool(ctx.baseUrl, sessionId, 'browser_click', { ref: 'e1' });
      assert.equal(clickLocked.isError, true);
      assert.match(clickLocked.text, /Browser is paused for human control; wait for handoff\/takeover to finish/);
      assert.equal(host.requests.length, 0);

      const snapDuring = await callTool(ctx.baseUrl, sessionId, 'browser_snapshot', {});
      assert.equal(snapDuring.isError, false);

      // Human ends handoff through the authenticated control endpoint.
      const endRes = await fetch(`${ctx.baseUrl}/control/handoff/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ completed: true, url: 'https://example.com/after', title: 'After' }),
      });
      assert.equal(endRes.status, 200);
      const endBody = await endRes.json();
      assert.equal(endBody.ok, true);
      assert.equal(endBody.mode, 'agent');

      const handoffResult = await handoffPromise;
      assert.equal(handoffResult.isError, false);
      const parsed = JSON.parse(handoffResult.text);
      assert.equal(parsed.completed, true);
      assert.equal(parsed.url, 'https://example.com/after');
      assert.equal(parsed.title, 'After');
      assert.equal(ctx.vnc.viewOnly, true);

      // Post-handoff refs are invalid until snapshot succeeds.
      const clickStale = await callTool(ctx.baseUrl, sessionId, 'browser_click', { ref: 'e1' });
      assert.equal(clickStale.isError, true);
      assert.match(clickStale.text, /Pre-handoff element refs are invalid; call browser_snapshot before continuing/);

      const snapAfter = await callTool(ctx.baseUrl, sessionId, 'browser_snapshot', {});
      assert.equal(snapAfter.isError, false);
      const clickAfter = await callTool(ctx.baseUrl, sessionId, 'browser_click', { ref: 'e1' });
      assert.equal(clickAfter.isError, false);
    } finally {
      await ctx.app.close();
    }
  });

  it('requires BROWSER_CONTROL_SECRET on /control/status and /control/mode', async () => {
    const noAuth = await fetch(`${appCtx.baseUrl}/control/status`);
    assert.equal(noAuth.status, 401);

    const wrong = await fetch(`${appCtx.baseUrl}/control/status`, {
      headers: { 'X-Browser-Control-Secret': 'wrong' },
    });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${appCtx.baseUrl}/control/status`, {
      headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'agent');

    const modeNoAuth = await fetch(`${appCtx.baseUrl}/control/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'watch' }),
    });
    assert.equal(modeNoAuth.status, 401);

    const toWatch = await fetch(`${appCtx.baseUrl}/control/mode`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Browser-Control-Secret': CONTROL_SECRET,
      },
      body: JSON.stringify({ mode: 'watch' }),
    });
    assert.equal(toWatch.status, 200);
    assert.equal((await toWatch.json()).mode, 'watch');

    const toAgent = await fetch(`${appCtx.baseUrl}/control/mode`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Browser-Control-Secret': CONTROL_SECRET,
      },
      body: JSON.stringify({ mode: 'agent' }),
    });
    assert.equal(toAgent.status, 200);
    assert.equal((await toAgent.json()).mode, 'agent');

    // Human-initiated handoff via control endpoint is allowed; then end it.
    const toHandoff = await fetch(`${appCtx.baseUrl}/control/mode`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Browser-Control-Secret': CONTROL_SECRET,
      },
      body: JSON.stringify({ mode: 'handoff', reason: 'human takeover' }),
    });
    assert.equal(toHandoff.status, 200);
    assert.equal((await toHandoff.json()).mode, 'handoff');
    const end = await fetch(`${appCtx.baseUrl}/control/handoff/end`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Browser-Control-Secret': CONTROL_SECRET,
      },
      body: JSON.stringify({ completed: true }),
    });
    assert.equal(end.status, 200);
  });

  it('never exposes quitBrowser to agents and gates control quit behind CLAUDEZILLA_ALLOW_QUIT=1', async () => {
    const portalCtx = await startApp(host, { env: {} });
    try {
      const sid = await initSession(portalCtx.baseUrl);
      host.clear();
      for (const toolName of ['quitBrowser', 'browser_quit']) {
        const toolDenied = await callTool(portalCtx.baseUrl, sid, toolName, {});
        assert.equal(toolDenied.isError, true);
        assert.match(toolDenied.text, /Unknown tool/);
      }
      assert.equal(host.requests.length, 0);

      const ctrlDenied = await fetch(`${portalCtx.baseUrl}/control/quit`, {
        method: 'POST',
        headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
      });
      assert.equal(ctrlDenied.status, 403);
      assert.equal(host.requests.length, 0);
    } finally {
      await portalCtx.app.close();
    }

    const allowedCtx = await startApp(host, { env: { CLAUDEZILLA_ALLOW_QUIT: '1' } });
    try {
      const sid = await initSession(allowedCtx.baseUrl);
      host.clear();
      const toolAllowed = await callTool(allowedCtx.baseUrl, sid, 'quitBrowser', {});
      assert.equal(toolAllowed.isError, true);
      assert.match(toolAllowed.text, /Unknown tool/);
      assert.equal(host.requests.length, 0);

      const ctrlAllowed = await fetch(`${allowedCtx.baseUrl}/control/quit`, {
        method: 'POST',
        headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
      });
      assert.equal(ctrlAllowed.status, 200);
      const body = await ctrlAllowed.json();
      assert.equal(body.ok, true);
      assert.equal(host.requests.at(-1).command, 'quitBrowser');
    } finally {
      await allowedCtx.app.close();
    }
  });

  it('serves noVNC static assets and blocks path traversal', async () => {
    const novncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-test-'));
    const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-outer-'));
    fs.writeFileSync(path.join(novncDir, 'index.html'), '<html>noVNC</html>');
    fs.writeFileSync(path.join(novncDir, 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(outerDir, 'secret.txt'), 'topsecret');
    let linkCreated = false;
    try {
      fs.symlinkSync(path.join(outerDir, 'secret.txt'), path.join(novncDir, 'leak.txt'));
      linkCreated = true;
    } catch {}

    const ctx = await startApp(host, { novncDir });
    try {
      const index = await fetch(`${ctx.baseUrl}/novnc/`);
      assert.equal(index.status, 200);
      assert.match(await index.text(), /noVNC/);

      const js = await fetch(`${ctx.baseUrl}/novnc/app.js`);
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /javascript/);

      const traversalStatus = await new Promise((resolve, reject) => {
        const req = http.request(`${ctx.baseUrl}/novnc/%2e%2e/secret.txt`, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(traversalStatus === 403 || traversalStatus === 404, `got ${traversalStatus}`);

      if (linkCreated) {
        const symlinkStatus = await new Promise((resolve, reject) => {
          const req = http.request(`${ctx.baseUrl}/novnc/leak.txt`, (res) => {
            res.resume();
            resolve(res.statusCode);
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(symlinkStatus, 403);
      }
    } finally {
      await ctx.app.close();
      fs.rmSync(novncDir, { recursive: true, force: true });
      fs.rmSync(outerDir, { recursive: true, force: true });
    }
  });

  it('fails closed with a generated control secret when none is configured', async () => {
    const ctx = await startApp(host, { controlSecret: undefined, env: {} });
    try {
      assert.match(ctx.app.controlSecret, /^[0-9a-f]{64}$/);
      const noAuth = await fetch(`${ctx.baseUrl}/control/status`);
      assert.equal(noAuth.status, 401);
      const ok = await fetch(`${ctx.baseUrl}/control/status`, {
        headers: { 'X-Browser-Control-Secret': ctx.app.controlSecret },
      });
      assert.equal(ok.status, 200);
    } finally {
      await ctx.app.close();
    }
  });

  it('reads BROWSER_ALLOWED_DOMAINS from the environment when opts.allowedDomains is omitted', async () => {
    const ctx = await startApp(host, {
      env: { BROWSER_ALLOWED_DOMAINS: 'example.com, *.trusted.test' },
      allowPrivate: false,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    try {
      const sid = await initSession(ctx.baseUrl);
      host.clear();
      const blocked = await callTool(ctx.baseUrl, sid, 'browser_navigate', { url: 'https://evil.example/' });
      assert.equal(blocked.isError, true);
      assert.match(blocked.text, /DOMAIN_BLOCKED/);
      assert.equal(host.requests.length, 0);

      const allowed = await callTool(ctx.baseUrl, sid, 'browser_navigate', { url: 'https://example.com/' });
      assert.equal(allowed.isError, false);
      assert.equal(host.requests[0].command, 'navigate');
    } finally {
      await ctx.app.close();
    }
  });

  it('detects trusted input in watch mode, pauses mutating tools, and clears via /control/takeover/end', async () => {
    const trusted = { count: 0, lastAt: null, lastType: null };
    const ctx = await startApp(host);
    host.setResponder((req) => {
      if (req.command === 'getTrustedInputState') {
        return { success: true, result: { ...trusted } };
      }
      return undefined;
    });
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'watch-task' });
      const modeRes = await fetch(`${ctx.baseUrl}/control/mode`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ mode: 'watch' }),
      });
      assert.equal(modeRes.status, 200);

      trusted.count = 1;
      trusted.lastAt = Date.now();
      trusted.lastType = 'keydown';
      const click = await callTool(ctx.baseUrl, sid, 'browser_click', { ref: 'e1' });
      assert.equal(click.isError, true);
      assert.match(click.text, /paused for human control/);

      const statusRes = await fetch(`${ctx.baseUrl}/control/status`, {
        headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
      });
      const status = await statusRes.json();
      assert.equal(status.takeoverPaused, true);

      const noAuth = await fetch(`${ctx.baseUrl}/control/takeover/end`, { method: 'POST' });
      assert.equal(noAuth.status, 401);
      const endRes = await fetch(`${ctx.baseUrl}/control/takeover/end`, {
        method: 'POST',
        headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
      });
      assert.equal(endRes.status, 200);
      const endBody = await endRes.json();
      assert.equal(endBody.takeoverPaused, false);

      const stale = await callTool(ctx.baseUrl, sid, 'browser_click', { ref: 'e1' });
      assert.equal(stale.isError, true);
      assert.match(stale.text, /Pre-handoff element refs are invalid/);
      const snap = await callTool(ctx.baseUrl, sid, 'browser_snapshot', {});
      assert.equal(snap.isError, false);
      const after = await callTool(ctx.baseUrl, sid, 'browser_click', { ref: 'e1' });
      assert.equal(after.isError, false);

      await fetch(`${ctx.baseUrl}/control/mode`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ mode: 'agent' }),
      });
    } finally {
      host.setResponder(null);
      await ctx.app.close();
    }
  });

  it('captures before/after screenshots and fills active url/title on control handoff end', async () => {
    const ctx = await startApp(host);
    host.setResponder((req) => {
      if (req.command === 'screenshot') {
        return { success: true, result: { dataUrl: 'data:image/png;base64,QUJD', width: 800, height: 600 } };
      }
      if (req.command === 'getActiveTab') {
        return { success: true, result: { tabId: 1, url: 'https://active.example/page', title: 'Active Page' } };
      }
      return undefined;
    });
    try {
      const start = await fetch(`${ctx.baseUrl}/control/mode`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ mode: 'handoff', reason: 'human takeover' }),
      });
      assert.equal(start.status, 200);
      const end = await fetch(`${ctx.baseUrl}/control/handoff/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ completed: true }),
      });
      assert.equal(end.status, 200);
      const body = await end.json();
      assert.equal(body.completed, true);
      assert.equal(body.url, 'https://active.example/page');
      assert.equal(body.title, 'Active Page');
      assert.equal(body.audit.hasBeforeScreenshot, true);
      assert.equal(body.audit.hasAfterScreenshot, true);
    } finally {
      host.setResponder(null);
      await ctx.app.close();
    }
  });

  it('indexes browser_tabs select/close over the agent own tabs and removes invalid tab fallbacks', async () => {
    const ctx = await startApp(host);
    host.setResponder((req) => {
      if (req.command === 'getTabs') {
        return { success: true, result: { tabs: [{ tabId: 10 }, { tabId: 11 }] } };
      }
      return undefined;
    });
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'tabs-task' });
      host.clear();
      await callTool(ctx.baseUrl, sid, 'browser_tabs', { action: 'list' });
      assert.equal(host.requests[0].command, 'getTabs');
      assert.equal(host.requests[0].params.ownOnly, true);

      host.clear();
      await callTool(ctx.baseUrl, sid, 'browser_tabs', { action: 'select', index: 1 });
      assert.equal(host.requests[0].command, 'selectTab');
      assert.equal(host.requests[0].params.index, 1);

      host.clear();
      const closed = await callTool(ctx.baseUrl, sid, 'browser_tabs', { action: 'close', index: 0 });
      assert.equal(closed.isError, false);
      const commands = host.requests.map((r) => r.command);
      assert.ok(commands.includes('getTabs'));
      const closeReq = host.requests.find((r) => r.command === 'closeTab');
      assert.ok(closeReq);
      assert.equal(closeReq.params.tabId, 10);
      assert.ok(!commands.includes('browser_tabs'));
    } finally {
      host.setResponder(null);
      await ctx.app.close();
    }
  });

  it('errors browser_fill_form when the submit_ref click fails', async () => {
    const ctx = await startApp(host);
    host.setResponder((req) => {
      if (req.command === 'fillForm') return { success: true, result: { filled: [] } };
      if (req.command === 'click') return { success: false, error: 'not clickable' };
      return undefined;
    });
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'fill-task' });
      const result = await callTool(ctx.baseUrl, sid, 'browser_fill_form', {
        fields: [{ ref: 'e1', value: 'abc' }],
        submit_ref: 'e2',
      });
      assert.equal(result.isError, true);
      assert.match(result.text, /not clickable|Failed to submit form/);
    } finally {
      host.setResponder(null);
      await ctx.app.close();
    }
  });

  it('forwards screenshot ref and full_page parameters', async () => {
    const ctx = await startApp(host);
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'shot-task' });
      host.clear();
      const shot = await callTool(ctx.baseUrl, sid, 'browser_screenshot', { ref: 'e3', full_page: true });
      assert.equal(shot.isError, false);
      const req = host.requests.find((r) => r.command === 'screenshot');
      assert.ok(req);
      assert.equal(req.params.ref, 'e3');
      assert.equal(req.params.full_page, true);
    } finally {
      await ctx.app.close();
    }
  });

  it('DELETE /mcp cleans up the agent tabs and forgets the reaper heartbeat', async () => {
    const ctx = await startApp(host);
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'delete-task' });
      await callTool(ctx.baseUrl, sid, 'browser_get_text', {});
      const agentId = host.requests.at(-1).params.agentId;
      assert.equal(ctx.app.reaper.active(agentId), true);
      host.clear();
      const res = await fetch(`${ctx.baseUrl}/mcp`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sid },
      });
      assert.equal(res.status, 204);
      const cleanupReq = host.requests.find((r) => r.command === 'goodbye' || r.command === 'cleanupOrphanedTabs');
      assert.ok(cleanupReq, 'DELETE should issue a cleanup/goodbye command');
      assert.equal(cleanupReq.params.agentId, agentId);
      assert.equal(ctx.app.reaper.active(agentId), false);
      assert.equal(ctx.app.sessions.has(sid), false);
    } finally {
      await ctx.app.close();
    }
  });

  it('serves vnc.html by default when /novnc/ is requested', async () => {
    const novncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-vnc-'));
    fs.writeFileSync(path.join(novncDir, 'vnc.html'), '<html>noVNC vnc.html</html>');
    fs.writeFileSync(path.join(novncDir, 'vnc_lite.html'), '<html>noVNC lite</html>');
    const ctx = await startApp(host, { novncDir });
    try {
      const res = await fetch(`${ctx.baseUrl}/novnc/`);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /noVNC vnc\.html/);
    } finally {
      await ctx.app.close();
      fs.rmSync(novncDir, { recursive: true, force: true });
    }
  });

  it('rejects browser CSRF headers and non-JSON content types on /mcp', async () => {
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'csrf', version: '1' } },
    });

    const viaOrigin = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: rpcBody,
    });
    assert.equal(viaOrigin.status, 403);

    const viaSecFetch = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: rpcBody,
    });
    assert.equal(viaSecFetch.status, 403);

    const viaTextPlain = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: rpcBody,
    });
    assert.equal(viaTextPlain.status, 415);

    const viaForm = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: rpcBody,
    });
    assert.equal(viaForm.status, 415);

    const viaMultipart = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: rpcBody,
    });
    assert.equal(viaMultipart.status, 415);

    const getWithOrigin = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'GET',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(getWithOrigin.status, 403);

    const deleteWithFetchSite = await fetch(`${appCtx.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(deleteWithFetchSite.status, 403);
  });

  it('redirects GET /novnc to /novnc/ with 302 so relative assets resolve', async () => {
    const res = await fetch(`${appCtx.baseUrl}/novnc`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/novnc/');
  });

  it('rejects browser_navigate and browser_tabs(new) to private/loopback targets when allowPrivate=false', async () => {
    const ctx = await startApp(host, {
      allowPrivate: false,
      lookup: async (hostname) => [{
        address: hostname === 'localhost' ? '127.0.0.1' : '93.184.216.34',
        family: 4,
      }],
    });
    try {
      const sid = await initSession(ctx.baseUrl);
      host.clear();
      for (const url of [
        'http://127.0.0.1:8931/mcp',
        'http://localhost:8931/healthz',
        'http://[::1]/',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.5/',
      ]) {
        const navigated = await callTool(ctx.baseUrl, sid, 'browser_navigate', { url });
        assert.equal(navigated.isError, true, url);
        assert.match(navigated.text, /Blocked|private|loopback/i, url);
      }
      const newTab = await callTool(ctx.baseUrl, sid, 'browser_tabs', {
        action: 'new',
        url: 'http://127.0.0.1:8931/mcp',
      });
      assert.equal(newTab.isError, true);
      assert.match(newTab.text, /Blocked|private|loopback/i);
      assert.equal(host.requests.length, 0);

      const publicNav = await callTool(ctx.baseUrl, sid, 'browser_navigate', { url: 'https://example.com/' });
      assert.equal(publicNav.isError, false);
      assert.equal(host.requests[0].command, 'navigate');
    } finally {
      await ctx.app.close();
    }
  });

  it('aligns allowJs to exact "1" and reads BROWSER_MCP_ALLOW_PRIVATE=1 from the environment', async () => {
    const onlyTrue = await startApp(host, { allowJs: undefined, env: { BROWSER_MCP_ALLOW_JS: 'true' } });
    try {
      assert.equal(onlyTrue.app.allowJs, false);
    } finally {
      await onlyTrue.app.close();
    }

    const exactOne = await startApp(host, { allowJs: undefined, env: { BROWSER_MCP_ALLOW_JS: '1' } });
    try {
      assert.equal(exactOne.app.allowJs, true);
    } finally {
      await exactOne.app.close();
    }

    const privateEnv = await startApp(host, {
      allowJs: false,
      allowPrivate: undefined,
      env: { BROWSER_MCP_ALLOW_PRIVATE: '1' },
      lookup: async () => { throw new Error('DNS lookup should be skipped when private is allowed'); },
    });
    try {
      const sid = await initSession(privateEnv.baseUrl);
      host.clear();
      const navigated = await callTool(privateEnv.baseUrl, sid, 'browser_navigate', { url: 'http://127.0.0.1:8931/healthz' });
      assert.equal(navigated.isError, false);
      assert.equal(host.requests[0].command, 'navigate');
    } finally {
      await privateEnv.app.close();
    }
  });

  it('clamps browser_handoff and /control/mode timeouts to [1000, 600000] ms and rejects non-positive values', async () => {
    const ctx = await startApp(host);
    try {
      const sid = await initSession(ctx.baseUrl);
      const denied = await callTool(ctx.baseUrl, sid, 'browser_handoff', { reason: 'bad timeout', timeout: 0 });
      assert.equal(denied.isError, true);
      assert.match(denied.text, /timeout/i);

      const ctrlDenied = await fetch(`${ctx.baseUrl}/control/mode`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ mode: 'handoff', timeout: 0 }),
      });
      assert.equal(ctrlDenied.status, 400);

      const handoffPromise = callTool(ctx.baseUrl, sid, 'browser_handoff', {
        reason: 'long handoff',
        timeout: 999999,
      });
      assert.ok(await waitFor(async () => {
        const res = await fetch(`${ctx.baseUrl}/control/status`, {
          headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
        });
        const body = await res.json();
        return body.mode === 'handoff';
      }));
      const statusRes = await fetch(`${ctx.baseUrl}/control/status`, {
        headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
      });
      const status = await statusRes.json();
      assert.equal(status.activeHandoff.timeoutMs, 600000);

      const end = await fetch(`${ctx.baseUrl}/control/handoff/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ completed: true }),
      });
      assert.equal(end.status, 200);
      const handoffResult = await handoffPromise;
      assert.equal(handoffResult.isError, false);

      const ctrl = await fetch(`${ctx.baseUrl}/control/mode`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ mode: 'handoff', timeout: 999999 }),
      });
      assert.equal(ctrl.status, 200);
      const ctrlBody = await ctrl.json();
      assert.equal(ctrlBody.handoff.timeoutMs, 600000);
      await fetch(`${ctx.baseUrl}/control/handoff/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ completed: true }),
      });
    } finally {
      await ctx.app.close();
    }
  });

  it('skips reaper expiry and cleanup while a handoff is active, then resumes afterward', async () => {
    let nowMs = 1000;
    const ctx = await startApp(host, {
      agentTimeoutMs: 100,
      reaperIntervalMs: 100000,
      startReaper: false,
      now: () => nowMs,
    });
    try {
      const sid = await initSession(ctx.baseUrl, { 'X-Isidore-Task-Id': 'reaper-handoff' });
      host.clear();
      const handoffPromise = callTool(ctx.baseUrl, sid, 'browser_handoff', {
        reason: 'human controls',
        timeout: 60,
      });
      assert.ok(await waitFor(async () => {
        const res = await fetch(`${ctx.baseUrl}/control/status`, {
          headers: { 'X-Browser-Control-Secret': CONTROL_SECRET },
        });
        return (await res.json()).mode === 'handoff';
      }));
      const agentId = host.requests.find((r) => r.command === 'screenshot')?.params?.agentId
        || host.requests[0].params.agentId;

      nowMs += 1000;
      const reapedDuring = await ctx.app.reaper.sweep();
      assert.deepEqual(reapedDuring, []);
      assert.equal(ctx.app.reaper.active(agentId), true);
      assert.equal(
        host.requests.filter((r) => r.command === 'cleanupOrphanedTabs').length,
        0,
        'must not clean up tabs during active handoff',
      );

      const end = await fetch(`${ctx.baseUrl}/control/handoff/end`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Browser-Control-Secret': CONTROL_SECRET,
        },
        body: JSON.stringify({ completed: true }),
      });
      assert.equal(end.status, 200);
      await handoffPromise;

      nowMs += 1000;
      const reapedAfter = await ctx.app.reaper.sweep();
      assert.deepEqual(reapedAfter, [agentId]);
      assert.equal(ctx.app.reaper.active(agentId), false);
    } finally {
      await ctx.app.close();
    }
  });
});
