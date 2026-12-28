/**
 * Pointer/mouse event helpers for the Claudezilla Isidore content script.
 *
 * Web apps with custom controls (div buttons, component libraries, ERP UIs)
 * often react to pointerdown/mousedown/mouseup rather than a lone `click`.
 * This file dispatches the same sequence a real mouse gesture produces.
 *
 * A WebExtension cannot create trusted input events, so every event here has
 * `isTrusted === false`. Pages that explicitly require trusted input are
 * handled by the human-handoff (noVNC) flow instead.
 *
 * Loaded before content.js and exposes:
 *   - waitForStableRect(element, maxFrames, frameTimeoutMs)
 *   - dispatchPointerClick(element)
 *   - dispatchHover(element)
 */

const POINTER_CLICK_FOCUSABLE =
  'a[href], area[href], button, input, select, textarea, iframe, summary, ' +
  '[tabindex], [contenteditable=""], [contenteditable="true"]';

/**
 * Short human-readable description of an element for tool results.
 * @param {Element} el
 * @returns {string|null}
 */
function describeClickTarget(el) {
  if (!el || !el.tagName) return null;
  let desc = el.tagName.toLowerCase();
  if (el.id) desc += `#${el.id}`;
  const cls = typeof el.className === 'string' ? el.className.trim() : '';
  if (cls) desc += '.' + cls.split(/\s+/).slice(0, 3).join('.');
  return desc;
}

/**
 * Resolve on the next animation frame, or after timeoutMs if no frame comes.
 *
 * Firefox does not run requestAnimationFrame callbacks in a tab or window the
 * compositor is not painting (background tab, minimised window, another
 * workspace). An unbounded rAF wait would hang until the command timeout, so
 * every frame wait is bounded by a setTimeout fallback.
 *
 * @param {number} timeoutMs - Upper bound on the wait
 * @returns {Promise<void>}
 */
function nextFrame(timeoutMs = 100) {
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
      } catch (_) {
        // The timer fallback settles the promise.
      }
    }
  });
}

/**
 * Wait until the element stops moving, e.g. after a smooth scroll or an
 * animated layout shift. Measuring mid-scroll aims the click at a stale point.
 *
 * @param {Element} element
 * @param {number} maxFrames - Upper bound (~1s at 60 fps)
 * @param {number} frameTimeoutMs - Upper bound on a single frame wait
 * @returns {Promise<void>}
 */
async function waitForStableRect(element, maxFrames = 60, frameTimeoutMs = 100) {
  let prev = null;
  let stableFrames = 0;
  for (let i = 0; i < maxFrames; i++) {
    await nextFrame(frameTimeoutMs);
    const r = element.getBoundingClientRect();
    if (prev && r.top === prev.top && r.left === prev.left) {
      if (++stableFrames >= 2) return;
    } else {
      stableFrames = 0;
    }
    prev = r;
  }
}

/**
 * Work out the viewport point, real hit target and overlay info for an element.
 * @param {Element} element
 * @returns {{x:number,y:number,target:Element,obscuredBy:string|null,view:Window}}
 */
function resolvePointerTarget(element) {
  const view = element.ownerDocument?.defaultView || window;
  const rect = element.getBoundingClientRect();
  const x = Math.min(
    Math.max(rect.left + rect.width / 2, 0),
    Math.max((view.innerWidth || 0) - 1, 0)
  );
  const y = Math.min(
    Math.max(rect.top + rect.height / 2, 0),
    Math.max((view.innerHeight || 0) - 1, 0)
  );

  // A real mouse hits the topmost element at that point. When it is the
  // element or a descendant, target it so event.target matches a real click.
  // When something else covers the element, still target the requested
  // element (expressing caller intent) and report what was on top.
  const doc = element.ownerDocument;
  const hit = doc && typeof doc.elementFromPoint === 'function'
    ? doc.elementFromPoint(x, y)
    : null;
  const hitInside = hit && (hit === element || (typeof element.contains === 'function' && element.contains(hit)));
  const target = hitInside ? hit : element;
  const obscuredBy = hit && !hitInside ? describeClickTarget(hit) : null;

  return { x, y, target, obscuredBy, view };
}

/**
 * Build event initialisers shared by pointer and mouse events.
 */
function pointerEventInit(view, x, y, extra = {}) {
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    view,
    clientX: x,
    clientY: y,
    screenX: x + (view.mozInnerScreenX ?? view.screenX ?? 0),
    screenY: y + (view.mozInnerScreenY ?? view.screenY ?? 0),
    button: 0,
    buttons: 0,
    detail: 0,
    ...extra,
  };
}

const POINTER_FLAGS = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };

/**
 * Dispatch a full pointer/mouse click sequence on an element.
 *
 * Sequence: pointerover, pointerenter, mouseover, mouseenter, pointermove,
 * mousemove, pointerdown, mousedown, focus, pointerup, mouseup, click.
 *
 * @param {Element} element - Element selected by the caller
 * @returns {object} { method, trusted, x, y, target, obscuredBy, defaultPrevented }
 */
function dispatchPointerClick(element) {
  const rect = element.getBoundingClientRect();

  // Nothing to aim at (display:none, zero-size). Keep the old behaviour.
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    if (typeof element.click === 'function') element.click();
    return {
      method: 'element.click',
      reason: 'zero-size',
      trusted: false,
      x: null,
      y: null,
      target: describeClickTarget(element),
      obscuredBy: null,
      defaultPrevented: false,
    };
  }

  const { x, y, target, obscuredBy, view } = resolvePointerTarget(element);
  const base = pointerEventInit(view, x, y);
  const pointer = POINTER_FLAGS;

  // dispatchEvent() returns false when a listener called preventDefault().
  const firePointer = (type, extra = {}) =>
    target.dispatchEvent(new PointerEvent(type, { ...base, ...pointer, ...extra }));
  const fireMouse = (type, extra = {}) =>
    target.dispatchEvent(new MouseEvent(type, { ...base, ...extra }));
  const noBubble = { bubbles: false, cancelable: false };

  // Hover / move
  firePointer('pointerover');
  firePointer('pointerenter', noBubble);
  fireMouse('mouseover');
  fireMouse('mouseenter', noBubble);
  firePointer('pointermove');
  fireMouse('mousemove');

  // Press. A cancelled pointerdown suppresses the compatibility mouse events
  // (Pointer Events spec), but pointerup and click still happen.
  const down = { buttons: 1, pressure: 0.5 };
  const pointerDownOk = firePointer('pointerdown', down);
  let mouseDownOk = true;
  if (pointerDownOk) {
    mouseDownOk = fireMouse('mousedown', { ...down, detail: 1 });
  }

  // Default action of mousedown: focus the closest focusable ancestor.
  // Only a cancelled mousedown prevents it; cancelling pointerdown alone does
  // not (same as browsers).
  if (mouseDownOk) {
    const focusable = typeof target.closest === 'function'
      ? target.closest(POINTER_CLICK_FOCUSABLE)
      : null;
    if (focusable && typeof focusable.focus === 'function') {
      focusable.focus({ preventScroll: true });
    }
  }

  // Release
  firePointer('pointerup', { pressure: 0 });
  if (pointerDownOk) {
    fireMouse('mouseup', { detail: 1 });
  }
  const clickOk = fireMouse('click', { detail: 1 });

  return {
    method: 'pointer-sequence',
    trusted: false,
    x: Math.round(x),
    y: Math.round(y),
    target: describeClickTarget(target),
    obscuredBy,
    defaultPrevented: !clickOk,
  };
}

/**
 * Dispatch the hover half of the pointer/mouse sequence on an element.
 * Useful for menus, tooltips and hover-triggered controls.
 *
 * @param {Element} element
 * @returns {object} { method, trusted, x, y, target, obscuredBy, defaultPrevented }
 */
function dispatchHover(element) {
  const rect = element.getBoundingClientRect();

  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return {
      method: 'element-hover',
      reason: 'zero-size',
      trusted: false,
      x: null,
      y: null,
      target: describeClickTarget(element),
      obscuredBy: null,
      defaultPrevented: false,
    };
  }

  const { x, y, target, obscuredBy, view } = resolvePointerTarget(element);
  const base = pointerEventInit(view, x, y);
  const pointer = POINTER_FLAGS;

  const firePointer = (type, extra = {}) =>
    target.dispatchEvent(new PointerEvent(type, { ...base, ...pointer, ...extra }));
  const fireMouse = (type, extra = {}) =>
    target.dispatchEvent(new MouseEvent(type, { ...base, ...extra }));
  const noBubble = { bubbles: false, cancelable: false };

  // pointer/mouse over → enter → move sequence
  firePointer('pointerover');
  firePointer('pointerenter', noBubble);
  fireMouse('mouseover');
  fireMouse('mouseenter', noBubble);
  firePointer('pointermove');
  const moveOk = fireMouse('mousemove');

  return {
    method: 'pointer-hover',
    trusted: false,
    x: Math.round(x),
    y: Math.round(y),
    target: describeClickTarget(target),
    obscuredBy,
    defaultPrevented: !moveOk,
  };
}
