import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const BACKGROUND_SOURCE = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
const CONTENT_SOURCE = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');

function loadBackground({ preload = {}, executeScriptImpl } = {}) {
  const calls = {
    onBeforeRequest: null,
    executeScript: [],
  };
  const tabs = new Map([
    [1, { id: 1, windowId: 1, url: 'https://example.com/', title: 'Example', active: true, status: 'complete' }],
  ]);
  let nextTabId = 2;

  const browser = {
    runtime: {
      onMessage: { addListener() {} },
      getManifest() { return { version: '0.8.0' }; },
    },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
      async get(id) { return tabs.get(Number(id)) || null; },
      async create(opts = {}) {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: opts.windowId ?? 1,
          url: opts.url || 'about:blank',
          title: '',
          active: opts.active !== false,
          status: 'complete',
        };
        tabs.set(id, tab);
        return tab;
      },
      async update(id, changes = {}) {
        const tab = tabs.get(Number(id));
        if (tab) Object.assign(tab, changes);
        return tab;
      },
      async query() { return [...tabs.values()]; },
      async remove(id) { tabs.delete(Number(id)); },
      async sendMessage() { return { success: true, result: {} }; },
      async executeScript(tabId, injection) {
        calls.executeScript.push({ tabId, ...injection });
        if (typeof executeScriptImpl === 'function') {
          return executeScriptImpl(tabId, injection, calls.executeScript.length);
        }
        return [{ result: 'ok', type: 'string' }];
      },
    },
    windows: {
      async getLastFocused() { return { id: 1 }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
      onRemoved: { addListener() {} },
    },
    webRequest: {
      onBeforeRequest: {
        addListener(fn, filter, opts) {
          calls.onBeforeRequest = fn;
          calls.onBeforeRequestFilter = filter;
          calls.onBeforeRequestOpts = opts;
        },
      },
      onCompleted: { addListener() {} },
      onErrorOccurred: { addListener() {} },
    },
    cookies: {},
    browsingData: {},
  };

  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'test-user-agent' },
    performance: { now: () => Date.now() },
    browser,
    document: {
      body: null,
      documentElement: null,
      title: '',
      readyState: 'complete',
      visibilityState: 'visible',
      URL: 'https://example.com/',
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {},
    },
    location: { href: 'https://example.com/', origin: 'https://example.com' },
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
    addEventListener() {},
    removeEventListener() {},
    ...preload,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_SOURCE, sandbox, { filename: 'extension/background.js' });
  return { sandbox, browser, calls, tabs };
}

let requestCounter = 0;
function requestDetails(url, type, extra = {}) {
  requestCounter += 1;
  return {
    requestId: `req-${requestCounter}`,
    url,
    type,
    method: 'GET',
    tabId: 1,
    timeStamp: Date.now(),
    ...extra,
  };
}

describe('extension/background.js SSRF and webRequest guard', () => {
  it('isPrivateHostname blocks special-use IPv4 and IPv6 ranges matching mcp/ssrf.js', () => {
    const { sandbox } = loadBackground();
    const blocked = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.255',
      '192.0.0.1',
      '198.18.0.1',
      '198.19.255.255',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '0.0.0.0',
      'localhost',
      'foo.local',
      'foo.localhost',
      '[::1]',
      '::',
      '[fe80::1]',
      '[fe90::1]',
      '[febf::1]',
      '[fec0::1]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[ff02::1]',
      '[64:ff9b::7f00:1]',
      '[64:ff9b:1::1]',
      '[::127.0.0.1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:0:127.0.0.1]',
      '[::ffff:169.254.169.254]',
    ];
    for (const host of blocked) {
      assert.equal(sandbox.isPrivateHostname(host), true, `${host} should be blocked`);
    }

    const allowed = [
      'example.com',
      '93.184.216.34',
      '8.8.8.8',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '[2001:4860:4860::8888]',
      '[::ffff:8.8.8.8]',
    ];
    for (const host of allowed) {
      assert.equal(sandbox.isPrivateHostname(host), false, `${host} should be allowed`);
    }
  });

  it('blocks loopback/private subresources, WebSockets, and NAT64/CGNAT/fe80 navigations', () => {
    const { calls } = loadBackground();
    assert.equal(typeof calls.onBeforeRequest, 'function');
    assert.deepEqual([...calls.onBeforeRequestOpts], ['blocking']);

    const blocked = [
      ['ws://127.0.0.1:6080/websockify', 'websocket'],
      ['wss://127.0.0.1:6080/websockify', 'websocket'],
      ['http://169.254.169.254/latest/meta-data/', 'xmlhttprequest'],
      ['http://127.0.0.1:8931/mcp', 'beacon'],
      ['http://localhost:8931/mcp', 'ping'],
      ['http://100.64.0.1/', 'sub_frame'],
      ['http://100.64.0.1/', 'main_frame'],
      ['http://[64:ff9b::7f00:1]/', 'main_frame'],
      ['http://[64:ff9b:1::1]/', 'image'],
      ['http://[fe90::1]/', 'script'],
      ['http://[fec0::1]/', 'object'],
      ['http://[ff02::1]/', 'other'],
      ['http://192.0.0.1/', 'script'],
      ['http://198.18.0.1/', 'image'],
      ['http://224.0.0.1/', 'other'],
      ['http://240.0.0.1/', 'main_frame'],
      ['http://foo.local/', 'xmlhttprequest'],
    ];
    for (const [url, type] of blocked) {
      const result = calls.onBeforeRequest(requestDetails(url, type));
      assert.equal(result?.cancel, true, `${type} ${url} should be cancelled`);
    }

    const allowed = [
      ['https://example.com/app.js', 'script', {}],
      ['wss://example.com/socket', 'websocket', {}],
      ['https://example.com/frame', 'sub_frame', {}],
      ['about:blank', 'main_frame', {}],
      ['data:image/png;base64,AAAA', 'image', { originUrl: 'moz-extension://ext-id/background.html' }],
      ['blob:https://example.com/123', 'xmlhttprequest', { originUrl: 'moz-extension://ext-id/background.html' }],
      ['moz-extension://ext-id/icon.png', 'image', {}],
    ];
    for (const [url, type, extra] of allowed) {
      const result = calls.onBeforeRequest(requestDetails(url, type, extra));
      assert.notEqual(result?.cancel, true, `${type} ${url} should be allowed`);
    }
  });

  it('tracks tabOwners with per-agent ownership and enforces ownership', async () => {
    const { sandbox } = loadBackground();
    const created = await sandbox.handleCliCommand('newTab', {
      agentId: 'agent_a',
      url: 'https://example.com/',
    });
    assert.equal(created.created, true);
    assert.equal(sandbox.tabOwners.get(created.tabId), 'agent_a');
    assert.equal(sandbox.agentCurrentTab.get('agent_a'), created.tabId);

    await assert.rejects(
      () => sandbox.handleCliCommand('selectTab', { agentId: 'agent_b', tabId: created.tabId }),
      /OWNERSHIP/,
    );

    const tabs = await sandbox.handleCliCommand('getTabs', { agentId: 'agent_a' });
    assert.equal(tabs.tabs.some((t) => t.tabId === created.tabId && t.ownerId === 'agent_a'), true);
  });

  it('evaluates via browser.tabs.executeScript when allowJs is enabled and gates otherwise', async () => {
    const disabled = loadBackground();
    await assert.rejects(
      () => disabled.sandbox.handleCliCommand('evaluate', {
        agentId: 'agent_a',
        script: 'document.title',
      }),
      /evaluate is disabled/,
    );

    const { sandbox, calls } = loadBackground({
      preload: { ALLOW_JS: true },
      executeScriptImpl: async (_tabId, injection) => {
        if (injection.code.includes('document.title')) {
          return [{ result: 'Example', type: 'string' }];
        }
        return [{ result: 'BUTTON', type: 'string' }];
      },
    });
    const result = await sandbox.handleCliCommand('evaluate', {
      agentId: 'agent_a',
      script: 'return document.title',
    });
    assert.equal(result.result, 'Example');
    assert.equal(result.type, 'string');
    assert.equal(calls.executeScript.length, 1);
    assert.match(calls.executeScript[0].code, /return document\.title/);

    const refResult = await sandbox.handleCliCommand('evaluate', {
      agentId: 'agent_a',
      script: 'element.tagName',
      ref: 'ref_1',
    });
    assert.equal(refResult.result, 'BUTTON');
    assert.equal(calls.executeScript.length, 2);
    assert.match(calls.executeScript[1].code, /__mcpRefs/);
    assert.match(calls.executeScript[1].code, /data-mcp-ref/);
    assert.match(calls.executeScript[1].code, /e1/);
  });
});

function createDomElement(tagName, {
  attrs = {},
  text = '',
  rect = { x: 0, y: 0, left: 0, top: 0, width: 120, height: 24 },
  children = [],
} = {}) {
  const attrsMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    childNodes: [],
    parentElement: null,
    isConnected: true,
    innerText: text,
    textContent: text,
    value: '',
    disabled: false,
    isContentEditable: false,
    getAttribute(name) { return attrsMap.has(name) ? attrsMap.get(name) : null; },
    setAttribute(name, value) { attrsMap.set(name, String(value)); },
    hasAttribute(name) { return attrsMap.has(name); },
    removeAttribute(name) { attrsMap.delete(name); },
    getBoundingClientRect() { return { ...rect }; },
    getClientRects() { return [{ ...rect }]; },
    focus() {},
    click() {},
    scrollIntoView() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  for (const child of children) {
    if (child && typeof child === 'object') child.parentElement = el;
    el.childNodes.push(child);
  }
  return el;
}

function loadContent() {
  const button = createDomElement('button', { text: 'Click me' });
  const textNode = { nodeType: 3, textContent: 'Hello world', nodeValue: 'Hello world', parentElement: null };
  const body = createDomElement('body', { text: 'Hello world Click me', children: [textNode, button] });
  const document = {
    body,
    documentElement: body,
    title: 'Test Page',
    readyState: 'complete',
    visibilityState: 'visible',
    URL: 'https://example.com/',
    activeElement: body,
    getElementById() { return null; },
    querySelector(selector) {
      if (selector === '[data-mcp-ref="e1"]') return button;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };

  const eventListeners = new Map();
  const sentMessages = [];
  let messageListener = null;
  const browser = {
    runtime: {
      onMessage: {
        addListener(fn) { messageListener = fn; },
      },
      sendMessage(message) {
        sentMessages.push(message);
        return Promise.resolve({ success: true });
      },
    },
  };

  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => Date.now() },
    document,
    browser,
    location: { href: 'https://example.com/', origin: 'https://example.com' },
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    addEventListener(type, fn) {
      if (!eventListeners.has(type)) eventListeners.set(type, []);
      eventListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = eventListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(CONTENT_SOURCE, sandbox, { filename: 'extension/content.js' });
  return {
    sandbox,
    button,
    sentMessages,
    eventListeners,
    dispatchWindowEvent(type, event) {
      for (const fn of eventListeners.get(type) || []) fn(event);
    },
    async sendAction(action, params = {}) {
      assert.equal(typeof messageListener, 'function');
      return messageListener({ action, params }, {}, undefined);
    },
  };
}

describe('extension/content.js snapshot, trusted input, and waitFor timeout', () => {
  it('builds an accessibility snapshot with refs in window.__mcpRefs', async () => {
    const ctx = loadContent();
    const response = await ctx.sendAction('getAccessibilitySnapshot', {});
    assert.equal(response.success, true);
    assert.match(response.result, /button "Click me" \[ref=e1\]/);
    assert.equal(ctx.sandbox.window.__mcpRefs.has('e1'), true);
    assert.equal(ctx.sandbox.window.__mcpRefs.get('e1'), ctx.button);
    assert.equal(ctx.button.getAttribute('data-mcp-ref'), 'e1');
  });

  it('captures only trusted input events and notifies the background script', async () => {
    const ctx = loadContent();
    ctx.dispatchWindowEvent('keydown', { isTrusted: false, type: 'keydown' });
    ctx.dispatchWindowEvent('keydown', { isTrusted: true, type: 'keydown' });
    const state = await ctx.sendAction('getTrustedInputState');
    assert.equal(state.success, true);
    assert.equal(state.result.count, 1);
    assert.equal(state.result.lastType, 'keydown');
    assert.equal(ctx.sentMessages.some((m) => m.type === 'trusted_input' && m.count === 1), true);

    const reset = await ctx.sendAction('resetTrustedInputState');
    assert.equal(reset.success, true);
    assert.equal(reset.result.count, 0);
  });

  it('honors timeout: 0 in waitFor instead of defaulting to 10 seconds', async () => {
    const ctx = loadContent();
    const started = Date.now();
    const response = await ctx.sendAction('waitFor', { text: 'not present', timeout: 0 });
    const elapsed = Date.now() - started;
    assert.equal(response.success, false);
    assert.match(response.error, /after 0ms/);
    assert.ok(elapsed < 500, `waitFor(timeout=0) should return immediately, took ${elapsed}ms`);
  });
});
