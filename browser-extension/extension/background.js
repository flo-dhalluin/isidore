/**
 * Claudezilla Isidore Background Script
 *
 * Bridges the native messaging host with Firefox tabs/content scripts:
 *   - 12-tab pool with per-agent ownership (tabOwners) and active tab per
 *     agent (agentCurrentTab)
 *   - Screenshot mutex (serialized captureVisibleTab / cropped regions)
 *   - Navigation, input, extraction and tab/window commands
 *   - Network request monitoring via webRequest
 *   - Trusted-input event relay (human/noVNC takeover detection)
 *
 * Page content is returned as DATA and never interpreted as instructions.
 * `evaluate` is disabled unless explicitly allowed by config/env.
 */

const NATIVE_HOST = 'claudezilla';
var MAX_POOL_TABS = 12;

let port = null;
let reconnectAttempt = 0;
let reconnectTimer = null;
let nativeOpenedAt = 0;

const pendingRequests = new Map(); // id -> { resolve, reject }
const pendingRequestTimers = new Map();

// Pool ownership: tabId -> agentId, and agentId -> currently selected tabId.
var tabOwners = new Map();
var agentCurrentTab = new Map();
var tabWindows = new Map(); // tabId -> windowId

let primaryWindowId = null;

// Latest trusted-input state reported by content scripts, keyed by tab id.
var trustedInputByTab = new Map();
var lastTrustedInput = { count: 0, lastAt: null, lastType: null };

// Network request log (metadata only; no request bodies).
const networkRequests = [];
const MAX_NETWORK_ENTRIES = 200;
const SENSITIVE_QUERY_PARAMS = [
  'password', 'passwd', 'pwd', 'token', 'api_key', 'apikey', 'secret', 'auth', 'key', 'credential',
];

// Serialized screenshot mutex.
var screenshotLock = Promise.resolve();
var screenshotMutexHolder = null;

const DEFAULT_COMMAND_TIMEOUT_MS = 150000;
const RECONNECT_CONFIG = { initialDelayMs: 1000, maxDelayMs: 30000, backoffMultiplier: 1.5 };

// Opt-in JavaScript evaluation / private navigation. The native host passes
// these flags on its ping/handshake; harnesses may also pre-set the globals.
var ALLOW_JS;
if (typeof ALLOW_JS === 'undefined') ALLOW_JS = false;
var ALLOW_PRIVATE;
if (typeof ALLOW_PRIVATE === 'undefined') ALLOW_PRIVATE = false;

/* ========================================================================== */
/* General helpers                                                            */
/* ========================================================================== */

function normalizeAgentId(agentId) {
  return typeof agentId === 'string' && agentId.trim() ? agentId : 'default';
}

function normalizeTabId(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function shortAgentId(id) {
  const str = String(id ?? 'unknown');
  return str.length > 12 ? `${str.slice(0, 12)}...` : str;
}

function redactSensitiveUrl(url) {
  try {
    const parsed = new URL(url);
    let changed = false;
    for (const [key] of parsed.searchParams) {
      if (SENSITIVE_QUERY_PARAMS.some((p) => key.toLowerCase().includes(p))) {
        parsed.searchParams.set(key, '[REDACTED]');
        changed = true;
      }
    }
    return changed ? parsed.toString() : url;
  } catch (_) {
    return url;
  }
}

function validateUrl(url) {
  if (!url || typeof url !== 'string') throw new Error('url is required');
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw new Error(`Invalid URL: ${err.message}`);
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return url;
  if (parsed.protocol === 'about:' && parsed.pathname === 'blank') return url;
  throw new Error(
    `URL scheme not allowed: ${parsed.protocol}. Only http://, https:// and about:blank are allowed.`
  );
}

function stripRoutingParams(params = {}) {
  const { tabId, agentId, windowId, ...rest } = params || {};
  return rest;
}

async function getTabSafe(tabId) {
  try {
    return await browser.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

function trackTab(tabId, agentId, windowId, { setCurrent = true } = {}) {
  const id = normalizeTabId(tabId);
  if (!id) return;
  tabOwners.set(id, agentId);
  if (windowId !== undefined && windowId !== null) tabWindows.set(id, windowId);
  if (setCurrent) agentCurrentTab.set(agentId, id);
}

function untrackTab(tabId) {
  const id = normalizeTabId(tabId);
  if (!id) return;
  tabOwners.delete(id);
  tabWindows.delete(id);
  for (const [agentId, current] of agentCurrentTab) {
    if (current === id) agentCurrentTab.delete(agentId);
  }
}

function verifyTabOwnership(tabId, agentId, operation = 'access') {
  const id = normalizeTabId(tabId);
  const owner = tabOwners.get(id);
  if (owner && owner !== 'unknown' && agentId && owner !== agentId) {
    throw new Error(
      `OWNERSHIP: Cannot ${operation} tab ${id} (owned by ${shortAgentId(owner)}, you are ${shortAgentId(agentId)})`
    );
  }
  return owner;
}

/* ========================================================================== */
/* Trusted-input state (from content runtime messages)                        */
/* ========================================================================== */

function rememberTrustedInput(tabId, message) {
  const key = tabId === undefined ? null : tabId;
  const state = {
    count: Number(message?.count) || 0,
    lastAt: message?.lastAt ?? null,
    lastType: message?.lastType ?? null,
  };
  trustedInputByTab.set(key, { ...state, receivedAt: Date.now() });
  const lastAt = Number(state.lastAt) || 0;
  const prevLastAt = Number(lastTrustedInput.lastAt) || 0;
  if (state.count >= lastTrustedInput.count || lastAt >= prevLastAt) {
    lastTrustedInput = { ...state };
  }
}

function aggregateTrustedInputState() {
  let count = Number(lastTrustedInput.count) || 0;
  let lastAt = lastTrustedInput.lastAt ?? null;
  let lastType = lastTrustedInput.lastType ?? null;
  for (const cached of trustedInputByTab.values()) {
    if (!cached) continue;
    if ((Number(cached.count) || 0) > count) {
      count = Number(cached.count) || 0;
      lastType = cached.lastType ?? lastType;
    }
    const at = Number(cached.lastAt) || 0;
    const prev = Number(lastAt) || 0;
    if (at > prev) {
      lastAt = cached.lastAt;
      lastType = cached.lastType ?? lastType;
    }
  }
  return { count, lastAt, lastType };
}

/* ========================================================================== */
/* Navigation SSRF guard (webRequest blocking)                               */
/* ========================================================================== */

function privateNavigationAllowed() {
  const allowedValue = (value) =>
    value === true || value === 1 || value === '1' || value === 'true' || value === 'TRUE';
  try {
    if (allowedValue(ALLOW_PRIVATE)) return true;
    if (typeof globalThis !== 'undefined' && allowedValue(globalThis.ALLOW_PRIVATE)) return true;
    if (typeof window !== 'undefined' && allowedValue(window.ALLOW_PRIVATE)) return true;
  } catch (_) { /* ignore */ }
  return false;
}

function parseIPv4(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value >>> 0;
}

const IPV4_BLOCKED_RANGES = [
  ['0.0.0.0', 8], // "this" / unspecified
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved / broadcast
];

function isBlockedIPv4(ip) {
  const value = parseIPv4(ip);
  if (value === null) return true;
  for (const [base, prefix] of IPV4_BLOCKED_RANGES) {
    const start = parseIPv4(base);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) === (start & mask)) return true;
  }
  return false;
}

function parseIPv6(ip) {
  if (typeof ip !== 'string') return null;
  let text = ip.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  // Convert a trailing embedded IPv4 address (e.g. ::ffff:127.0.0.1) into
  // two hexadecimal groups.
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

function isBlockedIPv6(ip) {
  const groups = parseIPv6(ip);
  if (!groups) return true;

  // Unspecified (::) and loopback (::1).
  if (groups.every((g) => g === 0)) return true;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96) forms.
  if (groups.slice(0, 5).every((g) => g === 0)) {
    if (groups[5] === 0xffff || groups[5] === 0) {
      const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
      return isBlockedIPv4(v4);
    }
  }
  // IPv4-translated (::ffff:0:a.b.c.d) form.
  if (groups.slice(0, 4).every((g) => g === 0) && groups[4] === 0xffff && groups[5] === 0) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIPv4(v4);
  }

  // NAT64 well-known prefix (64:ff9b::/96) and local-use NAT64 (64:ff9b:1::/48).
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    if (groups[2] === 0x0001) return true;
    if (groups.slice(2, 6).every((g) => g === 0)) return true;
  }

  // Link-local (fe80::/10) and deprecated site-local (fec0::/10).
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Unique local addresses (fc00::/7).
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Multicast (ff00::/8).
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isPrivateHostname(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  host = host.replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'local' || host.endsWith('.local')) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isBlockedIPv4(host);

  if (host.includes(':')) return isBlockedIPv6(host);
  return false;
}

function navigationBlockReason(url, options = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return 'invalid navigation URL';
  }
  const protocol = parsed.protocol;
  if (protocol === 'about:') {
    if (parsed.href === 'about:blank' || parsed.pathname === 'blank') return null;
    return `navigation to ${protocol} is not allowed`;
  }
  if (protocol === 'moz-extension:') return null;
  const allowed = options.allowWebSocket
    ? ['http:', 'https:', 'ws:', 'wss:']
    : ['http:', 'https:'];
  if (!allowed.includes(protocol)) {
    return `navigation to ${protocol} is not allowed`;
  }
  if (privateNavigationAllowed()) return null;
  if (isPrivateHostname(parsed.hostname)) {
    return `navigation to private/loopback address ${parsed.hostname} is not allowed`;
  }
  return null;
}

function isExtensionRequestOrigin(details) {
  if (!details || typeof details !== 'object') return false;
  const candidates = [details.originUrl, details.documentUrl, details.initiator];
  if (Array.isArray(details.frameAncestors)) {
    for (const ancestor of details.frameAncestors) {
      if (typeof ancestor === 'string') candidates.push(ancestor);
      else if (ancestor && typeof ancestor === 'object') candidates.push(ancestor.url);
    }
  }
  return candidates.some((value) => typeof value === 'string' && value.startsWith('moz-extension:'));
}

function requestBlockReason(details) {
  if (!details || typeof details.url !== 'string') return 'invalid request URL';
  let parsed;
  try {
    parsed = new URL(details.url);
  } catch (_) {
    return 'invalid request URL';
  }
  const type = details.type || '';
  const isNavigation = type === 'main_frame' || type === 'sub_frame';
  const protocol = parsed.protocol;
  const localSchemes = ['moz-extension:', 'about:', 'blob:', 'data:'];
  if (!isNavigation && localSchemes.includes(protocol)) {
    // Extension pages may load about:/blob:/data: subresources; local schemes
    // cannot reach loopback services regardless of their origin.
    if (protocol === 'moz-extension:' || isExtensionRequestOrigin(details)) return null;
    return null;
  }
  return navigationBlockReason(details.url, { allowWebSocket: !isNavigation });
}

/* ========================================================================== */
/* WebRequest network log                                                     */
/* ========================================================================== */

if (typeof browser !== 'undefined' && browser.webRequest) {
  if (browser.webRequest.onBeforeRequest?.addListener) {
    browser.webRequest.onBeforeRequest.addListener(
      (details) => {
        networkRequests.push({
          requestId: details.requestId,
          url: redactSensitiveUrl(details.url),
          method: details.method,
          type: details.type,
          tabId: details.tabId,
          timestamp: details.timeStamp || Date.now(),
          status: 'pending',
        });
        if (networkRequests.length > MAX_NETWORK_ENTRIES) networkRequests.shift();
        const reason = requestBlockReason(details);
        if (reason) {
          try {
            console.warn('[claudezilla] blocked request:', details.type, reason);
          } catch (_) { /* ignore */ }
          return { cancel: true };
        }
        return {};
      },
      { urls: ['<all_urls>'] },
      ['blocking']
    );
  }
  if (browser.webRequest.onCompleted?.addListener) {
    browser.webRequest.onCompleted.addListener(
      (details) => {
        const entry = networkRequests.find((r) => r.requestId === details.requestId);
        if (entry) {
          entry.status = 'completed';
          entry.statusCode = details.statusCode;
          entry.duration = (details.timeStamp || Date.now()) - entry.timestamp;
        }
      },
      { urls: ['<all_urls>'] },
      ['responseHeaders']
    );
  }
  if (browser.webRequest.onErrorOccurred?.addListener) {
    browser.webRequest.onErrorOccurred.addListener(
      (details) => {
        const entry = networkRequests.find((r) => r.requestId === details.requestId);
        if (entry) {
          entry.status = 'error';
          entry.error = details.error;
          entry.duration = (details.timeStamp || Date.now()) - entry.timestamp;
        }
      },
      { urls: ['<all_urls>'] }
    );
  }
}

function getNetworkRequests(params = {}) {
  const { tabId, type, status, clear = false, limit = 50 } = params;
  let requests = [...networkRequests];
  const wantedTab = normalizeTabId(tabId);
  if (wantedTab !== null) requests = requests.filter((r) => r.tabId === wantedTab);
  if (type) requests = requests.filter((r) => r.type === type);
  if (status) requests = requests.filter((r) => r.status === status);
  const numLimit = Math.max(1, Math.floor(Number(limit) || 50));
  requests = requests.slice(-numLimit);
  const total = networkRequests.length;
  if (clear) networkRequests.length = 0;
  return {
    ...(wantedTab !== null ? { tabId: wantedTab } : {}),
    requests,
    total,
    filtered: requests.length,
  };
}

/* ========================================================================== */
/* Native messaging connection                                                */
/* ========================================================================== */

function handleHostResponse(message) {
  const pending = pendingRequests.get(message.id);
  if (!pending) return;
  pendingRequests.delete(message.id);
  const timer = pendingRequestTimers.get(message.id);
  if (timer) clearTimeout(timer);
  pendingRequestTimers.delete(message.id);
  if (message.success) pending.resolve(message.result);
  else pending.reject(new Error(message.error || 'Unknown error'));
}

function handleNativeMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'command') {
    handleCommandFromHost(message);
    return;
  }
  if (message.id !== undefined && (Object.prototype.hasOwnProperty.call(message, 'success') || pendingRequests.has(message.id))) {
    handleHostResponse(message);
    return;
  }
  if (message.type === 'trusted_input') {
    rememberTrustedInput(null, message);
  }
  if (message.type === 'config') {
    if (typeof message.allowJs === 'boolean') ALLOW_JS = message.allowJs;
    if (typeof message.allowPrivate === 'boolean') ALLOW_PRIVATE = message.allowPrivate;
  }
}

async function handleCommandFromHost(message) {
  const { id, command, params = {} } = message;
  try {
    const result = await handleCliCommand(command, params && typeof params === 'object' ? params : {});
    if (port && typeof port.postMessage === 'function') {
      port.postMessage({ id, success: true, result });
    }
  } catch (error) {
    const payload = {
      id,
      success: false,
      error: error?.message || String(error),
    };
    if (error && error.code) payload.details = error;
    if (port && typeof port.postMessage === 'function') {
      try { port.postMessage(payload); } catch (_) { /* port closed */ }
    }
  }
}

function scheduleReconnect() {
  if (port || reconnectTimer) return;
  const delay = Math.min(
    RECONNECT_CONFIG.initialDelayMs * Math.pow(RECONNECT_CONFIG.backoffMultiplier, reconnectAttempt),
    RECONNECT_CONFIG.maxDelayMs
  );
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!port) connect();
  }, delay);
}

function connect() {
  if (port) return;
  if (typeof browser === 'undefined' || !browser.runtime?.connectNative) return;
  nativeOpenedAt = Date.now();
  try {
    const opened = browser.runtime.connectNative(NATIVE_HOST);
    port = opened;
    opened.onMessage?.addListener((message) => {
      reconnectAttempt = 0;
      handleNativeMessage(message);
    });
    // Fetch host config (allowJs / allowPrivate) after connecting.
    Promise.resolve().then(() => sendToHost('ping', {}, 5000)).then((info) => {
      if (info && typeof info.allowJs === 'boolean') ALLOW_JS = info.allowJs;
      if (info && typeof info.allowPrivate === 'boolean') ALLOW_PRIVATE = info.allowPrivate;
    }).catch(() => {});
    opened.onDisconnect?.addListener((disconnected) => {
      const error = disconnected?.error?.message || 'native host disconnected';
      if (port === opened) port = null;
      for (const [id, { reject }] of pendingRequests) {
        reject(new Error(`Native host disconnected: ${error}`));
        const timer = pendingRequestTimers.get(id);
        if (timer) clearTimeout(timer);
      }
      pendingRequests.clear();
      pendingRequestTimers.clear();
      if (Date.now() - nativeOpenedAt > RECONNECT_CONFIG.maxDelayMs) reconnectAttempt = 0;
      scheduleReconnect();
    });
  } catch (_) {
    port = null;
    scheduleReconnect();
  }
}

/**
 * Send an extension-initiated command to the native host.
 */
function sendToHost(command, params = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!port) connect();
    if (!port) {
      reject(new Error('Failed to connect to native host'));
      return;
    }
    const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingRequests.set(id, { resolve, reject });
    const timer = setTimeout(() => {
      pendingRequestTimers.delete(id);
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error(`Request timed out after ${timeoutMs}ms (command: ${command})`));
      }
    }, timeoutMs);
    pendingRequestTimers.set(id, timer);
    port.postMessage({ id, command, params });
  });
}

/* ========================================================================== */
/* Tab pool / window helpers                                                  */
/* ========================================================================== */

async function closeTrackedTab(tabId) {
  const id = normalizeTabId(tabId);
  if (!id) return;
  untrackTab(id);
  try {
    await browser.tabs.remove(id);
  } catch (_) {
    // Already closed or never existed; tracking is cleaned either way.
  }
}

async function ensurePoolCapacity(agentId) {
  if (tabOwners.size < MAX_POOL_TABS) return;
  const ownIds = [];
  for (const [id, owner] of tabOwners) {
    if (owner === agentId) ownIds.push(id);
  }
  if (ownIds.length > 0) {
    // Reclaim this agent's oldest tab rather than refusing its own new tab.
    await closeTrackedTab(ownIds[0]);
    return;
  }

  const ownerCounts = {};
  for (const owner of tabOwners.values()) {
    const key = shortAgentId(owner || 'unknown');
    ownerCounts[key] = (ownerCounts[key] || 0) + 1;
  }
  const breakdown = Object.entries(ownerCounts).map(([id, count]) => `${id}: ${count}`).join(', ');
  const unownedTabIds = [...tabOwners.entries()]
    .filter(([, owner]) => owner === 'unknown')
    .map(([id]) => id);
  const error = new Error(
    `POOL_FULL: Tab pool full (${MAX_POOL_TABS}/${MAX_POOL_TABS}). You have no tabs to evict.` +
    (unownedTabIds.length ? ` Unowned tabs that can be closed: ${unownedTabIds.join(', ')}.` : '')
  );
  error.code = 'POOL_FULL';
  error.tabPool = `${tabOwners.size}/${MAX_POOL_TABS}`;
  error.ownerBreakdown = breakdown;
  error.unownedTabIds = unownedTabIds;
  error.hint = unownedTabIds.length > 0
    ? 'Unowned tabs can be closed by any agent: close one with closeTab.'
    : 'Close one of your own tabs before creating another.';
  throw error;
}

async function resolveExistingWindowId() {
  if (primaryWindowId !== null) {
    try {
      if (browser.windows?.get) {
        const win = await browser.windows.get(primaryWindowId);
        if (win && win.id !== undefined) return win.id;
      } else {
        return primaryWindowId;
      }
    } catch (_) {
      primaryWindowId = null;
    }
  }
  if (browser.windows?.getLastFocused) {
    try {
      const win = await browser.windows.getLastFocused();
      if (win && win.id !== undefined) {
        primaryWindowId = win.id;
        return win.id;
      }
    } catch (_) { /* ignore */ }
  }
  if (browser.windows?.getAll) {
    try {
      const all = await browser.windows.getAll();
      if (all && all[0] && all[0].id !== undefined) {
        primaryWindowId = all[0].id;
        return all[0].id;
      }
    } catch (_) { /* ignore */ }
  }
  return null;
}

async function createTabForAgent(agentId, { url = 'about:blank', windowId = null, active = true } = {}) {
  await ensurePoolCapacity(agentId);
  let targetWindowId = windowId !== null ? windowId : await resolveExistingWindowId();

  if (targetWindowId === null) {
    if (!browser.windows?.create) {
      throw new Error('No browser window is available to create a tab');
    }
    const win = await browser.windows.create({ url, focused: true });
    targetWindowId = win.id;
    primaryWindowId = win.id;
    let tab = win.tabs && win.tabs[0];
    if (!tab) {
      try {
        const tabs = await browser.tabs.query({ windowId: targetWindowId });
        tab = tabs && tabs[0];
      } catch (_) { /* ignore */ }
    }
    if (!tab) {
      tab = await browser.tabs.create({ windowId: targetWindowId, url: url || 'about:blank', active: true });
    }
    trackTab(tab.id, agentId, targetWindowId);
    return tab;
  }

  const tab = await browser.tabs.create({ windowId: targetWindowId, url: url || 'about:blank', active });
  trackTab(tab.id, agentId, targetWindowId);
  return tab;
}

async function adoptInitialTabIfEmpty(agentId) {
  if (tabOwners.size > 0) return false;
  if (!browser.tabs?.query) return false;
  let tabs = [];
  try {
    tabs = await browser.tabs.query({ active: true, currentWindow: true });
  } catch (_) { tabs = []; }
  if ((!tabs || tabs.length === 0) && browser.tabs?.query) {
    try { tabs = await browser.tabs.query({ active: true }); } catch (_) { tabs = []; }
  }
  const tab = tabs && tabs[0];
  if (!tab || tab.id === undefined || tab.id === null) return false;
  trackTab(tab.id, agentId, tab.windowId);
  return true;
}

async function ensureTabForAgent(agentId, { create = true, operation = 'access' } = {}) {
  if (tabOwners.size === 0) await adoptInitialTabIfEmpty(agentId);
  const current = agentCurrentTab.get(agentId);
  if (current !== undefined && tabOwners.has(current)) {
    if (agentCurrentTab.get(agentId) === current && tabOwners.get(current) === agentId) {
      return current;
    }
    if (tabOwners.get(current) === agentId || tabOwners.get(current) === 'unknown') {
      agentCurrentTab.set(agentId, current);
      return current;
    }
  }

  let lastOwned = null;
  for (const [tabId, owner] of tabOwners) {
    if (owner === agentId) lastOwned = tabId;
  }
  if (lastOwned !== null) {
    agentCurrentTab.set(agentId, lastOwned);
    return lastOwned;
  }

  if (!create) return null;
  const tab = await createTabForAgent(agentId, { url: 'about:blank', active: true });
  agentCurrentTab.set(agentId, tab.id);
  return tab.id;
}

async function resolveTargetTab(params = {}, { create = true, operation = 'access' } = {}) {
  const agentId = normalizeAgentId(params.agentId);
  const explicit = normalizeTabId(params.tabId ?? params.tab ?? params.currentTab);
  if (explicit !== null) {
    verifyTabOwnership(explicit, params.agentId ? agentId : null, operation);
    if (tabOwners.has(explicit)) {
      agentCurrentTab.set(agentId, explicit);
    }
    return explicit;
  }
  const tabId = await ensureTabForAgent(agentId, { create, operation });
  if (tabId === null) throw new Error('No tab available for this session');
  return tabId;
}

async function getTabInfo(tabId, agentId = null) {
  const id = normalizeTabId(tabId);
  const tab = await getTabSafe(id);
  const ownerId = tabOwners.get(id) ?? null;
  const result = {
    tabId: id,
    id,
    windowId: tab?.windowId ?? tabWindows.get(id) ?? primaryWindowId ?? null,
    url: tab?.url ?? '',
    title: tab?.title ?? '',
    active: !!tab?.active,
    ownerId,
    agentId: ownerId,
  };
  if (agentId !== null) {
    result.current = agentCurrentTab.get(agentId) === id;
  } else {
    result.current = [...agentCurrentTab.values()].includes(id);
  }
  return result;
}

async function executeInTab(tabId, action, params = {}) {
  let response;
  try {
    response = await browser.tabs.sendMessage(tabId, { action, params });
  } catch (err) {
    const message = err?.message || String(err);
    if (/Receiving end does not exist|Could not establish connection/i.test(message)) {
      const tab = await getTabSafe(tabId);
      throw new Error(
        `CONTENT_SCRIPT_UNAVAILABLE: Cannot communicate with tab ${tabId}` +
        (tab ? ` (${tab.url || 'unknown url'})` : '') +
        '. The page may still be loading or may not allow content scripts.'
      );
    }
    throw err;
  }
  if (response && typeof response === 'object' && response.success === false) {
    throw new Error(response.error || 'Content script action failed');
  }
  if (response && typeof response === 'object' && response.success === true) {
    return response.result;
  }
  return response;
}

async function routeContentAction(params, action, options = {}) {
  const { create = true, operation = action, includeTabId = true } = options;
  const agentId = normalizeAgentId(params.agentId);
  const tabId = await resolveTargetTab(params, { create, operation });
  const contentParams = stripRoutingParams(params);
  if (action === 'getAccessibilitySnapshot' &&
      contentParams.maxText === undefined && contentParams.max_text === undefined) {
    contentParams.maxText = 160;
  }
  const raw = await executeInTab(tabId, action, contentParams);
  let result;
  if (action === 'getAccessibilitySnapshot') {
    const info = await getTabInfo(tabId, agentId);
    const rawText = typeof raw === 'string'
      ? raw
      : (raw && typeof raw === 'object'
        ? (raw.snapshot ?? raw.outline ?? raw.text ?? raw.value ?? '')
        : String(raw ?? ''));
    let outline = typeof rawText === 'string' ? rawText : String(rawText ?? '');
    const requestedLimit = Number(params.maxChars ?? params.max_chars);
    if (Number.isFinite(requestedLimit) && requestedLimit > 0 && outline.length > requestedLimit) {
      outline = outline.slice(0, Math.floor(requestedLimit)) +
        `\n… (snapshot truncated at ${Math.floor(requestedLimit)} of ${outline.length} chars)`;
    }
    const rawUrl = raw && typeof raw === 'object' ? raw.url : undefined;
    const rawTitle = raw && typeof raw === 'object' ? raw.title : undefined;
    result = {
      url: rawUrl || info.url || '',
      title: rawTitle || info.title || '',
      snapshot: outline,
      text: outline,
      outline,
    };
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    result = { ...raw };
  } else if (typeof raw === 'string') {
    result = { value: raw, text: raw };
  } else {
    result = { value: raw };
  }
  return includeTabId ? { tabId, ...result } : result;
}

/* ========================================================================== */
/* Navigation helper                                                          */
/* ========================================================================== */

async function waitForTabLoadedIfNeeded(tabId, timeoutMs = 5000) {
  const tab = await getTabSafe(tabId);
  if (!tab || tab.status !== 'loading') return tab;
  if (!browser.tabs?.onUpdated?.addListener) return tab;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { browser.tabs.onUpdated.removeListener(listener); } catch (_) { /* ignore */ }
      resolve();
    };
    const listener = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo && changeInfo.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    browser.tabs.onUpdated.addListener(listener);
  });
  return getTabSafe(tabId);
}

/* ========================================================================== */
/* Screenshot                                                                 */
/* ========================================================================== */

async function captureScreenshot(params = {}) {
  const agentId = normalizeAgentId(params.agentId);
  const tabId = await resolveTargetTab(params, { create: true, operation: 'screenshot' });
  let tab = await getTabSafe(tabId);
  const windowId = params.windowId ?? tab?.windowId ?? tabWindows.get(tabId) ?? primaryWindowId ?? undefined;

  // captureVisibleTab captures the selected tab; select ours when needed.
  if (tab && !tab.active && browser.tabs?.update) {
    try {
      await browser.tabs.update(tabId, { active: true });
      tab = await getTabSafe(tabId);
    } catch (_) { /* ignore */ }
  }

  const format = params.format === 'jpeg' ? 'jpeg' : 'png';
  const captureOptions = { format };
  if (format === 'jpeg' && params.quality !== undefined) {
    const q = Number(params.quality);
    if (Number.isFinite(q)) captureOptions.quality = Math.min(100, Math.max(1, Math.round(q)));
  }

  // Cropped region support via explicit rect or element ref.
  const rawRegion = params.rect ?? params.crop ?? params.region ?? params.clip;
  let rect = null;
  if (rawRegion && typeof rawRegion === 'object') {
    const x = Number(rawRegion.x ?? 0);
    const y = Number(rawRegion.y ?? 0);
    const width = Number(rawRegion.width ?? rawRegion.w);
    const height = Number(rawRegion.height ?? rawRegion.h);
    if ([x, y, width, height].every((n) => Number.isFinite(n)) && width > 0 && height > 0) {
      rect = { x, y, width, height };
    }
  } else if (params.ref) {
    try {
      const r = await executeInTab(tabId, 'getElementRect', { ref: params.ref });
      if (r && typeof r === 'object') {
        const x = Number(r.x ?? 0);
        const y = Number(r.y ?? 0);
        const width = Number(r.width);
        const height = Number(r.height);
        if ([x, y, width, height].every((n) => Number.isFinite(n)) && width > 0 && height > 0) {
          rect = { x, y, width, height };
        }
      }
    } catch (error) {
      throw new Error(`Failed to locate ref ${params.ref} for screenshot: ${error?.message || error}`);
    }
  }

  const fullPage = params.full_page === true || params.fullPage === true;
  if (!rect && fullPage) {
    try {
      const metrics = await executeInTab(tabId, 'getPageMetrics', {});
      if (metrics && typeof metrics === 'object') {
        const width = Number(metrics.width);
        const height = Number(metrics.height);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          rect = { x: 0, y: 0, width: Math.round(width), height: Math.round(height) };
        }
      }
    } catch (_) { /* fall back to viewport */ }
  }
  if (rect) captureOptions.rect = rect;

  let dataUrl;
  if (rect && browser.tabs?.captureTab) {
    try {
      dataUrl = await browser.tabs.captureTab(tabId, captureOptions);
    } catch (err) {
      if (browser.tabs?.captureVisibleTab) {
        dataUrl = await browser.tabs.captureVisibleTab(windowId, captureOptions);
      } else {
        throw err;
      }
    }
  } else if (browser.tabs?.captureVisibleTab) {
    try {
      dataUrl = await browser.tabs.captureVisibleTab(windowId, captureOptions);
    } catch (err) {
      if (browser.tabs.captureTab) {
        dataUrl = await browser.tabs.captureTab(tabId, captureOptions);
      } else {
        throw err;
      }
    }
  } else if (browser.tabs?.captureTab) {
    dataUrl = await browser.tabs.captureTab(tabId, captureOptions);
  } else {
    throw new Error('Screenshot capture API is unavailable');
  }

  const result = {
    tabId,
    format,
    dataUrl,
  };
  if (rect) {
    result.rect = rect;
    result.width = rect.width;
    result.height = rect.height;
  }
  if (params.width !== undefined) result.width = params.width;
  if (params.height !== undefined) result.height = params.height;
  if (fullPage) result.fullPage = true;
  if (params.fullPage !== undefined) result.fullPage = !!params.fullPage;
  return result;
}

async function screenshot(params = {}) {
  const request = screenshotLock.then(async () => {
    screenshotMutexHolder = {
      agentId: normalizeAgentId(params.agentId),
      acquiredAt: Date.now(),
    };
    try {
      return await captureScreenshot(params);
    } finally {
      screenshotMutexHolder = null;
    }
  });
  // Swallow errors on the lock copy so a failed capture does not poison the chain.
  screenshotLock = request.then(() => {}, () => {});
  return request;
}

/* ========================================================================== */
/* Evaluate gate                                                              */
/* ========================================================================== */

function globalAllowsJs() {
  const allowedValue = (value) =>
    value === true || value === 1 || value === '1' || value === 'true' || value === 'TRUE';
  try {
    if (allowedValue(ALLOW_JS)) return true;
    if (typeof globalThis !== 'undefined' && allowedValue(globalThis.ALLOW_JS)) return true;
    if (typeof window !== 'undefined' && allowedValue(window.ALLOW_JS)) return true;
  } catch (_) { /* ignore */ }
  return false;
}

async function isJsEvaluationAllowed() {
  return globalAllowsJs();
}

function normalizeEvaluateRef(ref) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (/^e\d+$/i.test(trimmed)) return `e${trimmed.slice(1)}`;
  let match = /^ref[_-]?(\d+)$/i.exec(trimmed);
  if (match) return `e${match[1]}`;
  match = /^ref_[0-9a-z]+_(\d+)$/i.exec(trimmed);
  if (match) return `e${match[1]}`;
  return trimmed;
}

function prefersStatementScript(script) {
  const trimmed = String(script).trim();
  if (/^return\b/.test(trimmed)) return true;
  return /(^|[;\n])\s*(?:var|let|const|if|for|while|switch|try|throw|function)\b/.test(trimmed);
}

function buildEvaluateCode(script, ref, mode) {
  const refKey = normalizeEvaluateRef(ref);
  const statement = mode === 'body' ? script : `return (${script});`;
  const selector = refKey ? `[data-mcp-ref="${String(refKey).replace(/"/g, '\\"')}"]` : null;
  return `(function() {
  var __ref = ${JSON.stringify(ref === undefined ? null : ref)};
  var __key = ${JSON.stringify(refKey)};
  var __selector = ${JSON.stringify(selector)};
  var __element = null;
  if (__ref) {
    var __map = (typeof window !== 'undefined' && window.__mcpRefs) || null;
    if (__map && typeof __map.get === 'function' && __key) __element = __map.get(__key) || null;
    if (!__element && __selector && typeof document !== 'undefined') {
      try { __element = document.querySelector(__selector); } catch (__e) {}
    }
    if (!__element || __element.isConnected === false) {
      throw new Error(${JSON.stringify(String(ref))} + ' is stale or not found on the current page. Re-read the page to get fresh references.');
    }
  }
  var __fn = function(element) {
${statement}
  };
  var __result = __fn.call(__element, __element);
  var __type = typeof __result;
  var __serialized;
  try {
    __serialized = __result === undefined ? null : JSON.parse(JSON.stringify(__result));
  } catch (__e) {
    __serialized = String(__result);
  }
  return { result: __serialized, type: __type };
})();`;
}

async function evaluateViaExecuteScript(tabId, script, ref) {
  const modes = prefersStatementScript(script) ? ['body', 'expr'] : ['expr', 'body'];
  let lastError = null;
  let sawSyntaxError = false;
  for (let i = 0; i < modes.length; i += 1) {
    const code = buildEvaluateCode(script, ref, modes[i]);
    try {
      const rawResults = await browser.tabs.executeScript(tabId, { code });
      const raw = Array.isArray(rawResults) ? rawResults[0] : rawResults;
      if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'result')) {
        return { script, result: raw.result, type: raw.type };
      }
      let serialized = raw === undefined ? null : raw;
      try {
        serialized = raw === undefined ? null : JSON.parse(JSON.stringify(raw));
      } catch (_) {
        serialized = String(raw);
      }
      return { script, result: serialized, type: typeof raw };
    } catch (error) {
      lastError = error;
      const message = error?.message || String(error);
      const syntaxError = error?.name === 'SyntaxError' ||
        /\bsyntaxerror\b|unexpected token|unexpected end|missing \) after argument list/i.test(message);
      if (!syntaxError || i === modes.length - 1) break;
      sawSyntaxError = true;
    }
  }
  return {
    script,
    error: lastError?.message || String(lastError || (sawSyntaxError ? 'SyntaxError' : 'Unknown error')),
    type: 'error',
  };
}

/* ========================================================================== */
/* Command handlers                                                           */
/* ========================================================================== */

const DEVICE_VIEWPORTS = {
  'iphone-se': { width: 375, height: 667, type: 'mobile' },
  'iphone-14': { width: 390, height: 844, type: 'mobile' },
  'iphone-14-pro-max': { width: 430, height: 932, type: 'mobile' },
  'pixel-7': { width: 412, height: 915, type: 'mobile' },
  'galaxy-s23': { width: 360, height: 780, type: 'mobile' },
  'ipad-mini': { width: 768, height: 1024, type: 'tablet' },
  'ipad-pro-11': { width: 834, height: 1194, type: 'tablet' },
  'ipad-pro-12': { width: 1024, height: 1366, type: 'tablet' },
  laptop: { width: 1366, height: 768, type: 'desktop' },
  desktop: { width: 1920, height: 1080, type: 'desktop' },
};

async function handleCliCommand(command, params = {}) {
  switch (command) {
    case 'ping':
      return { pong: true, timestamp: Date.now() };

    case 'version': {
      let manifestVersion = '0.8.0';
      try { manifestVersion = browser.runtime?.getManifest?.().version || manifestVersion; } catch (_) { /* ignore */ }
      return {
        extension: manifestVersion,
        version: manifestVersion,
        browser: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        features: [
          'tab-pool', 'tab-ownership', 'screenshot-mutex', 'cropped-screenshot',
          'back-forward-reload', 'hover', 'select-option', 'fill-form',
          'trusted-input', 'reset-session', 'quit-browser',
        ],
      };
    }

    case 'navigate': {
      const url = validateUrl(params.url);
      const agentId = normalizeAgentId(params.agentId);
      const tabId = await resolveTargetTab(params, { create: true, operation: 'navigate' });
      await browser.tabs.update(tabId, { url });
      const tab = await waitForTabLoadedIfNeeded(tabId, 5000);
      const info = await getTabInfo(tabId, agentId);
      return {
        tabId,
        windowId: info.windowId,
        url: tab?.url || info.url || url,
        title: tab?.title || info.title || '',
        navigated: true,
      };
    }

    case 'goBack': {
      const tabId = await resolveTargetTab(params, { create: true, operation: 'go back in' });
      if (typeof browser.tabs.goBack !== 'function') throw new Error('browser.tabs.goBack is unavailable');
      await browser.tabs.goBack(tabId);
      const tab = await waitForTabLoadedIfNeeded(tabId, 5000);
      const info = await getTabInfo(tabId, normalizeAgentId(params.agentId));
      return { tabId, url: tab?.url || info.url, title: tab?.title || info.title, navigated: true, direction: 'back' };
    }

    case 'goForward': {
      const tabId = await resolveTargetTab(params, { create: true, operation: 'go forward in' });
      if (typeof browser.tabs.goForward !== 'function') throw new Error('browser.tabs.goForward is unavailable');
      await browser.tabs.goForward(tabId);
      const tab = await waitForTabLoadedIfNeeded(tabId, 5000);
      const info = await getTabInfo(tabId, normalizeAgentId(params.agentId));
      return { tabId, url: tab?.url || info.url, title: tab?.title || info.title, navigated: true, direction: 'forward' };
    }

    case 'reload': {
      const tabId = await resolveTargetTab(params, { create: true, operation: 'reload' });
      if (typeof browser.tabs.reload !== 'function') throw new Error('browser.tabs.reload is unavailable');
      await browser.tabs.reload(tabId);
      const tab = await waitForTabLoadedIfNeeded(tabId, 5000);
      const info = await getTabInfo(tabId, normalizeAgentId(params.agentId));
      return { tabId, url: tab?.url || info.url, title: tab?.title || info.title, reloaded: true };
    }

    case 'getActiveTab': {
      const agentId = params.agentId ? normalizeAgentId(params.agentId) : null;
      if (agentId) {
        const current = agentCurrentTab.get(agentId);
        if (current !== undefined && tabOwners.has(current)) {
          return getTabInfo(current, agentId);
        }
      }
      let tabs = [];
      try { tabs = await browser.tabs.query({ active: true, currentWindow: true }); } catch (_) { tabs = []; }
      if ((!tabs || tabs.length === 0) && browser.tabs?.query) {
        try { tabs = await browser.tabs.query({ active: true }); } catch (_) { tabs = []; }
      }
      const tab = tabs && tabs[0];
      if (!tab) return null;
      return {
        tabId: tab.id,
        id: tab.id,
        windowId: tab.windowId,
        url: tab.url || '',
        title: tab.title || '',
        active: true,
        ownerId: tabOwners.get(tab.id) ?? null,
      };
    }

    case 'newTab': {
      const agentId = normalizeAgentId(params.agentId);
      const url = params.url ? validateUrl(params.url) : 'about:blank';
      const tab = await createTabForAgent(agentId, {
        url,
        windowId: params.windowId ?? null,
        active: params.active !== false,
      });
      const info = await getTabInfo(tab.id, agentId);
      return {
        ...info,
        created: true,
        tabCount: tabOwners.size,
        maxTabs: MAX_POOL_TABS,
      };
    }

    case 'selectTab': {
      const agentId = normalizeAgentId(params.agentId);
      await adoptInitialTabIfEmpty(agentId);
      let tabId = normalizeTabId(params.tabId ?? params.tab);
      if (tabId === null && params.index !== undefined) {
        const owned = [...tabOwners.entries()].filter(([, owner]) => owner === agentId).map(([id]) => id);
        const idx = Number(params.index);
        if (Number.isInteger(idx) && idx >= 0 && idx < owned.length) tabId = owned[idx];
      }
      if (tabId === null) throw new Error('tabId is required');
      verifyTabOwnership(tabId, params.agentId ? agentId : null, 'select');
      if (!tabOwners.has(tabId)) {
        const tab = await getTabSafe(tabId);
        if (!tab) throw new Error(`Tab ${tabId} not found`);
        // Adopt an explicit existing tab into the requesting agent's ownership.
        tabOwners.set(tabId, agentId);
        if (tab.windowId !== undefined) tabWindows.set(tabId, tab.windowId);
      }
      agentCurrentTab.set(agentId, tabId);
      try { await browser.tabs.update(tabId, { active: true }); } catch (_) { /* ignore */ }
      const info = await getTabInfo(tabId, agentId);
      return { ...info, selected: true };
    }

    case 'closeTab': {
      const agentId = normalizeAgentId(params.agentId);
      await adoptInitialTabIfEmpty(agentId);
      let tabId = normalizeTabId(params.tabId ?? params.tab);
      if (tabId === null && params.index !== undefined) {
        const owned = [...tabOwners.entries()].filter(([, owner]) => owner === agentId).map(([id]) => id);
        const idx = Number(params.index);
        if (Number.isInteger(idx) && idx >= 0 && idx < owned.length) tabId = owned[idx];
      }
      if (tabId === null) throw new Error('tabId is required');
      const owner = tabOwners.get(tabId);
      if (owner && owner !== 'unknown' && params.agentId && owner !== params.agentId) {
        throw new Error(
          `OWNERSHIP: Tab ${tabId} was created by ${shortAgentId(owner)}. ` +
          `You (${shortAgentId(params.agentId)}) cannot close another agent's tab.`
        );
      }
      const tracked = tabOwners.has(tabId);
      untrackTab(tabId);
      if (tracked || await getTabSafe(tabId)) {
        try {
          await browser.tabs.remove(tabId);
        } catch (err) {
          if (tracked) throw err;
        }
      }
      return {
        closed: true,
        tabId,
        tabCount: tabOwners.size,
        maxTabs: MAX_POOL_TABS,
      };
    }

    case 'getTabs': {
      const agentId = normalizeAgentId(params.agentId);
      await adoptInitialTabIfEmpty(agentId);
      const tabsInfo = [];
      const ownOnly = params.ownOnly === true || params.own_only === true;
      for (const [tabId, ownerId] of tabOwners) {
        if (ownOnly && ownerId !== agentId) continue;
        const info = await getTabInfo(tabId, ownerId);
        info.ownerId = ownerId;
        info.agentId = ownerId;
        tabsInfo.push(info);
      }
      return {
        windowId: primaryWindowId,
        tabs: tabsInfo,
        tabCount: tabsInfo.length,
        count: tabsInfo.length,
        maxTabs: MAX_POOL_TABS,
      };
    }

    case 'createWindow': {
      const agentId = normalizeAgentId(params.agentId);
      const url = params.url ? validateUrl(params.url) : 'about:blank';
      await ensurePoolCapacity(agentId);
      const createOptions = { url, focused: params.focused !== false };
      if (params.private === true || params.incognito === true) createOptions.incognito = true;
      for (const key of ['width', 'height', 'left', 'top']) {
        if (typeof params[key] === 'number') createOptions[key] = params[key];
      }
      if (!browser.windows?.create) throw new Error('browser.windows.create is unavailable');
      const win = await browser.windows.create(createOptions);
      primaryWindowId = win.id;
      let tab = win.tabs && win.tabs[0];
      if (!tab && browser.tabs?.query) {
        try {
          const tabs = await browser.tabs.query({ windowId: win.id });
          tab = tabs && tabs[0];
        } catch (_) { /* ignore */ }
      }
      if (!tab) {
        tab = await browser.tabs.create({ windowId: win.id, url, active: true });
      }
      trackTab(tab.id, agentId, win.id);
      const info = await getTabInfo(tab.id, agentId);
      return {
        windowId: win.id,
        tabId: tab.id,
        ownerId: agentId,
        tabCount: tabOwners.size,
        maxTabs: MAX_POOL_TABS,
        url: info.url || url,
        title: info.title || '',
        created: true,
        isNewWindow: true,
      };
    }

    case 'closeWindow': {
      let windowId = params.windowId ?? null;
      if (windowId === null && params.tabId !== undefined) {
        const tab = await getTabSafe(normalizeTabId(params.tabId));
        if (tab) windowId = tab.windowId;
      }
      if (windowId === null && params.agentId) {
        const current = agentCurrentTab.get(normalizeAgentId(params.agentId));
        if (current !== undefined) {
          const tab = await getTabSafe(current);
          if (tab) windowId = tab.windowId;
        }
      }
      if (windowId === null) windowId = primaryWindowId;
      if (windowId === null) windowId = await resolveExistingWindowId();
      if (windowId === undefined || windowId === null) throw new Error('No window to close');

      // Refuse to close a window shared by multiple agents.
      const windowTabIds = new Set();
      for (const [tabId, winId] of tabWindows) {
        if (winId === windowId) windowTabIds.add(tabId);
      }
      try {
        if (browser.tabs?.query) {
          const tabs = await browser.tabs.query({ windowId });
          for (const tab of tabs || []) windowTabIds.add(tab.id);
        }
      } catch (_) { /* ignore */ }
      const owners = new Set();
      for (const tabId of windowTabIds) {
        const owner = tabOwners.get(tabId);
        if (owner && owner !== 'unknown') owners.add(owner);
      }
      const requester = params.agentId || null;
      if (owners.size > 1 || (owners.size === 1 && requester && !owners.has(requester))) {
        const otherOwners = [...owners].filter((owner) => owner !== requester);
        throw new Error(
          `OWNERSHIP: Cannot close window ${windowId} - other agents have tabs open: ` +
          `${otherOwners.map(shortAgentId).join(', ')}. Close your own tabs first.`
        );
      }

      let tabsClosed = 0;
      for (const tabId of windowTabIds) {
        if (tabOwners.has(tabId) || tabWindows.has(tabId)) {
          untrackTab(tabId);
          tabsClosed += 1;
        }
      }
      await browser.windows.remove(windowId);
      if (primaryWindowId === windowId) primaryWindowId = null;
      return { closed: true, windowId, tabsClosed };
    }

    case 'getWindows': {
      let windows = [];
      try { windows = await browser.windows.getAll({ populate: true }); } catch (_) { windows = []; }
      return (windows || []).map((win) => ({
        windowId: win.id,
        id: win.id,
        private: !!win.incognito,
        focused: !!win.focused,
        tabCount: win.tabs ? win.tabs.length : 0,
      }));
    }

    case 'resizeWindow': {
      let windowId = params.windowId ?? null;
      if (windowId === null) {
        const current = normalizeAgentId(params.agentId);
        const tabId = agentCurrentTab.get(current) ?? (params.tabId ? normalizeTabId(params.tabId) : null);
        if (tabId !== null) {
          const tab = await getTabSafe(tabId);
          if (tab) windowId = tab.windowId;
        }
      }
      if (windowId === null) windowId = await resolveExistingWindowId();
      if (windowId === null) throw new Error('No window to resize');
      const update = {};
      for (const key of ['width', 'height', 'left', 'top']) {
        if (params[key] !== undefined) update[key] = params[key];
      }
      if (!browser.windows?.update) throw new Error('browser.windows.update is unavailable');
      const win = await browser.windows.update(windowId, update);
      return {
        windowId: win.id ?? windowId,
        width: win.width,
        height: win.height,
        left: win.left,
        top: win.top,
      };
    }

    case 'setViewport': {
      let width;
      let height;
      let deviceType = 'desktop';
      let device = params.device || null;
      if (device && DEVICE_VIEWPORTS[device]) {
        width = DEVICE_VIEWPORTS[device].width;
        height = DEVICE_VIEWPORTS[device].height;
        deviceType = DEVICE_VIEWPORTS[device].type;
      } else if (params.width && params.height) {
        width = Number(params.width);
        height = Number(params.height);
        deviceType = width < 768 ? 'mobile' : width < 1024 ? 'tablet' : 'desktop';
      } else {
        throw new Error(`Specify a device preset (${Object.keys(DEVICE_VIEWPORTS).join(', ')}) or width/height`);
      }
      const agentId = normalizeAgentId(params.agentId);
      let windowId = params.windowId ?? null;
      if (windowId === null) {
        const current = agentCurrentTab.get(agentId);
        if (current !== undefined) {
          const tab = await getTabSafe(current);
          if (tab) windowId = tab.windowId;
        }
      }
      if (windowId === null) windowId = await resolveExistingWindowId();
      if (windowId === null) throw new Error('No window for viewport');
      const chromeHeight = 80;
      const win = await browser.windows.update(windowId, { width, height: height + chromeHeight });
      return {
        device: device || 'custom',
        viewport: { width, height },
        window: { width: win.width, height: win.height },
        type: deviceType,
        availableDevices: Object.keys(DEVICE_VIEWPORTS),
      };
    }

    case 'getContent':
      return routeContentAction(params, 'getContent');

    case 'click':
      return routeContentAction(params, 'click');

    case 'type':
      return routeContentAction(params, 'type');

    case 'fillForm':
      return routeContentAction(params, 'fillForm');

    case 'selectOption':
      return routeContentAction(params, 'selectOption');

    case 'hover':
      return routeContentAction(params, 'hover');

    case 'pressKey':
      return routeContentAction(params, 'pressKey');

    case 'scroll':
      return routeContentAction(params, 'scroll');

    case 'waitFor':
      return routeContentAction(params, 'waitFor');

    case 'screenshot':
      return screenshot(params);

    case 'getConsoleLogs':
      return routeContentAction(params, 'getConsoleLogs');

    case 'getNetworkRequests':
      return getNetworkRequests(params);

    case 'evaluate': {
      if (!(await isJsEvaluationAllowed())) {
        throw new Error(
          'evaluate is disabled: JavaScript evaluation requires ALLOW_JS to be enabled in config/environment.'
        );
      }
      const script = params.script ?? params.expression;
      if (!script || typeof script !== 'string') throw new Error('script is required');
      if (script.length > 50000) throw new Error('script too long (max 50000 characters)');
      const evalParams = {
        ...params,
        script,
        ref: params.ref,
      };
      if (typeof browser.tabs?.executeScript === 'function') {
        const tabId = await resolveTargetTab(params, { create: true, operation: 'evaluate in' });
        const result = await evaluateViaExecuteScript(tabId, script, params.ref);
        return { tabId, ...result };
      }
      return routeContentAction(evalParams, 'evaluate', { operation: 'evaluate in' });
    }

    case 'getElementInfo':
      return routeContentAction(params, 'getElementInfo');

    case 'getPageState':
      return routeContentAction(params, 'getPageState');

    case 'getAccessibilitySnapshot':
      return routeContentAction(params, 'getAccessibilitySnapshot');

    case 'find':
      return routeContentAction(params, 'find');

    case 'resetSession': {
      const agentId = normalizeAgentId(params.agentId);
      // Clear cookies and origin storage before reopening a blank tab.
      try {
        if (browser.cookies?.getAll && browser.cookies?.remove) {
          const cookies = await browser.cookies.getAll({});
          for (const cookie of cookies || []) {
            const host = String(cookie.domain || '').replace(/^\./, '');
            const scheme = cookie.secure ? 'https' : 'http';
            const pathPart = cookie.path || '/';
            try {
              await browser.cookies.remove({
                url: `${scheme}://${host}${pathPart}`,
                name: cookie.name,
                storeId: cookie.storeId,
              });
            } catch (_) { /* best effort */ }
          }
        }
      } catch (_) { /* cookies API unavailable */ }
      try {
        if (browser.browsingData?.remove) {
          await browser.browsingData.remove({}, {
            cookies: true,
            localStorage: true,
            indexedDB: true,
            cache: true,
          });
        }
      } catch (_) { /* browsingData API unavailable */ }

      const ownedIds = [];
      for (const [tabId, owner] of tabOwners) {
        if (owner === agentId) ownedIds.push(tabId);
      }
      const closedTabIds = [];
      for (const tabId of ownedIds) {
        await closeTrackedTab(tabId);
        closedTabIds.push(tabId);
      }
      // Ensure a clean blank tab for the next command.
      const tab = await createTabForAgent(agentId, { url: 'about:blank', active: true });
      const info = await getTabInfo(tab.id, agentId);
      return {
        ...info,
        reset: true,
        agentId,
        closedTabIds,
        tabsClosed: closedTabIds.length,
        tabId: tab.id,
        url: 'about:blank',
        tabCount: tabOwners.size,
      };
    }

    case 'getTrustedInputState': {
      const agentId = normalizeAgentId(params.agentId);
      let tabId = normalizeTabId(params.tabId);
      if (tabId === null) {
        const current = agentCurrentTab.get(agentId);
        if (current !== undefined && tabOwners.has(current)) tabId = current;
      }
      if (tabId !== null) {
        try {
          const response = await executeInTab(tabId, 'getTrustedInputState', {});
          if (response && typeof response === 'object' &&
              (typeof response.count === 'number' || response.count === undefined && response.lastType !== undefined)) {
            const state = {
              count: Number(response.count) || 0,
              lastAt: response.lastAt ?? null,
              lastType: response.lastType ?? null,
            };
            rememberTrustedInput(tabId, state);
            return { tabId, ...state };
          }
        } catch (_) { /* fall back to background cache */ }
      }
      const cached = trustedInputByTab.get(tabId) || aggregateTrustedInputState();
      return {
        tabId,
        count: cached.count,
        lastAt: cached.lastAt,
        lastType: cached.lastType,
      };
    }

    case 'resetTrustedInputState': {
      const agentId = normalizeAgentId(params.agentId);
      let tabId = normalizeTabId(params.tabId);
      if (tabId === null) {
        const current = agentCurrentTab.get(agentId);
        if (current !== undefined && tabOwners.has(current)) tabId = current;
      }
      if (tabId !== null) {
        trustedInputByTab.delete(tabId);
        try {
          const response = await executeInTab(tabId, 'resetTrustedInputState', {});
          if (response && typeof response === 'object' &&
              (typeof response.count === 'number' || response.count === undefined && response.lastType !== undefined)) {
            trustedInputByTab.clear();
            lastTrustedInput = { count: 0, lastAt: null, lastType: null };
            return {
              reset: true,
              tabId,
              count: Number(response.count) || 0,
              lastAt: response.lastAt ?? null,
              lastType: response.lastType ?? null,
            };
          }
          trustedInputByTab.clear();
          lastTrustedInput = { count: 0, lastAt: null, lastType: null };
          return { reset: true, tabId, count: 0, lastAt: null, lastType: null };
        } catch (_) { /* fall through to cache reset */ }
      }
      trustedInputByTab.clear();
      lastTrustedInput = { count: 0, lastAt: null, lastType: null };
      return { reset: true, tabId, count: 0, lastAt: null, lastType: null };
    }

    case 'cleanupOrphanedTabs': {
      const closedTabIds = [];
      const targetIds = new Set();

      const explicitAgent = params.agentId;
      if (typeof explicitAgent === 'string' && explicitAgent) {
        for (const [tabId, owner] of tabOwners) {
          if (owner === explicitAgent) targetIds.add(tabId);
        }
      } else if (Array.isArray(params.activeAgents) || Array.isArray(params.keepAgentIds)) {
        const keep = new Set(params.activeAgents || params.keepAgentIds);
        for (const [tabId, owner] of tabOwners) {
          if (!keep.has(owner)) targetIds.add(tabId);
        }
      } else if (Array.isArray(params.tabIds)) {
        for (const id of params.tabIds) {
          const tabId = normalizeTabId(id);
          if (tabId !== null) targetIds.add(tabId);
        }
      } else {
        // No selector: remove tracking for tabs that no longer exist.
        for (const tabId of [...tabOwners.keys()]) {
          if (!(await getTabSafe(tabId))) untrackTab(tabId);
        }
      }

      for (const tabId of targetIds) {
        await closeTrackedTab(tabId);
        closedTabIds.push(tabId);
      }

      if (params.agentId) agentCurrentTab.delete(normalizeAgentId(params.agentId));

      return {
        tabsClosed: closedTabIds.length,
        closedTabIds,
        tabCount: tabOwners.size,
        maxTabs: MAX_POOL_TABS,
      };
    }

    case 'goodbye': {
      const agentId = params.agentId;
      if (typeof agentId !== 'string' || !agentId) throw new Error('agentId is required');
      const targetIds = [];
      for (const [tabId, owner] of tabOwners) {
        if (owner === agentId) targetIds.push(tabId);
      }
      const closedTabIds = [];
      for (const tabId of targetIds) {
        await closeTrackedTab(tabId);
        closedTabIds.push(tabId);
      }
      agentCurrentTab.delete(agentId);
      return {
        tabsClosed: closedTabIds.length,
        closedTabIds,
        agentId,
        tabCount: tabOwners.size,
        maxTabs: MAX_POOL_TABS,
      };
    }

    case 'quitBrowser': {
      let windows = [];
      try {
        windows = await browser.windows.getAll();
      } catch (_) {
        windows = [];
      }
      const ids = (windows || []).map((win) => win.id).filter((id) => id !== undefined && id !== null);
      if (ids.length === 0) {
        return { quitting: true, windows: 0, windowIds: [] };
      }
      let keepId = primaryWindowId;
      if (keepId === undefined || keepId === null || !ids.includes(keepId)) {
        // Prefer a window that still has a tracked tab; otherwise the last window.
        let trackedWindow = null;
        for (const tabId of tabOwners.keys()) {
          if (tabWindows.has(tabId) && ids.includes(tabWindows.get(tabId))) {
            trackedWindow = tabWindows.get(tabId);
            break;
          }
        }
        keepId = trackedWindow ?? ids[ids.length - 1];
      }
      const order = [...ids.filter((id) => id !== keepId), keepId];

      // Give the native reply a moment to leave before closing windows, and
      // close the primary window last so Firefox restores it on next start.
      setTimeout(async () => {
        for (const id of order) {
          try {
            await browser.windows.remove(id);
          } catch (_) { /* already closed */ }
        }
      }, 200);

      return { quitting: true, windows: order.length, windowIds: order };
    }

    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

/* ========================================================================== */
/* Extension event wiring                                                     */
/* ========================================================================== */

if (typeof browser !== 'undefined' && browser.runtime?.onMessage?.addListener) {
  browser.runtime.onMessage.addListener((message, sender) => {
    if (message && message.type === 'trusted_input') {
      rememberTrustedInput(sender?.tab?.id, message);
      return Promise.resolve({ success: true });
    }
    const action = message?.action;
    return Promise.resolve({ success: false, error: `Action not allowed: ${action}` });
  });
}

if (typeof browser !== 'undefined' && browser.tabs?.onRemoved?.addListener) {
  browser.tabs.onRemoved.addListener((tabId) => {
    untrackTab(tabId);
  });
}

if (typeof browser !== 'undefined' && browser.windows?.onRemoved?.addListener) {
  browser.windows.onRemoved.addListener((windowId) => {
    if (primaryWindowId === windowId) primaryWindowId = null;
    for (const [tabId, winId] of [...tabWindows.entries()]) {
      if (winId === windowId) untrackTab(tabId);
    }
  });
}

// Connect to the native host on startup (auto-reconnects on disconnect).
if (typeof browser !== 'undefined' && browser.runtime?.connectNative) {
  connect();
}
