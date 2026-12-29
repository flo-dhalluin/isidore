/**
 * Claudezilla Isidore Content Script
 *
 * Runs in web pages (top frame only) and exposes DOM inspection/action
 * helpers to the background script:
 *
 *   - Accessibility snapshot with element refs stored in window.__mcpRefs
 *   - Click / type / fillForm / selectOption / hover / pressKey / scroll
 *   - Content extraction, waiting, page state, find, element info, evaluate
 *   - Trusted-input detection for the noVNC human-handoff flow
 *
 * Page content is always treated as DATA, never executed as instructions.
 * `evaluate` is only run when explicitly requested by the background script.
 */

/* ========================================================================== */
/* Small helpers                                                              */
/* ========================================================================== */

function rootWindow() {
  return typeof window !== 'undefined' ? window : globalThis;
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cutText(value, maxLength) {
  const s = cleanText(value);
  if (maxLength == null || s.length <= maxLength) return s;
  return s.slice(0, Math.max(0, maxLength - 1)) + '…';
}

function quoteJson(value) {
  return JSON.stringify(cutText(value));
}

function computedStyleOf(el) {
  try {
    const win = rootWindow();
    if (win && typeof win.getComputedStyle === 'function') {
      return win.getComputedStyle(el);
    }
    if (typeof getComputedStyle === 'function') return getComputedStyle(el);
  } catch (_) {
    // Fall through to null for minimal test DOMs.
  }
  return null;
}

function dispatchDomEvent(target, event) {
  if (!target || typeof target.dispatchEvent !== 'function') return true;
  return target.dispatchEvent(event);
}

function makeEvent(type, init = {}) {
  if (typeof Event === 'function') return new Event(type, init);
  return { type, ...init };
}

function makeInputEvent(type, init = {}) {
  if (typeof InputEvent === 'function') return new InputEvent(type, init);
  return makeEvent(type, init);
}

function makeKeyboardEvent(type, init = {}) {
  if (typeof KeyboardEvent === 'function') return new KeyboardEvent(type, init);
  return { type, ...init };
}

function makeMouseEvent(type, init = {}) {
  if (typeof MouseEvent === 'function') return new MouseEvent(type, init);
  return { type, ...init };
}

function makePointerEvent(type, init = {}) {
  if (typeof PointerEvent === 'function') return new PointerEvent(type, init);
  return makeMouseEvent(type, init);
}

function bodyText() {
  const body = document.body || document.documentElement;
  if (!body) return '';
  if (typeof body.innerText === 'string') return body.innerText;
  return body.textContent || '';
}

/* ========================================================================== */
/* Element refs (e1, e2, ... / ref_N compatibility)                           */
/* ========================================================================== */

var __mcpRefCounter = 0;

function ensureRefsMap() {
  const win = rootWindow();
  if (!(win.__mcpRefs instanceof Map)) {
    win.__mcpRefs = new Map();
  }
  return win.__mcpRefs;
}

function resetRefsMap() {
  const win = rootWindow();
  const old = win.__mcpRefs;
  if (old instanceof Map) {
    for (const el of old.values()) {
      try {
        if (el && typeof el.removeAttribute === 'function') el.removeAttribute('data-mcp-ref');
      } catch (_) { /* ignore */ }
    }
  }
  win.__mcpRefs = new Map();
  __mcpRefCounter = 0;
  return win.__mcpRefs;
}

function existingRef(el, refs = ensureRefsMap()) {
  if (!el) return null;
  try {
    if (typeof el.getAttribute === 'function') {
      const attr = el.getAttribute('data-mcp-ref');
      if (attr && refs.has(attr) && refs.get(attr) === el) return attr;
    }
  } catch (_) { /* ignore */ }
  // Fall back to scanning the map for elements not created by a snapshot.
  for (const [ref, value] of refs) {
    if (value === el) return ref;
  }
  return null;
}

function ensureRef(el) {
  const refs = ensureRefsMap();
  const prev = existingRef(el, refs);
  if (prev) return prev;
  const ref = `e${++__mcpRefCounter}`;
  refs.set(ref, el);
  try {
    if (el && typeof el.setAttribute === 'function') el.setAttribute('data-mcp-ref', ref);
  } catch (_) { /* ignore */ }
  return ref;
}

function normalizeRefName(ref) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (/^e\d+$/i.test(trimmed)) return `e${trimmed.slice(1)}`;
  // ref_N form used by some callers / older snapshots.
  let match = /^ref[_-]?(\d+)$/i.exec(trimmed);
  if (match) return `e${match[1]}`;
  // Epoch-suffixed refs (ref_ab12_5) map onto the latest per-document refs.
  match = /^ref_[0-9a-z]+_(\d+)$/i.exec(trimmed);
  if (match) return `e${match[1]}`;
  return trimmed;
}

function isRefLike(value) {
  return typeof value === 'string' &&
    (/^e\d+$/i.test(value.trim()) || /^ref[_-]/i.test(value.trim()));
}

/**
 * Resolve a ref to its live element.
 * @param {string} ref
 * @returns {Element}
 */
function resolveRef(ref) {
  const refs = ensureRefsMap();
  const key = normalizeRefName(ref);
  const el = key ? refs.get(key) : null;
  if (!el || el.isConnected === false) {
    if (el) {
      refs.delete(key);
      try {
        if (typeof el.removeAttribute === 'function') el.removeAttribute('data-mcp-ref');
      } catch (_) { /* ignore */ }
    }
    throw new Error(`${ref} is stale or not found on the current page. Re-read the page to get fresh references.`);
  }
  return el;
}

function querySelectorDeep(selector, root) {
  const base = root || document;
  if (!base) return null;
  if (typeof base.querySelector === 'function') {
    try {
      const direct = base.querySelector(selector);
      if (direct) return direct;
    } catch (err) {
      throw new Error(`Invalid CSS selector: ${err.message}`);
    }
  }
  // Walk open shadow roots too; document.querySelector does not pierce them.
  const visit = (node) => {
    const children = node && node.childNodes ? Array.from(node.childNodes) : [];
    for (const child of children) {
      if (!child || child.nodeType !== 1) continue;
      if (child.shadowRoot) {
        const shadowHit = querySelectorDeep(selector, child.shadowRoot);
        if (shadowHit) return shadowHit;
      }
      if (typeof child.matches === 'function') {
        try {
          if (child.matches(selector)) return child;
        } catch (_) { /* ignore */ }
      }
      const nested = visit(child);
      if (nested) return nested;
    }
    return null;
  };
  return visit(base);
}

/**
 * Resolve an element from either a ref or a CSS selector.
 * @param {string|object} refOrParams
 * @param {string} [selector]
 * @returns {Element}
 */
function resolveElement(refOrParams, selector) {
  let ref = refOrParams;
  if (refOrParams && typeof refOrParams === 'object') {
    ref = refOrParams.ref;
    selector = refOrParams.selector;
  }
  if (ref !== undefined && ref !== null && ref !== '') {
    return resolveRef(String(ref));
  }
  if (selector) {
    if (typeof selector !== 'string' || !selector.trim()) {
      throw new Error('selector cannot be empty');
    }
    const el = querySelectorDeep(selector);
    if (!el) throw new Error(`Element not found: ${selector}`);
    return el;
  }
  throw new Error('Pass either ref (from a snapshot) or selector');
}

function targetDescriptor(refOrParams, selector) {
  let ref = refOrParams;
  if (refOrParams && typeof refOrParams === 'object') {
    ref = refOrParams.ref;
    selector = refOrParams.selector;
  }
  return ref ? { ref } : { selector: selector || null };
}

/* ========================================================================== */
/* Accessibility snapshot (compact outline matching snapshot.js)               */
/* ========================================================================== */

const SNAPSHOT_SKIP = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'SVG', 'PATH',
]);

const SNAPSHOT_CONTAINERS = {
  NAV: 'navigation',
  MAIN: 'main',
  HEADER: 'banner',
  FOOTER: 'contentinfo',
  ASIDE: 'complementary',
  FORM: 'form',
  DIALOG: 'dialog',
  TABLE: 'table',
  UL: 'list',
  OL: 'list',
  FIELDSET: 'group',
  SECTION: null,
  ARTICLE: 'article',
};

const SNAPSHOT_INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider',
  'spinbutton', 'treeitem',
]);

function snapshotVisible(el) {
  try {
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
  } catch (_) { /* ignore */ }

  let style = null;
  const readStyle = () => {
    if (style === null) style = computedStyleOf(el);
    return style;
  };

  if (typeof el.checkVisibility === 'function') {
    try {
      const check = el.checkVisibility({ visibilityProperty: true });
      if (check === true) return true;
      if (check === false) {
        // checkVisibility can return false for display:contents wrappers; fall
        // through only in that specific case.
        const s = readStyle();
        if (s && s.display === 'contents') return true;
        return false;
      }
      // undefined/non-boolean: fall back to computed style and rect.
    } catch (_) { /* fall back to computed style/rect */ }
  }

  const s = readStyle();
  if (s) {
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
    if (s.display === 'contents') return true;
  }

  if (typeof el.getClientRects === 'function') {
    try {
      const rects = el.getClientRects();
      if (rects && rects.length > 0) return true;
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect) return rect.width > 0 && rect.height > 0;
    } catch (_) { /* ignore */ }
  }

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect) return rect.width > 0 && rect.height > 0;
  return true;
}

function snapshotRoleOf(el) {
  const tag = (el.tagName || '').toUpperCase();
  const explicit = el.getAttribute ? el.getAttribute('role') : null;
  if (explicit) return explicit.split(' ')[0];
  if (tag === 'A') return el.hasAttribute && el.hasAttribute('href') ? 'link' : null;
  if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
  if (tag === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    if (t === 'hidden') return null;
    if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
    if (t === 'checkbox' || t === 'radio') return t;
    if (t === 'range') return 'slider';
    if (t === 'number') return 'spinbutton';
    if (t === 'search') return 'searchbox';
    if (t === 'file') return 'file';
    return 'textbox';
  }
  if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
  if (/^H[1-6]$/.test(tag)) return 'heading';
  if (tag === 'IMG') return 'img';
  return null;
}

function snapshotNameOf(el) {
  const labelledBy = el.getAttribute ? el.getAttribute('aria-labelledby') : null;
  if (labelledBy && typeof document.getElementById === 'function') {
    const t = labelledBy.split(/\s+/)
      .map((id) => document.getElementById(id)?.innerText ?? document.getElementById(id)?.textContent ?? '')
      .join(' ');
    if (cleanText(t)) return t;
  }
  const aria = el.getAttribute ? el.getAttribute('aria-label') : null;
  if (cleanText(aria)) return aria;
  if (el.labels && el.labels.length) {
    return Array.from(el.labels).map((l) => l.innerText ?? l.textContent ?? '').join(' ');
  }
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'IMG') return el.alt || el.title || '';
  if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(String(el.type || '').toLowerCase())) {
    return el.value || el.type || '';
  }
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) {
    return el.placeholder || el.title || el.name || '';
  }
  const inner = el.innerText ?? el.textContent ?? '';
  if (cleanText(inner)) return inner;
  if (el.title) return el.title;
  if (typeof el.querySelector === 'function') {
    const img = el.querySelector('img[alt]');
    if (img) return img.alt || '';
  }
  return '';
}

function snapshotIsInteractive(el, role) {
  if (role && SNAPSHOT_INTERACTIVE_ROLES.has(role)) return true;
  if (role === 'file') return true;
  let hasOnclick = false;
  let hasTabindex = false;
  try {
    hasOnclick = typeof el.hasAttribute === 'function' && el.hasAttribute('onclick');
    hasTabindex = typeof el.hasAttribute === 'function' && el.hasAttribute('tabindex');
  } catch (_) { /* ignore */ }
  return hasOnclick || (el.tabIndex >= 0 && hasTabindex);
}

function snapshotDescribe(el, role) {
  const attrs = [];
  if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) attrs.push('disabled');
  if (role === 'checkbox' || role === 'radio' || role === 'switch') {
    attrs.push(el.checked || (el.getAttribute && el.getAttribute('aria-checked') === 'true')
      ? 'checked' : 'unchecked');
  }
  const expanded = el.getAttribute ? el.getAttribute('aria-expanded') : null;
  if (expanded !== null && expanded !== undefined) attrs.push(`expanded=${expanded}`);
  if (el.getAttribute && el.getAttribute('aria-selected') === 'true') attrs.push('selected');
  if (el.required) attrs.push('required');

  const tag = (el.tagName || '').toUpperCase();
  const type = String(el.type || '').toLowerCase();
  if (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(type)) {
    if (type && type !== 'text') attrs.push(`type=${type}`);
    if (el.value) {
      attrs.push(`value=${quoteJson(type === 'password' ? '•••' : el.value)}`);
    }
  }
  if (tag === 'TEXTAREA' && el.value) {
    attrs.push(`value=${quoteJson(el.value)}`);
  }
  if (tag === 'SELECT') {
    const allOptions = Array.from(el.options || []);
    let selected;
    if (allOptions.length > 0) {
      selected = allOptions.filter((o) => o.selected)
        .map((o) => cleanText(o.text ?? o.label ?? o.textContent ?? o.value));
    } else if (el.selectedOptions) {
      selected = Array.from(el.selectedOptions).map((o) => cleanText(o.text ?? o.label ?? o.textContent ?? o.value));
    } else {
      selected = [];
    }
    attrs.push(`value=${quoteJson(selected.join(', '))}`);
    const options = Array.from(el.options || []).slice(0, 25)
      .map((o) => cleanText(o.text ?? o.label ?? o.textContent ?? o.value));
    attrs.push(`options=${JSON.stringify(options)}${(el.options?.length || options.length) > 25 ? '+' : ''}`);
  }
  if (tag === 'A' && el.href && !String(el.href).startsWith('javascript:')) {
    const href = el.getAttribute ? (el.getAttribute('href') || el.href) : el.href;
    attrs.push(`href=${cutText(href, 120)}`);
  }
  return attrs.length ? ' ' + attrs.join(' ') : '';
}

function snapshotKids(node) {
  if (node && node.shadowRoot) return node.shadowRoot.childNodes || [];
  if (node && String(node.tagName || '').toUpperCase() === 'SLOT') {
    let assigned = [];
    if (typeof node.assignedNodes === 'function') {
      try {
        assigned = node.assignedNodes({ flatten: true }) || [];
      } catch (_) { assigned = []; }
    }
    return assigned.length ? assigned : (node.childNodes || []);
  }
  return node && node.childNodes ? node.childNodes : [];
}

/**
 * Build a compact accessibility outline of the current document.
 *
 * Open shadow roots and <slot> assignments are traversed; iframes are listed
 * but not entered. Every interactive element gets a ref "eN" stored in
 * window.__mcpRefs (Map) and mirrored to data-mcp-ref.
 *
 * @param {number|object} [maxText=160] - Max text length per line (or params)
 * @returns {string} Compact text outline
 */
function getAccessibilitySnapshot(maxText = 160) {
  let params = {};
  if (maxText && typeof maxText === 'object') {
    params = maxText;
    maxText = params.maxText ?? params.max_text ?? params.maxLength ?? 160;
  }
  const textLimit = Math.max(1, Math.floor(Number(maxText) || 160));
  const refs = resetRefsMap();
  let counter = 0;

  const cut = (s, n = textLimit) => {
    const t = cleanText(s);
    return t.length > n ? t.slice(0, Math.max(0, n - 1)) + '…' : t;
  };
  const q = (s) => JSON.stringify(cut(s));

  const out = [];
  const emit = (depth, line) => out.push('  '.repeat(depth) + '- ' + line);

  function walk(node, depth) {
    for (const child of snapshotKids(node)) {
      if (!child) continue;
      if (child.nodeType === 3) {
        const t = cleanText(child.textContent ?? child.nodeValue ?? '');
        if (t) emit(depth, 'text: ' + q(t));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = String(child.tagName || '').toUpperCase();
      if (SNAPSHOT_SKIP.has(tag)) continue;
      if (tag === 'SLOT') {
        walk(child, depth);
        continue;
      }
      if (!snapshotVisible(child)) continue;

      if (tag === 'IFRAME' || tag === 'FRAME') {
        emit(depth, `iframe src=${cut(child.getAttribute ? child.getAttribute('src') || '' : '', 120)} (not traversed)`);
        continue;
      }

      const role = snapshotRoleOf(child);
      if (snapshotIsInteractive(child, role)) {
        const ref = `e${++counter}`;
        refs.set(ref, child);
        try {
          if (typeof child.setAttribute === 'function') child.setAttribute('data-mcp-ref', ref);
        } catch (_) { /* ignore */ }
        emit(depth, `${role || tag.toLowerCase()} ${q(snapshotNameOf(child))} [ref=${ref}]${snapshotDescribe(child, role)}`);
        // Rich widgets (menus, comboboxes built from divs) can hide controls.
        let hasNested = false;
        try {
          hasNested = typeof child.querySelector === 'function' &&
            !!child.querySelector('a,button,input,select,textarea,[role],[onclick],[tabindex]');
        } catch (_) { hasNested = false; }
        if (hasNested) walk(child, depth + 1);
        continue;
      }

      if (role === 'heading') {
        const level = tag[1] || (child.getAttribute && child.getAttribute('aria-level')) || '';
        emit(depth, `heading[${level}] ${q(child.innerText ?? child.textContent ?? '')}`);
        continue;
      }

      if (role === 'img') {
        const n = cleanText(snapshotNameOf(child));
        if (n) emit(depth, `img ${q(n)}`);
        continue;
      }

      const container = role && role !== 'presentation' && role !== 'none'
        ? role
        : SNAPSHOT_CONTAINERS[tag];
      if (container) {
        let label = '';
        if (child.getAttribute) label = cleanText(child.getAttribute('aria-label') || '');
        if (!label && tag === 'FIELDSET' && typeof child.querySelector === 'function') {
          label = cleanText(child.querySelector('legend')?.innerText ?? '');
        }
        emit(depth, container + (label ? ' ' + q(label) : '') + ':');
        walk(child, depth + 1);
        continue;
      }
      walk(child, depth);
    }
  }

  let root = document.body || document.documentElement;
  if (params.ref || params.selector) {
    root = resolveElement(params);
  }
  walk(root, 0);
  return out.join('\n');
}

/* ========================================================================== */
/* Console capture                                                            */
/* ========================================================================== */

const capturedLogs = [];
const MAX_CONSOLE_LOGS = 500;
var consoleCaptureInstalled = false;

function installConsoleCapture() {
  if (consoleCaptureInstalled) return;
  consoleCaptureInstalled = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('error', (event) => {
      recordConsoleLog('error', event?.message || event?.error?.message || 'Uncaught error');
    });
    window.addEventListener('unhandledrejection', (event) => {
      recordConsoleLog('error', `Unhandled promise rejection: ${event?.reason?.message || event?.reason || ''}`);
    });
  }
}

function recordConsoleLog(level, message) {
  const text = typeof message === 'string' ? message : String(message ?? '');
  capturedLogs.push({
    level,
    message: text.slice(0, 2000),
    timestamp: Date.now(),
    url: (rootWindow().location && rootWindow().location.href) || '',
  });
  if (capturedLogs.length > MAX_CONSOLE_LOGS) capturedLogs.shift();
}

function getConsoleLogs(params = {}) {
  installConsoleCapture();
  if (!params || typeof params !== 'object') params = {};
  const { clear = false, limit = 100 } = params;
  const numLimit = Math.max(1, Math.floor(Number(limit) || 100));
  const logs = capturedLogs.slice(-numLimit);
  const total = capturedLogs.length;
  if (clear) capturedLogs.length = 0;
  return { logs, total, filtered: logs.length, captureEnabled: true };
}

/* ========================================================================== */
/* Form/input actions                                                         */
/* ========================================================================== */

function setNativeValue(element, value) {
  const win = rootWindow();
  const tag = String(element.tagName || '').toUpperCase();
  try {
    const proto = tag === 'TEXTAREA'
      ? win.HTMLTextAreaElement?.prototype
      : win.HTMLInputElement?.prototype;
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(element, value);
      return;
    }
  } catch (_) { /* fall back to direct assignment */ }
  try {
    element.value = value;
  } catch (_) {
    element.value = value;
  }
}

function fireInputAndChange(element, text) {
  dispatchDomEvent(element, makeInputEvent('input', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: text,
  }));
  dispatchDomEvent(element, makeEvent('change', { bubbles: true }));
}

function isEditableElement(element) {
  const tag = String(element.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if (element.isContentEditable) return true;
  const editable = element.getAttribute ? element.getAttribute('contenteditable') : null;
  return editable === '' || editable === 'true';
}

function assertNotFileInput(element) {
  const tag = String(element.tagName || '').toUpperCase();
  const type = String(element.type || '').toLowerCase();
  if (tag === 'INPUT' && type === 'file') {
    throw new Error('File uploads are not supported: <input type="file"> cannot be filled by the extension. Use the live-view handoff to pick a file.');
  }
}

/**
 * Fill a single editable element (input, textarea or contenteditable).
 */
function setEditableValue(element, text, clear = true) {
  assertNotFileInput(element);
  if (!isEditableElement(element)) {
    throw new Error(`Element is not editable: ${String(element.tagName || '').toLowerCase()}`);
  }
  const tag = String(element.tagName || '').toUpperCase();
  const stringValue = String(text ?? '');
  try {
    if (typeof element.focus === 'function') element.focus();
  } catch (_) { /* ignore */ }

  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const nextValue = clear ? stringValue : String(element.value || '') + stringValue;
    setNativeValue(element, nextValue);
    fireInputAndChange(element, stringValue);
    return nextValue;
  }

  // contenteditable
  element.textContent = clear ? stringValue : String(element.textContent || '') + stringValue;
  fireInputAndChange(element, stringValue);
  return element.textContent;
}

/**
 * Type text into an input, textarea or contenteditable element.
 * @param {string} ref
 * @param {string} selector
 * @param {string} text
 * @param {boolean} clear
 * @param {boolean} submit
 */
function type(ref, selector, text, clear = true, submit = false) {
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
    text = p.text ?? p.value;
    clear = p.clear === undefined ? true : !!p.clear;
    submit = !!p.submit;
  }
  if (text === undefined || text === null) throw new Error('text is required');
  const element = resolveElement(ref, selector);
  const currentValue = setEditableValue(element, text, clear !== false);

  let submitted = false;
  if (submit) {
    const keyResult = pressKey({ key: 'Enter', targetElement: element });
    const form = element.form || (typeof element.closest === 'function' ? element.closest('form') : null);
    if (form && !keyResult.defaultPrevented) {
      try {
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
          submitted = true;
        } else if (typeof form.submit === 'function') {
          form.submit();
          submitted = true;
        }
      } catch (_) { /* ignore */ }
    }
  }

  const tag = String(element.tagName || '').toUpperCase();
  return {
    ...targetDescriptor(ref, selector),
    typed: String(text),
    currentValue: (tag === 'INPUT' || tag === 'TEXTAREA') ? element.value : (element.textContent ?? currentValue),
    cleared: clear !== false,
    submitted,
  };
}

/**
 * Choose one or more options on a <select>.
 */
function selectOption(ref, values) {
  let selector;
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
    values = p.values ?? p.value;
  }
  const element = resolveElement(ref, selector);
  if (String(element.tagName || '').toUpperCase() !== 'SELECT') {
    throw new Error(`Element is not a <select>: ${String(element.tagName || '').toLowerCase()}`);
  }
  const wanted = (Array.isArray(values) ? values : [values])
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v));
  if (wanted.length === 0) throw new Error('values is required');

  const options = Array.from(element.options || []);
  const optionText = (o) => cleanText(o.text ?? o.label ?? o.textContent ?? '');
  const findOption = (value) => {
    const exactText = options.find((o) => optionText(o) === value);
    if (exactText) return exactText;
    const exactValue = options.find((o) => String(o.value) === value);
    if (exactValue) return exactValue;
    const ci = value.toLowerCase();
    return options.find((o) => optionText(o).toLowerCase() === ci) ||
      options.find((o) => String(o.value).toLowerCase() === ci);
  };

  const chosen = [];
  for (const value of wanted) {
    const option = findOption(value);
    if (!option) {
      throw new Error(`No option matching ${JSON.stringify(value)}; options are ${JSON.stringify(options.map((o) => optionText(o) || cleanText(o.value)))}`);
    }
    chosen.push(option);
  }

  if (!element.multiple) {
    for (const option of options) option.selected = false;
  } else {
    for (const option of options) option.selected = false;
  }
  for (const option of chosen) option.selected = true;
  // Keep selectedIndex coherent for mocks that inspect it.
  if (!element.multiple && chosen.length > 0 && options.length > 0) {
    const idx = options.indexOf(chosen[0]);
    if (idx >= 0) {
      try { element.selectedIndex = idx; } catch (_) { /* ignore */ }
    }
  }

  dispatchDomEvent(element, makeInputEvent('input', { bubbles: true }));
  dispatchDomEvent(element, makeEvent('change', { bubbles: true }));

  const selectedOptions = options.length > 0
    ? options.filter((o) => o.selected)
    : (element.selectedOptions ? Array.from(element.selectedOptions) : []);
  return {
    ...(ref ? { ref } : { selector: selector || null }),
    selected: selectedOptions.map((o) => optionText(o) || cleanText(o.value)),
    values: selectedOptions.map((o) => String(o.value)),
  };
}

/**
 * Fill several form fields in one call.
 * Accepts a list of {ref|selector, value|checked} entries or a plain
 * {selector: value} object.
 */
function fillForm(fields) {
  if (fields && !Array.isArray(fields) && typeof fields === 'object' && Array.isArray(fields.fields)) {
    fields = fields.fields;
  }
  let entries;
  if (Array.isArray(fields)) {
    entries = fields;
  } else if (fields && typeof fields === 'object') {
    entries = Object.entries(fields).map(([selector, value]) => ({ selector, value }));
  } else {
    throw new Error('fields must be an array or object');
  }

  const results = [];
  for (const entry of entries) {
    const field = (entry && typeof entry === 'object') ? entry : { selector: String(entry), value: '' };
    const ref = field.ref;
    const selector = field.selector;
    const element = resolveElement(ref, selector);
    assertNotFileInput(element);
    const tag = String(element.tagName || '').toUpperCase();
    const inputType = String(element.type || '').toLowerCase();
    const value = field.value !== undefined ? field.value : field.text;
    let status = 'typed';
    let currentValue;

    if (tag === 'SELECT') {
      const result = selectOption({ ref, selector }, Array.isArray(value) ? value : [value]);
      status = 'selected';
      currentValue = result.selected;
    } else if (tag === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio')) {
      const want = typeof value === 'boolean'
        ? value
        : ['1', 'true', 'yes', 'on', 'checked'].includes(String(value ?? '').toLowerCase());
      if (!!element.checked !== want) {
        if (typeof element.click === 'function') {
          try { element.click(); } catch (_) { /* ignore */ }
        }
        if (!!element.checked !== want) {
          try { element.checked = want; } catch (_) { /* ignore */ }
          dispatchDomEvent(element, makeInputEvent('input', { bubbles: true }));
          dispatchDomEvent(element, makeEvent('change', { bubbles: true }));
        }
      }
      status = want ? 'checked' : 'unchecked';
      currentValue = !!element.checked;
    } else if (isEditableElement(element)) {
      currentValue = setEditableValue(element, value ?? '', field.clear === undefined ? true : !!field.clear);
      status = 'typed';
    } else {
      throw new Error(`Unsupported form field ${ref || selector}: ${tag.toLowerCase()}`);
    }

    results.push({
      ...(ref ? { ref } : { selector: selector || null }),
      status,
      value: currentValue,
    });
  }

  return { filled: results, count: results.length, results };
}

/* ========================================================================== */
/* Click / hover / keyboard / scroll                                          */
/* ========================================================================== */

function elementBrief(element) {
  const tag = String(element.tagName || '').toLowerCase();
  const text = cutText(element.innerText ?? element.textContent ?? '', 100);
  return {
    tagName: tag,
    text,
    id: element.id || null,
    className: typeof element.className === 'string' ? element.className : null,
  };
}

async function click(ref, selector) {
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
  }
  const element = resolveElement(ref, selector);
  try {
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    }
  } catch (_) { /* ignore */ }

  if (typeof waitForStableRect === 'function') {
    try { await waitForStableRect(element); } catch (_) { /* ignore */ }
  }

  let dispatch;
  if (typeof dispatchPointerClick === 'function') {
    dispatch = dispatchPointerClick(element);
  } else if (typeof element.click === 'function') {
    element.click();
    dispatch = { method: 'element.click', trusted: false, x: null, y: null, target: null, obscuredBy: null, defaultPrevented: false };
  } else {
    throw new Error('No click dispatcher available');
  }

  return {
    ...targetDescriptor(ref, selector),
    clicked: true,
    ...dispatch,
    ...elementBrief(element),
  };
}

function hover(ref, selector) {
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
  }
  const element = resolveElement(ref, selector);
  try {
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    }
  } catch (_) { /* ignore */ }

  let dispatch;
  if (typeof dispatchHover === 'function') {
    dispatch = dispatchHover(element);
  } else {
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const base = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: rootWindow() };
    for (const type of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) {
      dispatchDomEvent(element, type.startsWith('pointer')
        ? makePointerEvent(type, base)
        : makeMouseEvent(type, base));
    }
    dispatch = { method: 'pointer-hover', trusted: false, x: Math.round(x), y: Math.round(y), target: null, obscuredBy: null, defaultPrevented: false };
  }

  return {
    ...targetDescriptor(ref, selector),
    hovered: true,
    ...dispatch,
    ...elementBrief(element),
  };
}

const KEY_ALIASES = {
  enter: 'Enter', return: 'Enter',
  tab: 'Tab',
  escape: 'Escape', esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete', del: 'Delete',
  space: ' ', spacebar: ' ',
  arrowup: 'ArrowUp', up: 'ArrowUp',
  arrowdown: 'ArrowDown', down: 'ArrowDown',
  arrowleft: 'ArrowLeft', left: 'ArrowLeft',
  arrowright: 'ArrowRight', right: 'ArrowRight',
  home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown',
  insert: 'Insert',
  f1: 'F1', f2: 'F2', f3: 'F3', f4: 'F4', f5: 'F5', f6: 'F6',
  f7: 'F7', f8: 'F8', f9: 'F9', f10: 'F10', f11: 'F11', f12: 'F12',
};

const KEY_CODES = {
  Enter: { code: 'Enter', keyCode: 13 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32 },
  Insert: { code: 'Insert', keyCode: 45 },
};

function normalizeKeyName(raw) {
  if (raw === ' ' || raw === 'Space' || raw === 'Spacebar') return ' ';
  const lower = String(raw).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KEY_ALIASES, lower)) return KEY_ALIASES[lower];
  if (raw.length === 1) return raw;
  if (/^f\d{1,2}$/i.test(raw)) return raw.toUpperCase();
  return raw;
}

function keyCodeInfo(key) {
  if (KEY_CODES[key]) return KEY_CODES[key];
  if (/^F\d{1,2}$/.test(key)) return { code: key, keyCode: 111 + Number(key.slice(1)) };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (/[A-Z]/.test(upper)) return { code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
    if (/[0-9]/.test(key)) return { code: `Digit${key}`, keyCode: key.charCodeAt(0) };
    return { code: key, keyCode: key.charCodeAt(0) };
  }
  return { code: key, keyCode: 0 };
}

function parseKeyChord(chord) {
  const text = String(chord);
  let parts;
  if (text === '+') parts = ['+'];
  else parts = text.split('+').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length === 0) parts = [text];

  const modifiers = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  let finalPart = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const lower = parts[i].toLowerCase();
    if (lower === 'control' || lower === 'ctrl') modifiers.ctrlKey = true;
    else if (lower === 'shift') modifiers.shiftKey = true;
    else if (lower === 'alt' || lower === 'option') modifiers.altKey = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'os') modifiers.metaKey = true;
  }
  // A single modifier passed as the whole chord.
  const lowerFinal = finalPart.toLowerCase();
  if (parts.length === 1) {
    if (lowerFinal === 'control' || lowerFinal === 'ctrl') { modifiers.ctrlKey = true; finalPart = 'Control'; }
    else if (lowerFinal === 'shift') { modifiers.shiftKey = true; finalPart = 'Shift'; }
    else if (lowerFinal === 'alt' || lowerFinal === 'option') { modifiers.altKey = true; finalPart = 'Alt'; }
    else if (lowerFinal === 'meta' || lowerFinal === 'cmd' || lowerFinal === 'command') { modifiers.metaKey = true; finalPart = 'Meta'; }
  }
  const key = normalizeKeyName(finalPart);
  return { key, modifiers };
}

/**
 * Dispatch keydown/keypress/keyup for a key or chord (e.g. "Control+a",
 * "Enter", "Escape", "Tab", "ArrowDown").
 */
function pressKey(keyOrParams, maybeParams) {
  let ref;
  let selector;
  let chord;
  let targetElement = null;
  if (keyOrParams && typeof keyOrParams === 'object') {
    ref = keyOrParams.ref;
    selector = keyOrParams.selector;
    chord = keyOrParams.key ?? keyOrParams.chord;
    targetElement = keyOrParams.targetElement ?? null;
  } else {
    chord = keyOrParams;
  }
  if (!chord) throw new Error('key is required');

  let target;
  if (targetElement) {
    target = targetElement;
    try { if (typeof target.focus === 'function') target.focus(); } catch (_) { /* ignore */ }
  } else if (ref || selector) {
    target = resolveElement(ref, selector);
    try { if (typeof target.focus === 'function') target.focus(); } catch (_) { /* ignore */ }
  } else {
    target = document.activeElement || document.body || document.documentElement;
  }

  const { key, modifiers } = parseKeyChord(chord);
  const info = keyCodeInfo(key);
  const init = {
    key,
    code: info.code,
    keyCode: info.keyCode,
    which: info.keyCode,
    ctrlKey: modifiers.ctrlKey,
    shiftKey: modifiers.shiftKey,
    altKey: modifiers.altKey,
    metaKey: modifiers.metaKey,
    bubbles: true,
    cancelable: true,
  };

  const events = [];
  const keydown = makeKeyboardEvent('keydown', init);
  const keydownOk = dispatchDomEvent(target, keydown);
  events.push('keydown');
  let defaultPrevented = keydownOk === false || !!keydown.defaultPrevented;

  if (key.length === 1) {
    dispatchDomEvent(target, makeKeyboardEvent('keypress', init));
    events.push('keypress');
  }
  const keyup = makeKeyboardEvent('keyup', init);
  dispatchDomEvent(target, keyup);
  events.push('keyup');

  return {
    key,
    chord: String(chord),
    ...(ref ? { ref } : selector ? { selector } : {}),
    targetTag: String(target?.tagName || '').toLowerCase(),
    modifiers,
    events,
    defaultPrevented,
  };
}

function scroll(directionOrParams, xArg, yArg, refArg) {
  let params = {};
  if (directionOrParams && typeof directionOrParams === 'object') {
    params = { ...directionOrParams };
  } else if (typeof directionOrParams === 'string') {
    const lower = directionOrParams.toLowerCase();
    if (['up', 'down', 'left', 'right', 'top', 'bottom'].includes(lower)) {
      params.direction = lower;
    } else if (isRefLike(directionOrParams)) {
      params.ref = directionOrParams;
    } else {
      params.selector = directionOrParams;
    }
    if (xArg !== undefined) params.x = xArg;
    if (yArg !== undefined) params.y = yArg;
    if (refArg !== undefined) params.ref = refArg;
  } else if (typeof directionOrParams === 'number') {
    params.x = directionOrParams;
    if (typeof xArg === 'number') params.y = xArg;
    if (yArg !== undefined) params.ref = yArg;
  } else if (directionOrParams === undefined || directionOrParams === null) {
    if (typeof xArg === 'number') params.x = xArg;
    if (typeof yArg === 'number') params.y = yArg;
    if (typeof refArg === 'string') params.ref = refArg;
  }

  const win = rootWindow();
  const hasX = typeof params.x === 'number' && Number.isFinite(params.x);
  const hasY = typeof params.y === 'number' && Number.isFinite(params.y);

  if (params.ref || params.selector) {
    const element = resolveElement(params);
    const behavior = params.behavior === 'smooth' && document.visibilityState === 'visible' ? 'smooth' : 'auto';
    try {
      if (typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ behavior, block: 'center', inline: 'center' });
      }
    } catch (_) { /* ignore */ }
    const rect = typeof element.getBoundingClientRect === 'function'
      ? element.getBoundingClientRect()
      : { x: 0, y: 0, top: 0, left: 0, width: 0, height: 0 };
    return {
      ...targetDescriptor(params),
      scrolledTo: true,
      elementPosition: { x: rect.x ?? rect.left ?? 0, y: rect.y ?? rect.top ?? 0 },
      position: { x: win.scrollX || 0, y: win.scrollY || 0 },
    };
  }

  if (params.direction) {
    const direction = String(params.direction).toLowerCase();
    const vertical = Math.round(((win.innerHeight || 800) * 0.8));
    const horizontal = Math.round(((win.innerWidth || 1280) * 0.8));
    const amount = typeof params.amount === 'number' ? params.amount : null;
    let left = win.scrollX || 0;
    let top = win.scrollY || 0;
    switch (direction) {
      case 'down': top += amount ?? vertical; break;
      case 'up': top -= amount ?? vertical; break;
      case 'right': left += amount ?? horizontal; break;
      case 'left': left -= amount ?? horizontal; break;
      case 'top': top = 0; break;
      case 'bottom': top = (document.documentElement?.scrollHeight || document.body?.scrollHeight || top); break;
      default: throw new Error(`Unknown scroll direction: ${params.direction}`);
    }
    left = Math.max(0, left);
    top = Math.max(0, top);
    try {
      if (typeof win.scrollTo === 'function') {
        win.scrollTo({ left, top, behavior: params.behavior === 'smooth' ? 'smooth' : 'auto' });
      }
    } catch (_) { /* ignore */ }
    return {
      scrolledTo: true,
      direction,
      position: { x: win.scrollX ?? left, y: win.scrollY ?? top },
      scrollX: win.scrollX ?? left,
      scrollY: win.scrollY ?? top,
    };
  }

  if (hasX || hasY) {
    const left = hasX ? params.x : (win.scrollX || 0);
    const top = hasY ? params.y : (win.scrollY || 0);
    const beforeX = win.scrollX || 0;
    const beforeY = win.scrollY || 0;
    try {
      if (typeof win.scrollTo === 'function') {
        win.scrollTo({ left, top, behavior: params.behavior === 'smooth' ? 'smooth' : 'auto' });
      }
    } catch (_) { /* ignore */ }
    const afterX = win.scrollX ?? left;
    const afterY = win.scrollY ?? top;
    return {
      scrolledTo: true,
      noEffect: afterX === beforeX && afterY === beforeY,
      position: { x: afterX, y: afterY },
      scrollX: afterX,
      scrollY: afterY,
    };
  }

  return {
    position: { x: win.scrollX || 0, y: win.scrollY || 0 },
    scrollX: win.scrollX || 0,
    scrollY: win.scrollY || 0,
    pageHeight: document.documentElement?.scrollHeight || document.body?.scrollHeight || 0,
    viewportHeight: win.innerHeight || 0,
  };
}

/* ========================================================================== */
/* Content extraction                                                         */
/* ========================================================================== */

function escapeMarkdownText(text) {
  return String(text ?? '');
}

function htmlToMarkdown(node, depth = 0) {
  if (!node) return '';
  if (node.nodeType === 3) return escapeMarkdownText(node.nodeValue ?? node.textContent ?? '');
  if (node.nodeType !== 1) return '';
  const tag = String(node.tagName || '').toUpperCase();
  if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK'].includes(tag)) return '';
  if (tag === 'BR') return '\n';
  const childNodes = node.childNodes ? Array.from(node.childNodes) : [];
  const inner = () => childNodes.map((c) => htmlToMarkdown(c, depth + 1)).join('');

  if (tag === 'A') {
    const text = cleanText(inner());
    let href = '';
    try {
      href = typeof node.getAttribute === 'function'
        ? (node.getAttribute('href') || '')
        : (node.href || '');
      if (href && /^https?:/i.test(href) === false && href.startsWith('/') && rootWindow().location?.origin) {
        href = rootWindow().location.origin + href;
      }
    } catch (_) { href = ''; }
    if (!href || /^javascript:/i.test(href)) return text;
    return text ? `[${text}](${href})` : '';
  }
  if (/^H[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = cleanText(inner());
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  }
  if (tag === 'STRONG' || tag === 'B') {
    const t = inner().trim();
    return t ? `**${t}**` : '';
  }
  if (tag === 'EM' || tag === 'I') {
    const t = inner().trim();
    return t ? `*${t}*` : '';
  }
  if (tag === 'CODE') {
    return `\`${inner().trim()}\``;
  }
  if (tag === 'PRE') {
    return `\n\n\`\`\`\n${inner().trim()}\n\`\`\`\n\n`;
  }
  if (tag === 'BLOCKQUOTE') {
    const t = inner().trim().split('\n').map((line) => `> ${line}`).join('\n');
    return `\n\n${t}\n\n`;
  }
  if (tag === 'LI') {
    return `\n- ${cleanText(inner())}`;
  }
  if (tag === 'UL' || tag === 'OL') {
    let idx = 0;
    const items = childNodes
      .filter((c) => c.nodeType === 1 && String(c.tagName || '').toUpperCase() === 'LI')
      .map((c) => {
        idx += 1;
        const content = cleanText(Array.from(c.childNodes || []).map((x) => htmlToMarkdown(x, depth + 1)).join(''));
        return tag === 'OL' ? `\n${idx}. ${content}` : `\n- ${content}`;
      }).join('');
    return `\n${items}\n`;
  }
  if (tag === 'TR') {
    const cells = childNodes
      .filter((c) => c.nodeType === 1 && /^(TD|TH)$/i.test(String(c.tagName || '')))
      .map((c) => cleanText(Array.from(c.childNodes || []).map((x) => htmlToMarkdown(x, depth + 1)).join('')));
    return cells.length ? `\n| ${cells.join(' | ')} |` : '';
  }
  if (tag === 'TABLE') {
    return `\n${inner().trim()}\n`;
  }
  if (tag === 'P') {
    const t = inner().trim();
    return t ? `\n\n${t}\n\n` : '';
  }
  if (['DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'ASIDE', 'NAV', 'FORM', 'FIELDSET', 'DIALOG'].includes(tag)) {
    const t = inner();
    return `\n${t}\n`;
  }
  if (tag === 'IMG') {
    const alt = node.alt || '';
    return alt ? alt : '';
  }
  return inner();
}

function normalizeMarkdown(markdown) {
  return String(markdown)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function contentTextFor(scope, format) {
  if (format === 'text') {
    if (typeof scope.innerText === 'string') return scope.innerText;
    return scope.textContent || '';
  }
  // Markdown conversion from DOM; plain-text mocks may only expose innerText.
  let markdown = '';
  if (scope && scope.childNodes && scope.childNodes.length > 0) {
    markdown = normalizeMarkdown(htmlToMarkdown(scope));
  }
  if (!markdown && typeof scope.innerText === 'string') {
    markdown = scope.innerText;
  }
  if (!markdown && typeof scope.textContent === 'string') {
    markdown = scope.textContent;
  }
  return markdown;
}

/**
 * Read page or element content, optionally paged.
 * @param {string|object} ref
 * @param {'markdown'|'text'} [format='markdown']
 * @param {number} [offset=0]
 * @param {number} [maxChars=15000]
 */
function getContent(ref, format = 'markdown', offset = 0, maxChars = 15000) {
  let selector;
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
    format = p.format ?? 'markdown';
    offset = p.offset ?? 0;
    maxChars = p.maxChars ?? p.max_chars ?? p.maxLength ?? 15000;
  }
  if (format !== 'markdown' && format !== 'text') {
    throw new Error('format must be "markdown" or "text"');
  }
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const limit = Math.max(1, Math.floor(Number(maxChars) || 15000));

  let scope = document.body || document.documentElement;
  if (ref || selector) {
    scope = resolveElement(ref, selector);
  }
  const fullText = contentTextFor(scope, format);
  const end = start + limit;
  const truncated = end < fullText.length;
  const slice = fullText.slice(start, end);
  const result = {
    url: rootWindow().location?.href || document.URL || '',
    title: document.title || '',
    format,
    offset: start,
    textLength: fullText.length,
    total: fullText.length,
    truncated,
    text: slice,
  };
  if (truncated) result.nextOffset = end;
  return result;
}

/* ========================================================================== */
/* Waiting, page state, find, element info                                    */
/* ========================================================================== */

function hasVisibleSelector(selector) {
  const el = querySelectorDeep(selector);
  if (!el) return null;
  if (!snapshotVisible(el)) return null;
  try {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    if (rect && rect.width <= 0 && rect.height <= 0) {
      const s = computedStyleOf(el);
      if (!s || s.display !== 'contents') return null;
    }
  } catch (_) { /* ignore */ }
  return el;
}

async function waitFor(params = {}) {
  if (typeof params === 'string') params = { text: params };
  let { text, textGone, text_gone, selector, timeout = 10000, interval = 100 } = params;
  if (textGone === undefined) textGone = text_gone;
  if (!text && !textGone && !selector) {
    throw new Error('Pass text, textGone or selector');
  }
  const rawTimeout = timeout === undefined || timeout === null ? 10000 : Number(timeout);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 10000;
  const pollMs = Math.max(10, Number(interval) || 100);
  const started = Date.now();

  const ready = () => {
    const pageText = bodyText();
    if (text && !pageText.includes(text)) return false;
    if (textGone && pageText.includes(textGone)) return false;
    if (selector && !hasVisibleSelector(selector)) return false;
    return true;
  };

  while (true) {
    if (ready()) {
      return {
        found: true,
        elapsed: Date.now() - started,
        ...(text ? { text } : {}),
        ...(textGone ? { textGone } : {}),
        ...(selector ? { selector } : {}),
        url: rootWindow().location?.href || '',
        title: document.title || '',
      };
    }
    if (Date.now() - started >= timeoutMs) {
      const conditions = [];
      if (text) conditions.push(`text "${text}"`);
      if (textGone) conditions.push(`text "${textGone}" to disappear`);
      if (selector) conditions.push(`selector "${selector}"`);
      throw new Error(`Timeout waiting for ${conditions.join(' / ')} after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function allQuery(selector) {
  try {
    if (typeof document.querySelectorAll === 'function') {
      return Array.from(document.querySelectorAll(selector));
    }
  } catch (_) { /* ignore */ }
  return [];
}

function isElementVisibleForPageState(el) {
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && rect.width <= 0 && rect.height <= 0) {
    const s = computedStyleOf(el);
    if (!s || s.display !== 'contents') return false;
  }
  const s = computedStyleOf(el);
  if (s && (s.display === 'none' || s.visibility === 'hidden')) return false;
  return true;
}

function accessibleLabel(el) {
  if (!el) return '';
  const aria = el.getAttribute ? (el.getAttribute('aria-label') || '') : '';
  if (cleanText(aria)) return cleanText(aria);
  if (el.labels && el.labels.length) {
    return cleanText(Array.from(el.labels).map((l) => l.innerText ?? l.textContent ?? '').join(' '));
  }
  if (el.id && typeof document.querySelector === 'function') {
    try {
      const label = document.querySelector(`label[for="${String(el.id).replace(/"/g, '\\"')}"]`);
      if (label) return cleanText(label.innerText ?? label.textContent ?? '');
    } catch (_) { /* ignore */ }
  }
  return cleanText(el.placeholder || el.title || el.name || '');
}

function getPageState() {
  const headings = [];
  const links = [];
  const buttons = [];
  const inputs = [];
  const forms = [];
  const landmarks = [];

  for (const el of allQuery('h1, h2, h3, h4, h5, h6')) {
    const text = cleanText(el.innerText ?? el.textContent ?? '');
    if (!text) continue;
    headings.push({ ref: ensureRef(el), tag: String(el.tagName || '').toLowerCase(), text: cutText(text, 200) });
  }

  for (const el of allQuery('a[href]')) {
    if (!isElementVisibleForPageState(el)) continue;
    const text = cleanText(el.innerText ?? el.textContent ?? '') || accessibleLabel(el);
    if (!text) continue;
    let href = '';
    try {
      href = el.href || (el.getAttribute ? el.getAttribute('href') : '') || '';
    } catch (_) { href = ''; }
    links.push({ ref: ensureRef(el), text: cutText(text, 120), href: cutText(href, 240) });
  }

  for (const el of allQuery('button, [role="button"], input[type="submit"], input[type="button"]')) {
    if (!isElementVisibleForPageState(el)) continue;
    const text = cleanText(el.innerText ?? el.textContent ?? '') || cleanText(el.value) || accessibleLabel(el);
    buttons.push({
      ref: ensureRef(el),
      text: cutText(text, 120),
      disabled: !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'),
      type: el.type || 'button',
    });
  }

  for (const el of allQuery('input, textarea, select')) {
    const type = String(el.type || (String(el.tagName || '').toLowerCase() === 'textarea' ? 'textarea' : String(el.tagName || '').toLowerCase()));
    if (type === 'hidden') continue;
    if (!isElementVisibleForPageState(el)) continue;
    const isPassword = type === 'password';
    let value = '';
    if (String(el.tagName || '').toUpperCase() === 'SELECT') {
      value = el.value || Array.from(el.options || []).filter((o) => o.selected).map((o) => o.text).join(', ');
    } else {
      value = el.value || '';
    }
    inputs.push({
      ref: ensureRef(el),
      type,
      name: el.name || el.id || '',
      label: accessibleLabel(el),
      value: isPassword ? '•••' : cutText(value, 120),
      checked: type === 'checkbox' || type === 'radio' ? !!el.checked : undefined,
      required: !!el.required,
      disabled: !!el.disabled,
    });
  }

  for (const el of allQuery('form')) {
    forms.push({
      ref: ensureRef(el),
      action: el.action || (el.getAttribute ? el.getAttribute('action') : '') || '',
      method: String(el.method || (el.getAttribute ? el.getAttribute('method') : '') || 'get').toLowerCase(),
      name: el.name || el.id || '',
    });
  }

  for (const el of allQuery('main, nav, header, footer, aside, [role="main"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"], [role="form"], [role="complementary"]')) {
    landmarks.push({
      rank: String(el.tagName || '').toLowerCase(),
      role: el.getAttribute ? (el.getAttribute('role') || String(el.tagName || '').toLowerCase()) : String(el.tagName || '').toLowerCase(),
      label: (el.getAttribute && el.getAttribute('aria-label')) || '',
    });
  }

  return {
    url: rootWindow().location?.href || '',
    title: document.title || '',
    readyState: document.readyState,
    viewport: {
      width: rootWindow().innerWidth || 0,
      height: rootWindow().innerHeight || 0,
      scrollX: rootWindow().scrollX || 0,
      scrollY: rootWindow().scrollY || 0,
      scrollHeight: document.documentElement?.scrollHeight || document.body?.scrollHeight || 0,
    },
    headings,
    links,
    buttons,
    inputs,
    forms,
    landmarks,
    counts: {
      headings: headings.length,
      links: links.length,
      buttons: buttons.length,
      inputs: inputs.length,
      forms: forms.length,
      landmarks: landmarks.length,
    },
    errors: capturedLogs.filter((l) => l.level === 'error').slice(-10).map((l) => l.message),
    trustedInput: getTrustedInputState(),
  };
}

function find(queryOrParams) {
  let query;
  let regex = false;
  let maxResults = 30;
  if (queryOrParams && typeof queryOrParams === 'object') {
    query = queryOrParams.query ?? queryOrParams.text;
    regex = !!queryOrParams.regex;
    maxResults = Math.max(1, Number(queryOrParams.maxResults ?? queryOrParams.limit) || 30);
  } else {
    query = queryOrParams;
  }
  if (typeof query !== 'string' || query.length === 0) throw new Error('query is required');
  if (query.length > 500) throw new Error('query too long (max 500 characters)');

  let matcher;
  if (regex) {
    let re;
    try {
      re = new RegExp(query, 'i');
    } catch (err) {
      throw new Error(`Invalid regex: ${err.message}`);
    }
    matcher = (s) => re.test(s);
  } else {
    const needle = query.toLowerCase();
    matcher = (s) => String(s).toLowerCase().includes(needle);
  }

  const matches = [];
  let total = 0;
  const seen = new Set();

  const visit = (root) => {
    for (const node of snapshotKids(root)) {
      if (!node || node.nodeType !== 1 && node.nodeType !== 3) continue;
      if (node.nodeType === 3) {
        if (node.parentElement) continue; // elements are matched below
        continue;
      }
      const tag = String(node.tagName || '').toUpperCase();
      if (SNAPSHOT_SKIP.has(tag)) continue;
      if (tag === 'SLOT') { visit(node); continue; }
      if (!snapshotVisible(node)) continue;
      if (tag === 'IFRAME' || tag === 'FRAME') continue;

      const role = snapshotRoleOf(node);
      const name = cleanText(snapshotNameOf(node));
      // Match accessible name plus the element's own direct text, not the
      // combined descendant text (otherwise every ancestor of a match matches).
      let direct = '';
      if (node.childNodes) {
        for (const child of Array.from(node.childNodes)) {
          if (child && child.nodeType === 3) direct += child.textContent ?? child.nodeValue ?? '';
        }
      }
      const ownText = cleanText(direct) || (role && ['button', 'link', 'heading', 'tab', 'menuitem', 'option'].includes(role)
        ? cleanText(node.innerText ?? node.textContent ?? '')
        : '');
      const haystack = [name, ownText].filter(Boolean).join(' ');
      if (haystack && matcher(haystack) && !seen.has(node)) {
        seen.add(node);
        total += 1;
        if (matches.length < maxResults) {
          matches.push({
            ref: ensureRef(node),
            role: role || tag.toLowerCase(),
            name: cutText(name, 120),
            text: cutText(ownText, 160),
          });
        }
      }
      // Descend into containers and shadow roots.
      if (node.shadowRoot || (node.childNodes && node.childNodes.length > 0)) {
        visit(node);
      }
    }
  };

  visit(document.body || document.documentElement);

  const lines = matches.map((m) => {
    let line = `[${m.ref}] ${m.role}`;
    if (m.name) line += ` ${JSON.stringify(m.name)}`;
    if (m.text && m.text !== m.name) line += `: ${JSON.stringify(m.text)}`;
    return line;
  });

  return {
    query,
    total,
    truncated: total > maxResults,
    matches,
    text: lines.length ? lines.join('\n') : `No visible element matches ${JSON.stringify(query)}`,
  };
}

function getElementInfo(ref, selector) {
  if (ref && typeof ref === 'object') {
    const p = ref;
    ref = p.ref;
    selector = p.selector;
  }
  const element = resolveElement(ref, selector);
  const tag = String(element.tagName || '').toLowerCase();
  const type = String(element.type || '').toLowerCase();
  const rect = typeof element.getBoundingClientRect === 'function'
    ? element.getBoundingClientRect()
    : { x: 0, y: 0, top: 0, left: 0, width: 0, height: 0 };
  const style = computedStyleOf(element);

  const attributes = {};
  if (element.attributes) {
    for (const attr of Array.from(element.attributes)) {
      if (attr && attr.name) attributes[attr.name] = attr.value;
    }
  } else if (typeof element.getAttribute === 'function') {
    for (const name of ['id', 'class', 'name', 'type', 'href', 'src', 'placeholder', 'aria-label', 'title', 'role', 'value']) {
      const value = element.getAttribute(name);
      if (value !== null && value !== undefined) attributes[name] = value;
    }
  }

  let value = element.value;
  if (type === 'password') value = '•••';
  return {
    ...targetDescriptor(ref, selector),
    tagName: tag,
    type: type || undefined,
    attributes,
    text: cutText(element.innerText ?? element.textContent ?? '', 500),
    value,
    checked: (type === 'checkbox' || type === 'radio') ? !!element.checked : undefined,
    disabled: !!element.disabled,
    visible: snapshotVisible(element),
    position: {
      x: rect.x ?? rect.left ?? 0,
      y: rect.y ?? rect.top ?? 0,
      width: rect.width || 0,
      height: rect.height || 0,
    },
    styles: style ? {
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      color: style.color,
      backgroundColor: style.backgroundColor,
      fontSize: style.fontSize,
    } : {},
  };
}

/* ========================================================================== */
/* Explicit JavaScript evaluation                                             */
/* ========================================================================== */

/**
 * Run an explicitly-requested evaluation from the background script.
 * The background prefers browser.tabs.executeScript (which is not subject to
 * the MV2 extension CSP eval restriction); this handler remains as a fallback
 * for direct content-script dispatch. If a ref is given, the element is
 * passed as `element` and `this`.
 */
function evaluate(scriptOrParams, ref) {
  let script = scriptOrParams;
  if (scriptOrParams && typeof scriptOrParams === 'object') {
    script = scriptOrParams.script ?? scriptOrParams.expression;
    ref = scriptOrParams.ref;
  }
  if (!script || typeof script !== 'string') throw new Error('script is required');
  if (script.length > 50000) throw new Error('script too long (max 50000 characters)');

  const element = ref ? resolveElement(ref) : null;
  let result;
  try {
    let fn;
    try {
      fn = new Function('element', `return (${script});`);
    } catch (_) {
      fn = new Function('element', script);
    }
    result = fn.call(element, element);
  } catch (err) {
    return { script, error: err.message, type: 'error' };
  }

  let serialized;
  try {
    serialized = result === undefined ? null : JSON.parse(JSON.stringify(result));
  } catch (_) {
    serialized = String(result);
  }
  return { script, result: serialized, type: typeof result };
}

function getViewport() {
  return {
    width: rootWindow().innerWidth || 0,
    height: rootWindow().innerHeight || 0,
    dpr: rootWindow().devicePixelRatio || 1,
    scrollX: rootWindow().scrollX || 0,
    scrollY: rootWindow().scrollY || 0,
  };
}

function getElementRect(params = {}) {
  const ref = params.ref;
  const selector = params.selector;
  const element = resolveElement(ref, selector);
  try {
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'center', inline: 'center' });
    }
  } catch (_) { /* ignore */ }
  const rect = typeof element.getBoundingClientRect === 'function'
    ? element.getBoundingClientRect()
    : { left: 0, top: 0, x: 0, y: 0, width: 0, height: 0 };
  const viewport = getViewport();
  const x = Math.max(0, Number(rect.left ?? rect.x ?? 0));
  const y = Math.max(0, Number(rect.top ?? rect.y ?? 0));
  const width = Math.max(1, Math.round(Number(rect.width) || 1));
  const height = Math.max(1, Math.round(Number(rect.height) || 1));
  return {
    x: Math.round(x),
    y: Math.round(y),
    width,
    height,
    viewport,
    url: rootWindow().location?.href || '',
    title: document.title || '',
  };
}

function getPageMetrics() {
  const doc = document.documentElement || {};
  const body = document.body || {};
  const width = Math.max(
    Number(doc.scrollWidth) || 0,
    Number(body.scrollWidth) || 0,
    Number(rootWindow().innerWidth) || 0,
  );
  const height = Math.max(
    Number(doc.scrollHeight) || 0,
    Number(body.scrollHeight) || 0,
    Number(rootWindow().innerHeight) || 0,
  );
  return {
    width: Math.round(width),
    height: Math.round(height),
    viewport: getViewport(),
    url: rootWindow().location?.href || '',
    title: document.title || '',
  };
}

/* ========================================================================== */
/* Trusted-input takeover detection                                           */
/* ========================================================================== */

var trustedInputState = { count: 0, lastAt: null, lastType: null };
var lastTrustedNotifyAt = 0;
var trustedNotifyTimer = null;
const TRUSTED_INPUT_THROTTLE_MS = 250;

function getTrustedInputState() {
  return {
    count: trustedInputState.count,
    lastAt: trustedInputState.lastAt,
    lastType: trustedInputState.lastType,
  };
}

function resetTrustedInputState() {
  trustedInputState = { count: 0, lastAt: null, lastType: null };
  lastTrustedNotifyAt = 0;
  if (trustedNotifyTimer !== null) {
    clearTimeout(trustedNotifyTimer);
    trustedNotifyTimer = null;
  }
  return getTrustedInputState();
}

function sendTrustedInputNotification() {
  lastTrustedNotifyAt = Date.now();
  const payload = {
    type: 'trusted_input',
    count: trustedInputState.count,
    lastAt: trustedInputState.lastAt,
    lastType: trustedInputState.lastType,
  };
  try {
    if (typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.sendMessage === 'function') {
      const maybe = browser.runtime.sendMessage(payload);
      if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {});
    }
  } catch (_) { /* background may be unavailable during unload */ }
}

function notifyTrustedInputThrottled() {
  const now = Date.now();
  if (now - lastTrustedNotifyAt >= TRUSTED_INPUT_THROTTLE_MS) {
    if (trustedNotifyTimer !== null) {
      clearTimeout(trustedNotifyTimer);
      trustedNotifyTimer = null;
    }
    sendTrustedInputNotification();
    return;
  }
  if (trustedNotifyTimer !== null) return;
  const delay = Math.max(0, TRUSTED_INPUT_THROTTLE_MS - (now - lastTrustedNotifyAt));
  trustedNotifyTimer = setTimeout(() => {
    trustedNotifyTimer = null;
    sendTrustedInputNotification();
  }, delay);
}

function onTrustedInputEvent(event) {
  if (!event || event.isTrusted !== true) return;
  trustedInputState.count += 1;
  trustedInputState.lastAt = Date.now();
  trustedInputState.lastType = event.type || null;
  notifyTrustedInputThrottled();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  for (const type of ['pointerdown', 'keydown', 'mousedown', 'input']) {
    window.addEventListener(type, onTrustedInputEvent, { capture: true, passive: true });
  }
}


/**
 * Wait for a selector to appear, polling with a bounded wait so an unpainted
 * background tab (no requestAnimationFrame) still resolves.
 */
async function smartQuerySelector(selector, options = {}) {
  if (typeof selector !== 'string' || !selector.trim()) {
    throw new Error('selector is required and must be a string');
  }
  const rawTimeout = options.timeout ?? options.autoWaitTimeout;
  const parsedTimeout = rawTimeout === undefined || rawTimeout === null ? 5000 : Number(rawTimeout);
  const timeoutMs = Number.isFinite(parsedTimeout) ? Math.max(0, parsedTimeout) : 5000;
  const pollMs = Math.max(10, Number(options.interval) || 100);
  const immediate = querySelectorDeep(selector);
  if (immediate || options.autoWait === false || timeoutMs === 0) return immediate || null;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const found = querySelectorDeep(selector);
    if (found) return found;
  }
  return null;
}

/**
 * Wait (bounded) until the page is visible and has painted frames. Used after
 * selecting a background tab.
 */
async function awaitVisible({ timeoutMs = 300 } = {}) {
  const started = performance?.now ? performance.now() : Date.now();
  if (document.visibilityState && document.visibilityState !== 'visible' &&
      typeof document.addEventListener === 'function') {
    await new Promise((resolve) => {
      let timer;
      const onChange = () => {
        if (document.visibilityState === 'visible') finish();
      };
      const finish = () => {
        clearTimeout(timer);
        try { document.removeEventListener('visibilitychange', onChange); } catch (_) { /* ignore */ }
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      document.addEventListener('visibilitychange', onChange);
    });
  }
  await nextFrameBounded(100);
  const now = performance?.now ? performance.now() : Date.now();
  return {
    visible: document.visibilityState ? document.visibilityState === 'visible' : true,
    waitedMs: Math.round(now - started),
  };
}

/**
 * Bounded animation-frame wait (never hangs in an unpainted background tab).
 */
function nextFrameBounded(timeoutMs = 100) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof requestAnimationFrame === 'function') {
      try {
        requestAnimationFrame(() => {
          clearTimeout(timer);
          finish();
        });
      } catch (_) { /* fall back to timer */ }
    }
  });
}

/**
 * Report page readiness for screenshots. Frame waits are bounded.
 */
async function checkPageReadiness() {
  const rafStart = performance?.now ? performance.now() : Date.now();
  await nextFrameBounded(100);
  await nextFrameBounded(100);
  const rafEnd = performance?.now ? performance.now() : Date.now();
  return {
    readyState: document.readyState,
    timestamp: Date.now(),
    viewport: getViewport(),
    rafWaitMs: Math.round((rafEnd - rafStart) * 100) / 100,
  };
}

/* ========================================================================== */
/* Background message dispatcher                                              */
/* ========================================================================== */

const CONTENT_ACTIONS = {
  getAccessibilitySnapshot(params) {
    if (typeof params === 'number') return getAccessibilitySnapshot(params);
    return getAccessibilitySnapshot(params?.maxText ?? params?.max_text ?? 160);
  },
  click(params) { return click(params?.ref, params?.selector); },
  type(params) { return type(params); },
  fillForm(params) { return fillForm(params?.fields ?? params); },
  selectOption(params) { return selectOption(params); },
  hover(params) { return hover(params?.ref, params?.selector); },
  pressKey(params) { return pressKey(params); },
  scroll(params) { return scroll(params); },
  getContent(params) { return getContent(params); },
  waitFor(params) { return waitFor(params); },
  getPageState() { return getPageState(); },
  find(params) { return find(params); },
  getElementInfo(params) { return getElementInfo(params?.ref, params?.selector); },
  evaluate(params) { return evaluate(params?.script ?? params?.expression, params?.ref); },
  getConsoleLogs(params) { return getConsoleLogs(params); },
  getTrustedInputState() { return getTrustedInputState(); },
  resetTrustedInputState() { return resetTrustedInputState(); },
  getViewport() { return getViewport(); },
  getElementRect(params) { return getElementRect(params); },
  getPageMetrics() { return getPageMetrics(); },
  checkPageReadiness() { return checkPageReadiness(); },
  awaitVisible(params) { return awaitVisible(params); },
  smartQuerySelector(params) { return smartQuerySelector(params?.selector, params); },
};

if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.onMessage &&
    typeof browser.runtime.onMessage.addListener === 'function') {
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const action = message?.action;
    const params = message?.params ?? {};
    const execute = async () => {
      try {
        if (!action || !Object.prototype.hasOwnProperty.call(CONTENT_ACTIONS, action)) {
          throw new Error(`Unknown action: ${action}`);
        }
        const result = await CONTENT_ACTIONS[action](params);
        return { success: true, result };
      } catch (err) {
        return { success: false, error: err?.message || String(err) };
      }
    };

    const promise = execute();
    if (typeof sendResponse === 'function') {
      promise.then((response) => {
        try { sendResponse(response); } catch (_) { /* ignore */ }
      });
      // Also return the promise for Firefox's Promise-based response support.
    }
    return promise;
  });
}
