#!/usr/bin/env node

/**
 * Phase 5 A/B evaluation harness for streamable-HTTP MCP browser servers.
 *
 * Zero external dependencies (Node 24 built-ins only). The harness runs a
 * fixed suite of MCP flows against two backends (Selenium and the extension
 * browser front-end) and reports per-backend success rate, latency (p50/mean),
 * snapshot character/token size, screenshot bytes, and handoff availability.
 *
 * Usage:
 *   node bench/ab-eval.mjs \
 *     --selenium-url http://browser:8931/mcp \
 *     --extension-url http://browser-extension:8931/mcp \
 *     --target-url http://fixtures:8000/form.html
 *
 * Library:
 *   import { runEvalSuite } from './bench/ab-eval.mjs';
 *   const report = await runEvalSuite({ seleniumUrl, extensionUrl, tasks });
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const DEFAULT_TARGET_URL = 'https://example.com/';
export const DEFAULT_TIMEOUT_MS = 30000;
export const SNAPSHOT_DEFAULT_MAX_CHARS = 8000;
export const GET_TEXT_DEFAULT_MAX_CHARS = 4000;

export const FLOW_TOOLS = Object.freeze([
  'browser_navigate',
  'browser_snapshot',
  'browser_get_text',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_screenshot',
]);

const FLOW_TOOL_SET = new Set(FLOW_TOOLS);

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function estimateTokens(chars) {
  const value = Number(chars);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.ceil(value / 4);
}

function errorMessage(error) {
  if (!error) return 'Unknown error';
  return error.message || String(error);
}

function getHeader(headers, name) {
  if (!headers) return null;
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    if (value !== null && value !== undefined) return value;
    return headers.get(wanted);
  }
  if (headers instanceof Map) {
    for (const [key, value] of headers.entries()) {
      if (String(key).toLowerCase() === wanted) return value;
    }
    return null;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) {
        return Array.isArray(value) ? value[0] : value;
      }
    }
  }
  return null;
}

async function readResponseText(response) {
  if (!response) return '';
  if (typeof response.text === 'function') return response.text();
  if (typeof response.json === 'function') {
    try {
      return JSON.stringify(await response.json());
    } catch {
      return '';
    }
  }
  if (typeof response.body === 'string') return response.body;
  return '';
}

function flattenRpcMessages(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) flattenRpcMessages(item, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if ('jsonrpc' in value || Object.prototype.hasOwnProperty.call(value, 'result')
    || Object.prototype.hasOwnProperty.call(value, 'error')) {
    out.push(value);
    return out;
  }
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') flattenRpcMessages(nested, out);
  }
  return out;
}

export function pickRpcMessage(payload, id) {
  const messages = flattenRpcMessages(payload);
  if (messages.length === 0) return null;
  const hasResultOrError = (message) => message
    && (Object.prototype.hasOwnProperty.call(message, 'result')
      || Object.prototype.hasOwnProperty.call(message, 'error'));
  const exact = messages.find((message) => message
    && message.id === id
    && hasResultOrError(message));
  if (exact) return exact;
  const anyResult = messages.find(hasResultOrError);
  return anyResult || null;
}

function parseSseMessages(text) {
  const messages = [];
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join('\n').trim();
    dataLines = [];
    if (!data) return;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // Ignore non-JSON SSE keepalives/comments.
    }
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  flush();
  return messages;
}

function createMcpClient({ url, fetchFn, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let nextId = 1;
  let sessionId = null;

  function headersForRequest() {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    return headers;
  }

  async function post(message, { notification = false } = {}) {
    const init = {
      method: 'POST',
      headers: headersForRequest(),
      body: JSON.stringify(message),
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      try {
        init.signal = AbortSignal.timeout(timeoutMs);
      } catch {
        // Custom fetch implementations may not need a signal.
      }
    }

    let response;
    try {
      response = await fetchFn(url, init);
    } catch (error) {
      throw new Error(`MCP request failed: ${errorMessage(error)}`);
    }

    const status = Number(response?.status ?? (response?.ok ? 200 : 500));
    const bodyText = await readResponseText(response);

    if (notification) {
      if (status < 200 || status >= 300) {
        throw new Error(`MCP notification failed with HTTP ${status}: ${bodyText.slice(0, 300)}`);
      }
      return { response, status };
    }

    if (status < 200 || status >= 300) {
      throw new Error(`MCP HTTP ${status}: ${bodyText.slice(0, 300)}`);
    }

    const contentType = String(getHeader(response?.headers, 'content-type') || '').toLowerCase();
    let payload = null;
    if (contentType.includes('text/event-stream')) {
      payload = pickRpcMessage(parseSseMessages(bodyText), message.id);
    } else if (bodyText.trim()) {
      let parsed;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        throw new Error(`Invalid JSON-RPC response: ${bodyText.slice(0, 200)}`);
      }
      payload = pickRpcMessage(parsed, message.id);
    }

    if (payload && payload.error) {
      const error = new Error(
        `JSON-RPC error${payload.error.code !== undefined ? ` ${payload.error.code}` : ''}: `
        + (payload.error.message || 'unknown error'),
      );
      error.code = payload.error.code;
      throw error;
    }
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'result')) {
      throw new Error('MCP response did not contain a JSON-RPC result');
    }
    return { result: payload.result, response, status };
  }

  return {
    async request(method, params) {
      const id = nextId++;
      const response = await post({ jsonrpc: '2.0', id, method, params });
      return { ...response, id };
    },
    async notify(method, params) {
      return post({ jsonrpc: '2.0', method, params }, { notification: true });
    },
    setSessionId(value) {
      sessionId = value || null;
    },
    getSessionId() {
      return sessionId;
    },
    async deleteSession() {
      if (!sessionId) return false;
      const init = {
        method: 'DELETE',
        headers: headersForRequest(),
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        try {
          init.signal = AbortSignal.timeout(timeoutMs);
        } catch {
          // Custom fetch implementations may not need a signal.
        }
      }
      try {
        const response = await fetchFn(url, init);
        try {
          await readResponseText(response);
        } catch {
          // Best effort: the server may send an empty 204 response.
        }
        const status = Number(response?.status ?? 0);
        return status >= 200 && status < 300;
      } catch {
        return false;
      }
    },
  };
}

function extractText(result) {
  if (!result || typeof result !== 'object') return '';
  const content = Array.isArray(result.content) ? result.content : [];
  const parts = [];
  for (const item of content) {
    if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof result.text === 'string') return result.text;
  return '';
}

function dataUrlBytes(value) {
  if (typeof value !== 'string' || !value.startsWith('data:')) return 0;
  const comma = value.indexOf(',');
  if (comma === -1) return 0;
  const meta = value.slice(0, comma);
  const payload = value.slice(comma + 1);
  if (/;base64/i.test(meta)) return Buffer.from(payload, 'base64').length;
  try {
    return Buffer.byteLength(decodeURIComponent(payload), 'utf8');
  } catch {
    return Buffer.byteLength(payload, 'utf8');
  }
}

function base64Bytes(value) {
  if (typeof value !== 'string' || !value) return 0;
  if (value.startsWith('data:')) return dataUrlBytes(value);
  const compact = value.replace(/\s+/g, '');
  if (!compact) return 0;
  return Buffer.from(compact, 'base64').length;
}

function screenshotCandidatesFromObject(object) {
  const candidates = [];
  if (!object || typeof object !== 'object') return candidates;
  const add = (bytes) => {
    if (Number.isFinite(bytes) && bytes > 0) candidates.push(bytes);
  };
  for (const key of ['dataUrl', 'dataURL', 'data_url', 'image', 'base64', 'data']) {
    const value = object[key];
    if (typeof value === 'string' && value.length > 0) {
      if (value.startsWith('data:')) add(dataUrlBytes(value));
      else if (key !== 'data' || value.length > 32) add(base64Bytes(value));
    }
  }
  for (const key of ['bytes', 'size', 'byteLength']) {
    const value = object[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) add(value);
  }
  for (const key of ['filePath', 'path']) {
    const value = object[key];
    if (typeof value === 'string' && value.length > 0) {
      try {
        const stat = fs.statSync(value);
        if (stat.isFile()) add(stat.size);
      } catch {
        // Remote paths and missing temp files are ignored.
      }
    }
  }
  return candidates;
}

export function measureScreenshotBytes(result) {
  if (!result || typeof result !== 'object') return 0;

  const content = Array.isArray(result.content) ? result.content : [];

  // Prefer inline MCP image content blocks. When one is present, text/JSON
  // metadata alongside it is descriptive (and may duplicate the same image),
  // so never add it on top of the image payload size.
  let inlineImageBytes = 0;
  let hasImageBlock = false;
  for (const item of content) {
    if (!item || typeof item !== 'object' || item.type !== 'image') continue;
    hasImageBlock = true;
    const data = item.data ?? item.source?.data ?? item.url;
    if (typeof data === 'string' && data.length > 0) {
      inlineImageBytes += data.startsWith('data:') ? dataUrlBytes(data) : base64Bytes(data);
    } else if (typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes > 0) {
      inlineImageBytes += item.bytes;
    }
  }
  if (hasImageBlock) return inlineImageBytes;

  let fallbackBytes = 0;
  const addFallback = (bytes) => {
    if (Number.isFinite(bytes) && bytes > 0) fallbackBytes += bytes;
  };
  for (const item of content) {
    if (!item || typeof item !== 'object' || item.type !== 'text'
      || typeof item.text !== 'string') continue;
    const text = item.text.trim();
    const dataMatch = text.match(/data:image\/[^;,\s]+;base64,[A-Za-z0-9+/=\s]+/);
    if (dataMatch) {
      addFallback(dataUrlBytes(dataMatch[0].replace(/\s+/g, '')));
    } else if (text.startsWith('{')) {
      try {
        const candidates = screenshotCandidatesFromObject(JSON.parse(text));
        if (candidates.length > 0) addFallback(Math.max(...candidates));
      } catch {
        // Not JSON; ignore.
      }
    }
  }
  if (fallbackBytes > 0) return fallbackBytes;

  for (const container of [result.structuredContent, result.result, result]) {
    if (container && typeof container === 'object') {
      const candidates = screenshotCandidatesFromObject(container);
      if (candidates.length > 0) return Math.max(...candidates);
    }
  }
  return 0;
}

export function extractSnapshotRefs(snapshotText) {
  const refs = [];
  const seen = new Set();
  const refPattern = /\[ref=([^\]\s]+)\]|\[(ref_[A-Za-z0-9_-]+)\]/g;
  for (const line of String(snapshotText || '').split(/\r?\n/)) {
    refPattern.lastIndex = 0;
    let match;
    const trimmed = line.trim();
    const normalized = trimmed.replace(/^-\s*/, '');
    const roleSource = normalized.replace(/^(?:\[[^\]]+\]\s*)+/, '');
    const lower = roleSource.toLowerCase() || normalized.toLowerCase();
    const role = lower.split(/\s+/)[0] || '';
    while ((match = refPattern.exec(line)) !== null) {
      const ref = match[1] || match[2];
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      refs.push({ ref, line: normalized || trimmed, role, lower });
    }
  }

  // Only true text-entry controls are safe for browser_fill_form with string
  // values. Selects/comboboxes and checkboxes/radios need option-specific
  // handling, so never classify them as fillable text inputs.
  const textInputRoles = new Set(['textbox', 'searchbox', 'spinbutton', 'input']);
  const clickPattern = /\b(button|link|checkbox|radio|menuitem|tab|submit|click|toggle|option)\b/;
  const textInputs = refs
    .filter((entry) => textInputRoles.has(entry.role))
    .map((entry) => entry.ref);
  const clickable = refs.filter((entry) => clickPattern.test(entry.lower));

  const clickRef = (clickable[0] || refs[0])?.ref ?? null;
  const typeRef = textInputs[0] ?? refs[0]?.ref ?? null;
  const fillRefs = textInputs.slice();

  return {
    refs: refs.map((entry) => entry.ref),
    textInputs,
    clickRef,
    typeRef,
    fillRefs,
  };
}

function normalizeTaskRefs(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const fill = Array.isArray(value.fill)
    ? value.fill
    : (Array.isArray(value.fillRefs) ? value.fillRefs : (Array.isArray(value.fields) ? value.fields : []));
  return {
    clickRef: value.click || value.clickRef || null,
    typeRef: value.type || value.typeRef || null,
    fillRefs: fill.filter((item) => typeof item === 'string' && item.length > 0),
  };
}

function mergeRefs(override, parsed) {
  return {
    clickRef: override.clickRef || parsed.clickRef,
    typeRef: override.typeRef || parsed.typeRef,
    fillRefs: override.fillRefs.length > 0 ? override.fillRefs : parsed.fillRefs,
  };
}

function normalizeTasks(tasks, targetUrl) {
  const fallbackUrl = targetUrl || DEFAULT_TARGET_URL;
  let raw;
  if (Array.isArray(tasks) && tasks.length > 0) raw = tasks;
  else if (tasks && typeof tasks === 'object' && !Array.isArray(tasks)) raw = [tasks];
  else if (targetUrl) raw = [{ name: 'target', url: targetUrl }];
  else raw = [{ name: 'default', url: fallbackUrl }];

  return raw.map((task, index) => {
    if (typeof task === 'string') {
      if (/^https?:\/\//i.test(task)) {
        return { name: `task-${index + 1}`, url: task };
      }
      return { name: task, url: fallbackUrl };
    }
    const value = task && typeof task === 'object' ? task : {};
    return {
      ...value,
      name: value.name || `task-${index + 1}`,
      url: value.url || value.targetUrl || value.target || fallbackUrl,
    };
  });
}

export function percentile(values, p) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
    .slice()
    .sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  const rank = Math.min(1, Math.max(0, p));
  if (nums.length === 1) return nums[0];
  // Median/percentile using linear interpolation between closest ranks.
  const position = (nums.length - 1) * rank;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return nums[lower];
  const weight = position - lower;
  return nums[lower] + (nums[upper] - nums[lower]) * weight;
}

function summarizeLatency(samples) {
  const values = samples.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (values.length === 0) {
    return { samples: 0, p50Ms: 0, meanMs: 0, minMs: 0, maxMs: 0 };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const sum = values.reduce((acc, value) => acc + value, 0);
  return {
    samples: values.length,
    p50Ms: percentile(sorted, 0.5),
    meanMs: sum / values.length,
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
  };
}

async function runTaskFlows(client, task, flows, now) {
  const taskRefs = normalizeTaskRefs(task.refs);
  let refs = { ...taskRefs };
  let snapshotText = '';
  const refreshRefsFromSnapshot = (entry, text) => {
    if (!entry.ok || typeof text !== 'string' || !text.trim()) return;
    const parsed = extractSnapshotRefs(text);
    if (parsed.refs.length === 0) return;
    refs = {
      clickRef: parsed.clickRef,
      typeRef: parsed.typeRef,
      fillRefs: parsed.fillRefs,
    };
  };

  const callTool = async (name, args, onResult) => {
    const entry = {
      name,
      task: task.name,
      kind: 'tool',
      ok: false,
      latencyMs: null,
    };
    const started = now();
    try {
      const response = await client.request('tools/call', { name, arguments: args });
      entry.latencyMs = now() - started;
      const result = response.result;
      const text = extractText(result);
      if (result && result.isError === true) {
        entry.ok = false;
        entry.error = text || `${name} returned isError`;
      } else {
        entry.ok = true;
      }
      if (onResult) onResult(entry, result, text);
    } catch (error) {
      entry.latencyMs = now() - started;
      entry.ok = false;
      entry.error = errorMessage(error);
    }
    flows.push(entry);
    return entry;
  };

  await callTool('browser_navigate', { url: task.url });

  const snapshotEntry = await callTool(
    'browser_snapshot',
    { max_chars: task.maxChars ?? task.max_chars ?? SNAPSHOT_DEFAULT_MAX_CHARS },
    (entry, _result, text) => {
      entry.snapshotChars = text.length;
      entry.snapshotTokens = estimateTokens(text.length);
      if (entry.ok) snapshotText = text;
    },
  );

  if (snapshotEntry.ok) {
    const parsed = extractSnapshotRefs(snapshotText);
    refs = mergeRefs(taskRefs, parsed);
  }

  await callTool('browser_get_text', {
    format: 'markdown',
    max_chars: task.getTextMaxChars ?? GET_TEXT_DEFAULT_MAX_CHARS,
  });

  const typeRef = refs.typeRef || refs.clickRef || 'e1';
  await callTool('browser_type', {
    ref: typeRef,
    text: task.typeText || 'claudezilla ab eval',
    clear: true,
  }, (entry, _result, text) => {
    refreshRefsFromSnapshot(entry, text);
  });

  const fillRefs = refs.fillRefs.length > 0 ? refs.fillRefs : [];
  const fields = fillRefs.slice(0, 2).map((ref, index) => ({
    ref,
    value: index === 0 ? (task.fillValue || 'claudezilla') : 'ab-eval@example.com',
  }));
  await callTool('browser_fill_form', { fields }, (entry, _result, text) => {
    refreshRefsFromSnapshot(entry, text);
  });

  const clickArgs = refs.clickRef
    ? { ref: refs.clickRef }
    : { selector: task.clickSelector || 'body' };
  await callTool('browser_click', clickArgs);

  await callTool('browser_screenshot', {}, (entry, result) => {
    entry.screenshotBytes = measureScreenshotBytes(result);
  });
}

async function runBackend({ label, url, tasks, fetchFn, timeoutMs, now, requireHandoff }) {
  if (!url) {
    return {
      name: label,
      url: null,
      skipped: true,
      successRate: null,
      taskSuccessRate: null,
      flowSuccessRate: null,
      passed: 0,
      total: 0,
      latency: { samples: 0, p50Ms: null, meanMs: null, minMs: null, maxMs: null },
      p50Ms: null,
      meanMs: null,
      snapshot: { chars: null, tokens: null, estimatedTokens: null, count: 0, samples: [] },
      snapshotChars: null,
      snapshotTokens: null,
      estimatedSnapshotTokens: null,
      screenshot: { bytes: null, count: 0, samples: [] },
      screenshotBytes: null,
      handoff: { checked: false, available: null, toolName: 'browser_handoff' },
      handoffAvailable: null,
      tools: [],
      flows: [],
      errors: [],
    };
  }

  const client = createMcpClient({ url, fetchFn, timeoutMs });
  const flows = [];
  let initOk = false;
  let toolNames = [];

  try {
  // 1. initialize
  {
    const entry = { name: 'initialize', task: null, kind: 'session', ok: false, latencyMs: null };
    const started = now();
    try {
      const response = await client.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'claudezilla-ab-eval', version: '0.1.0' },
      });
      entry.latencyMs = now() - started;
      const sessionId = getHeader(response.response?.headers, 'mcp-session-id');
      if (sessionId) client.setSessionId(sessionId);
      entry.ok = true;
      initOk = true;
    } catch (error) {
      entry.latencyMs = now() - started;
      entry.error = errorMessage(error);
    }
    flows.push(entry);
  }

  // Establish MCP session notification (not scored separately).
  let notificationWarning = null;
  if (initOk) {
    try {
      await client.notify('notifications/initialized', {});
    } catch (error) {
      notificationWarning = errorMessage(error);
    }
  }

  // 2. tools/list
  if (initOk) {
    const entry = { name: 'tools/list', task: null, kind: 'session', ok: false, latencyMs: null };
    const started = now();
    try {
      const response = await client.request('tools/list', {});
      entry.latencyMs = now() - started;
      const tools = Array.isArray(response.result?.tools) ? response.result.tools : [];
      toolNames = tools
        .map((tool) => (tool && typeof tool.name === 'string' ? tool.name : null))
        .filter(Boolean);
      entry.ok = true;
    } catch (error) {
      entry.latencyMs = now() - started;
      entry.error = errorMessage(error);
    }
    flows.push(entry);
  } else {
    flows.push({
      name: 'tools/list',
      task: null,
      kind: 'session',
      ok: false,
      latencyMs: null,
      skipped: true,
      error: 'skipped: initialize failed',
    });
  }

  const handoffChecked = flows.some((flow) => flow.name === 'tools/list' && flow.ok);
  const handoffAvailable = toolNames.includes('browser_handoff');
  flows.push({
    name: 'browser_handoff',
    task: null,
    kind: 'availability',
    counted: false,
    ok: handoffAvailable,
    latencyMs: null,
    note: handoffChecked
      ? (handoffAvailable ? 'available' : 'not advertised')
      : 'not checked (tools/list failed)',
  });

  // 3. Fixed tool flow suite per task.
  if (initOk) {
    for (const task of tasks) {
      await runTaskFlows(client, task, flows, now);
    }
  } else {
    for (const task of tasks) {
      for (const toolName of FLOW_TOOLS) {
        flows.push({
          name: toolName,
          task: task.name,
          kind: 'tool',
          ok: false,
          latencyMs: null,
          skipped: true,
          error: 'skipped: initialize failed',
        });
      }
    }
  }

  const counted = flows.filter((flow) => flow.counted !== false);
  const passed = counted.filter((flow) => flow.ok).length;
  const total = counted.length;
  const successRate = total > 0 ? passed / total : 0;

  const toolFlows = counted.filter((flow) => FLOW_TOOL_SET.has(flow.name));
  const toolPassed = toolFlows.filter((flow) => flow.ok).length;
  const flowSuccessRate = toolFlows.length > 0 ? toolPassed / toolFlows.length : 0;

  const taskSummaries = tasks.map((task) => {
    const entries = flows.filter((flow) => flow.task === task.name && FLOW_TOOL_SET.has(flow.name));
    const taskPassed = entries.filter((flow) => flow.ok).length;
    return {
      name: task.name,
      url: task.url,
      passed: taskPassed,
      total: entries.length,
      successRate: entries.length > 0 ? taskPassed / entries.length : 0,
      ok: entries.length === FLOW_TOOLS.length && taskPassed === entries.length,
    };
  });
  const tasksPassed = taskSummaries.filter((task) => task.ok).length;
  const taskSuccessRate = taskSummaries.length > 0 ? tasksPassed / taskSummaries.length : 0;

  const latencySamples = flows
    .map((flow) => flow.latencyMs)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const latency = summarizeLatency(latencySamples);

  const snapshotEntries = flows.filter((flow) => flow.name === 'browser_snapshot'
    && flow.kind === 'tool' && flow.ok && typeof flow.snapshotChars === 'number');
  const snapshotChars = snapshotEntries.reduce((sum, flow) => sum + flow.snapshotChars, 0);
  const snapshotTokens = estimateTokens(snapshotChars);

  const screenshotEntries = flows.filter((flow) => flow.name === 'browser_screenshot'
    && flow.kind === 'tool' && flow.ok && typeof flow.screenshotBytes === 'number');
  const screenshotBytes = screenshotEntries.reduce((sum, flow) => sum + flow.screenshotBytes, 0);

  const errors = counted
    .filter((flow) => !flow.ok)
    .map((flow) => ({
      task: flow.task,
      name: flow.name,
      error: flow.error || 'failed',
    }));

  return {
    name: label,
    url,
    skipped: false,
    requiredHandoff: Boolean(requireHandoff),
    successRate,
    taskSuccessRate,
    flowSuccessRate,
    passed,
    total,
    latency: {
      ...latency,
      p50: latency.p50Ms,
      mean: latency.meanMs,
    },
    p50Ms: latency.p50Ms,
    meanMs: latency.meanMs,
    p50LatencyMs: latency.p50Ms,
    meanLatencyMs: latency.meanMs,
    snapshot: {
      chars: snapshotChars,
      tokens: snapshotTokens,
      estimatedTokens: snapshotTokens,
      count: snapshotEntries.length,
      samples: snapshotEntries.map((flow) => ({
        task: flow.task,
        chars: flow.snapshotChars,
        tokens: flow.snapshotTokens,
      })),
    },
    snapshotChars,
    snapshotTokens,
    estimatedSnapshotTokens: snapshotTokens,
    screenshot: {
      bytes: screenshotBytes,
      count: screenshotEntries.length,
      samples: screenshotEntries.map((flow) => ({
        task: flow.task,
        bytes: flow.screenshotBytes,
      })),
    },
    screenshotBytes,
    handoff: {
      checked: handoffChecked,
      available: handoffAvailable,
      toolName: 'browser_handoff',
    },
    handoffAvailable,
    tools: toolNames,
    tasks: taskSummaries,
    flows,
    ...(notificationWarning ? { notificationWarning } : {}),
    errors,
  };
  } finally {
    try {
      await client.deleteSession();
    } catch {
      // Best-effort session cleanup; never mask the evaluation result.
    }
  }
}

function formatNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return 'n/a';
  return Number(value).toFixed(digits);
}

function formatPercent(rate) {
  if (!Number.isFinite(rate)) return 'n/a';
  return `${(rate * 100).toFixed(1)}%`;
}

function markdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function formatMarkdownReport(report) {
  const selenium = report?.backends?.selenium || {};
  const extension = report?.backends?.extension || {};
  const tasks = Array.isArray(report?.tasks) ? report.tasks : [];
  const lines = [];

  lines.push('# Browser MCP A/B evaluation');
  lines.push('');
  if (report?.generatedAt) lines.push(`Generated: ${report.generatedAt}`);
  if (tasks.length > 0) {
    lines.push(`Tasks: ${tasks.map((task) => `${task.name} (${task.url})`).join(', ')}`);
  }
  lines.push('');
  lines.push('| Metric | Selenium | Extension |');
  lines.push('| --- | ---: | ---: |');

  const row = (label, selValue, extValue) => {
    lines.push(`| ${markdownCell(label)} | ${markdownCell(selValue)} | ${markdownCell(extValue)} |`);
  };

  const seleniumSkipped = Boolean(selenium.skipped);
  const extensionSkipped = Boolean(extension.skipped);
  const metric = (backend, skipped, formatter) => (skipped ? 'n/a' : formatter(backend));

  row('Endpoint', selenium.url || 'skipped', extension.url || 'skipped');
  row(
    'Success rate',
    metric(selenium, seleniumSkipped, (b) => `${formatPercent(b.successRate)} (${b.passed ?? 0}/${b.total ?? 0})`),
    metric(extension, extensionSkipped, (b) => `${formatPercent(b.successRate)} (${b.passed ?? 0}/${b.total ?? 0})`),
  );
  row(
    'Flow success rate',
    metric(selenium, seleniumSkipped, (b) => formatPercent(b.flowSuccessRate)),
    metric(extension, extensionSkipped, (b) => formatPercent(b.flowSuccessRate)),
  );
  row(
    'Task success rate',
    metric(selenium, seleniumSkipped, (b) => formatPercent(b.taskSuccessRate)),
    metric(extension, extensionSkipped, (b) => formatPercent(b.taskSuccessRate)),
  );
  row(
    'Latency p50 (ms)',
    metric(selenium, seleniumSkipped, (b) => formatNumber(b.latency?.p50Ms ?? b.p50Ms)),
    metric(extension, extensionSkipped, (b) => formatNumber(b.latency?.p50Ms ?? b.p50Ms)),
  );
  row(
    'Latency mean (ms)',
    metric(selenium, seleniumSkipped, (b) => formatNumber(b.latency?.meanMs ?? b.meanMs)),
    metric(extension, extensionSkipped, (b) => formatNumber(b.latency?.meanMs ?? b.meanMs)),
  );
  row(
    'Snapshot chars',
    metric(selenium, seleniumSkipped, (b) => String(b.snapshotChars ?? 'n/a')),
    metric(extension, extensionSkipped, (b) => String(b.snapshotChars ?? 'n/a')),
  );
  row(
    'Estimated snapshot tokens (ceil(chars/4))',
    metric(selenium, seleniumSkipped, (b) => String(b.snapshotTokens ?? 'n/a')),
    metric(extension, extensionSkipped, (b) => String(b.snapshotTokens ?? 'n/a')),
  );
  row(
    'Screenshot bytes',
    metric(selenium, seleniumSkipped, (b) => String(b.screenshotBytes ?? 'n/a')),
    metric(extension, extensionSkipped, (b) => String(b.screenshotBytes ?? 'n/a')),
  );
  row(
    'Handoff available',
    metric(selenium, seleniumSkipped, (b) => (b.handoffAvailable ? 'yes' : 'no')),
    metric(extension, extensionSkipped, (b) => (b.handoffAvailable ? 'yes' : 'no')),
  );

  const flowNames = [];
  const seen = new Set();
  for (const backend of [selenium, extension]) {
    for (const flow of backend.flows || []) {
      if (flow.kind !== 'tool') continue;
      const key = `${flow.task || ''}:${flow.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      flowNames.push({ task: flow.task, name: flow.name });
    }
  }

  if (flowNames.length > 0) {
    lines.push('');
    lines.push('## Per-flow results');
    lines.push('');
    lines.push('| Task | Flow | Selenium | Extension |');
    lines.push('| --- | --- | --- | --- |');
    const statusFor = (backend, task, name) => {
      if (backend?.skipped) return 'n/a';
      const entry = (backend.flows || []).find((flow) => flow.kind === 'tool'
        && flow.task === task && flow.name === name);
      if (!entry) return 'n/a';
      if (!entry.ok) return `fail${entry.error ? `: ${entry.error}` : ''}`;
      const details = [];
      if (typeof entry.latencyMs === 'number') details.push(`${formatNumber(entry.latencyMs, 1)}ms`);
      if (typeof entry.snapshotChars === 'number') details.push(`${entry.snapshotChars} chars`);
      if (typeof entry.screenshotBytes === 'number') details.push(`${entry.screenshotBytes} bytes`);
      return details.length > 0 ? `pass (${details.join(', ')})` : 'pass';
    };
    for (const { task, name } of flowNames) {
      lines.push(`| ${markdownCell(task || '-')} | ${markdownCell(name)} | `
        + `${markdownCell(statusFor(selenium, task, name))} | `
        + `${markdownCell(statusFor(extension, task, name))} |`);
    }
  }

  return lines.join('\n');
}

export async function runEvalSuite({
  seleniumUrl,
  extensionUrl,
  tasks,
  fetchFn = globalThis.fetch,
  targetUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = defaultNow,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('runEvalSuite requires a fetch function');
  }
  const normalizedTasks = normalizeTasks(tasks, targetUrl);

  const selenium = await runBackend({
    label: 'selenium',
    url: seleniumUrl,
    tasks: normalizedTasks,
    fetchFn,
    timeoutMs,
    now,
    requireHandoff: false,
  });
  const extension = await runBackend({
    label: 'extension',
    url: extensionUrl,
    tasks: normalizedTasks,
    fetchFn,
    timeoutMs,
    now,
    requireHandoff: true,
  });

  const comparable = !selenium.skipped && !extension.skipped;
  const delta = (compute) => (comparable ? compute() : null);

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    protocolVersion: MCP_PROTOCOL_VERSION,
    tasks: normalizedTasks.map((task) => ({ name: task.name, url: task.url })),
    backends: { selenium, extension },
    comparison: {
      successRateDelta: delta(() => extension.successRate - selenium.successRate),
      p50LatencyDeltaMs: delta(() => extension.p50Ms - selenium.p50Ms),
      meanLatencyDeltaMs: delta(() => extension.meanMs - selenium.meanMs),
      snapshotCharsDelta: delta(() => extension.snapshotChars - selenium.snapshotChars),
      snapshotTokensDelta: delta(() => extension.snapshotTokens - selenium.snapshotTokens),
      screenshotBytesDelta: delta(() => extension.screenshotBytes - selenium.screenshotBytes),
      handoffAvailable: {
        selenium: selenium.skipped ? null : selenium.handoffAvailable,
        extension: extension.skipped ? null : extension.handoffAvailable,
      },
    },
  };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    seleniumUrl: null,
    extensionUrl: null,
    targetUrl: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    jsonOnly: false,
    markdownOnly: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[index];
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--selenium-url' || arg === '--selenium') options.seleniumUrl = next();
    else if (arg === '--extension-url' || arg === '--extension') options.extensionUrl = next();
    else if (arg === '--target-url' || arg === '--target') options.targetUrl = next();
    else if (arg === '--timeout-ms') {
      const value = Number(next());
      if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout-ms must be a positive number');
      options.timeoutMs = value;
    } else if (arg === '--json') options.jsonOnly = true;
    else if (arg === '--markdown') options.markdownOnly = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.jsonOnly && options.markdownOnly) {
    throw new Error('--json and --markdown cannot be used together');
  }
  return options;
}

const USAGE = `Usage: node bench/ab-eval.mjs \\
  --selenium-url <mcp-url> \\
  --extension-url <mcp-url> \\
  --target-url <http-url> \\
  [--timeout-ms <ms>] [--json | --markdown]

Prints a JSON report followed by a Markdown comparison table. Use --json or
--markdown to select one output format.`;

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    io.stderr.write(`${errorMessage(error)}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.targetUrl) {
    io.stderr.write(`--target-url is required\n\n${USAGE}\n`);
    return 2;
  }
  if (!options.seleniumUrl && !options.extensionUrl) {
    io.stderr.write(`At least one of --selenium-url or --extension-url is required\n\n${USAGE}\n`);
    return 2;
  }

  try {
    const report = await runEvalSuite({
      seleniumUrl: options.seleniumUrl || undefined,
      extensionUrl: options.extensionUrl || undefined,
      tasks: [{ name: 'target', url: options.targetUrl }],
      timeoutMs: options.timeoutMs,
      fetchFn: globalThis.fetch,
    });
    if (options.markdownOnly) {
      io.stdout.write(`${formatMarkdownReport(report)}\n`);
    } else if (options.jsonOnly) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n\n${formatMarkdownReport(report)}\n`);
    }
    return 0;
  } catch (error) {
    io.stderr.write(`ab-eval failed: ${errorMessage(error)}\n`);
    return 1;
  }
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}

export default {
  runEvalSuite,
  formatMarkdownReport,
  parseCliArgs,
  pickRpcMessage,
  main,
  estimateTokens,
  extractSnapshotRefs,
  measureScreenshotBytes,
  percentile,
};
