/**
 * Human handoff / watch / agent mode coordination.
 *
 * Modes:
 *   agent   - extension drives the browser, VNC is view-only.
 *   watch   - same as agent, but a human is watching; trusted human input
 *             auto-pauses agent mutating tools until idle or explicit end.
 *   handoff - human controls the browser; agent mutating tools are locked,
 *             VNC is interactive, and refs from before handoff are invalid.
 *
 * The agent can never switch itself into "handoff" via setMode(); only
 * startHandoff() (called by browser_handoff or the authenticated control
 * endpoint) enters that mode.
 */

import { randomUUID } from 'node:crypto';

export const REF_USING_MUTATING_TOOLS = new Set([
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_hover',
]);

export const MUTATING_TOOLS = new Set([
  'browser_navigate',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_hover',
  'browser_press_key',
  'browser_tabs',
  'browser_reset',
  'browser_evaluate',
]);

export const READ_ONLY_TOOLS = new Set([
  'browser_snapshot',
  'browser_get_text',
  'browser_screenshot',
  'browser_wait_for',
]);

export const RESNAPSHOT_ERROR = 'Pre-handoff element refs are invalid; call browser_snapshot before continuing';
export const LOCKED_ERROR = 'Browser is paused for human control; wait for handoff/takeover to finish';

export const DEFAULT_IDLE_RESUME_MS = 10000;
export const DEFAULT_HANDOFF_TIMEOUT_MS = 120000;

export class HandoffManager {
  /**
   * @param {object} [opts]
   * @param {object} [opts.vnc] - x11vnc controller (setInteractive(bool))
   * @param {() => number} [opts.now]
   * @param {number} [opts.idleResumeMs]
   * @param {number} [opts.handoffTimeoutMs]
   * @param {(fn: Function, ms: number) => any} [opts.setTimer]
   * @param {(timer: any) => void} [opts.clearTimer]
   * @param {(message: string) => void} [opts.log]
   */
  constructor({
    vnc,
    now = () => Date.now(),
    idleResumeMs = DEFAULT_IDLE_RESUME_MS,
    handoffTimeoutMs = DEFAULT_HANDOFF_TIMEOUT_MS,
    setTimer = (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimer = (timer) => clearTimeout(timer),
    log = () => {},
  } = {}) {
    this.vnc = vnc || {
      async setInteractive() {},
      async setViewOnly() {},
      viewOnly: true,
    };
    this.now = now;
    this.idleResumeMs = Number.isFinite(idleResumeMs) ? idleResumeMs : DEFAULT_IDLE_RESUME_MS;
    this.defaultHandoffTimeoutMs = Number.isFinite(handoffTimeoutMs)
      ? handoffTimeoutMs
      : DEFAULT_HANDOFF_TIMEOUT_MS;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.log = log;

    this.mode = 'agent';
    this.takeoverPaused = false;
    this.requiresResnapshot = new Map(); // agentId -> boolean
    this.agents = new Map(); // agentId -> { lastActiveAt }
    this.watchers = new Set();
    this.audit = [];
    this.activeHandoff = null;
    this.takeoverTimer = null;
    this.handoffTimer = null;
    this.lastTrustedInput = null;
    this._waiters = [];
    this._previousMode = 'agent';
    this._transitionLock = Promise.resolve();
    this._startingHandoff = false;
  }

  /**
   * Serialize handoff start/end transitions so concurrent callers cannot race
   * across the async VNC setInteractive() calls.
   */
  _withTransition(fn) {
    const run = this._transitionLock.then(fn, fn);
    this._transitionLock = run.then(() => {}, () => {});
    return run;
  }

  /** Register/track an agent as active. */
  touchAgent(agentId) {
    if (!agentId || agentId === 'unknown') return;
    this.agents.set(agentId, { lastActiveAt: this.now() });
  }

  // Compatibility aliases.
  registerAgent(agentId) {
    return this.touchAgent(agentId);
  }

  setActiveAgents(agentIds = []) {
    for (const id of agentIds) this.touchAgent(id);
  }

  addWatcher(id = 'default') {
    this.watchers.add(id);
    return this.watchers.size;
  }

  removeWatcher(id = 'default') {
    this.watchers.delete(id);
    return this.watchers.size;
  }

  _markAllRequiresResnapshot() {
    for (const agentId of this.agents.keys()) {
      this.requiresResnapshot.set(agentId, true);
    }
    // If no agent was registered yet, remember for the next agent that acts.
    if (this.agents.size === 0) this._pendingResnapshot = true;
  }

  markRequiresResnapshot(agentId) {
    if (agentId) {
      this.touchAgent(agentId);
      this.requiresResnapshot.set(agentId, true);
    } else {
      this._markAllRequiresResnapshot();
    }
  }

  /** Clear the re-snapshot requirement after a successful browser_snapshot. */
  clearRequiresResnapshot(agentId) {
    if (!agentId) return;
    this.requiresResnapshot.set(agentId, false);
    this._pendingResnapshot = false;
  }

  // Compatibility aliases.
  recordSnapshot(agentId) {
    return this.clearRequiresResnapshot(agentId);
  }

  markSnapshotSucceeded(agentId) {
    return this.clearRequiresResnapshot(agentId);
  }

  needsResnapshot(agentId) {
    return this.requiresResnapshot.get(agentId) === true;
  }

  requiresResnapshotFor(agentId) {
    return this.needsResnapshot(agentId);
  }

  /**
   * Assert that a tool may run for the given agent.
   * Throws exact, user-facing errors for lock and stale-ref conditions.
   */
  assertToolAllowed(toolName, agentId, args) {
    // Accept either argument order for callers that prefer (agentId, tool).
    if (typeof toolName === 'string' && !toolName.startsWith('browser_') && String(agentId).startsWith('browser_')) {
      [toolName, agentId] = [agentId, toolName];
    }
    if (agentId) this.touchAgent(agentId);
    if (this._pendingResnapshot && agentId) {
      this.requiresResnapshot.set(agentId, true);
      this._pendingResnapshot = false;
    }

    const hasRefArg = args && typeof args === 'object' &&
      typeof args.ref === 'string' && args.ref.trim().length > 0;
    const isMutating = MUTATING_TOOLS.has(toolName);
    const usesRef = REF_USING_MUTATING_TOOLS.has(toolName) || hasRefArg;
    if (!isMutating && !usesRef) return true;

    if (isMutating && (this.mode === 'handoff' || this.takeoverPaused === true)) {
      throw new Error(LOCKED_ERROR);
    }

    if (usesRef && agentId && this.needsResnapshot(agentId)) {
      throw new Error(RESNAPSHOT_ERROR);
    }
    return true;
  }

  // Common aliases used by callers/tests.
  assertCanRunTool(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  checkToolAllowed(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  validateToolCall(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  assertToolCallAllowed(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  assertTool(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  assertMutatingAllowed(agentId, toolName, args) {
    return this.assertToolAllowed(toolName, agentId, args);
  }

  canUseTool(agentId, toolName, args) {
    try {
      this.assertToolAllowed(toolName, agentId, args);
      return true;
    } catch {
      return false;
    }
  }

  toolAllowed(agentId, toolName, args) {
    return this.canUseTool(agentId, toolName, args);
  }

  /** Switch between agent and watch modes. Handoff requires startHandoff(). */
  setMode(mode, { agentId } = {}) {
    if (mode !== 'agent' && mode !== 'watch') {
      if (mode === 'handoff') {
        throw new Error('handoff mode can only be entered via startHandoff() (human control)');
      }
      throw new Error(`invalid mode: ${String(mode)}`);
    }
    if (this.mode === 'handoff') {
      throw new Error('cannot change mode while a handoff is active; call endHandoff first');
    }
    if (agentId) this.touchAgent(agentId);
    this.mode = mode;
    if (mode === 'agent') {
      const hadTakeover = this.takeoverPaused;
      this._clearTakeoverTimer();
      this.takeoverPaused = false;
      if (hadTakeover) this._markAllRequiresResnapshot();
    }
    const targetViewOnly = true;
    try {
      const result = this.vnc.setInteractive?.(false);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
    this.log(`[handoff] mode -> ${mode} (viewonly:${targetViewOnly ? 1 : 0})`);
    return this.getStatus();
  }

  /**
   * Begin a human handoff. Called by browser_handoff or authenticated human
   * control; switches VNC interactive and locks agent mutating tools.
   */
  startHandoff({
    agentId,
    reason = '',
    instructions = '',
    timeoutMs = this.defaultHandoffTimeoutMs,
    beforeScreenshot = null,
    initiatedBy = 'agent',
  } = {}) {
    if (this._startingHandoff) {
      const rejected = Promise.reject(new Error('a handoff is already active'));
      // Mark handled internally so callers that attach assert.rejects slightly
      // later do not trigger an unhandledRejection warning.
      rejected.catch(() => {});
      return rejected;
    }
    this._startingHandoff = true;
    return this._withTransition(async () => {
        if (this.mode === 'handoff' || this.activeHandoff) {
          throw new Error('a handoff is already active');
        }
        if (agentId) this.touchAgent(agentId);

        if (typeof this.vnc.setInteractive === 'function') {
          try {
            await this.vnc.setInteractive(true);
          } catch (error) {
            // Revert VNC best-effort; manager state was not mutated yet.
            try {
              if (typeof this.vnc.setInteractive === 'function') {
                await this.vnc.setInteractive(false);
              }
            } catch (_) { /* ignore revert failure */ }
            this.log(`[handoff] failed to enable interactive VNC: ${error?.message || error}`);
            throw error;
          }
        }

        // Only enter handoff mode once interactive VNC has been activated.
        const previousMode = this.mode === 'watch' || this.watchers.size > 0 ? 'watch' : 'agent';
        const startedAt = this.now();
        const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
          ? timeoutMs
          : this.defaultHandoffTimeoutMs;

        let resolveEnded;
        const endedPromise = new Promise((resolve) => { resolveEnded = resolve; });
        const record = {
          id: `handoff_${randomUUID()}`,
          agentId: agentId || null,
          startedAt,
          reason,
          instructions,
          timeoutMs: effectiveTimeoutMs,
          initiatedBy,
          beforeScreenshot: beforeScreenshot ?? null,
          hasBeforeScreenshot: Boolean(beforeScreenshot),
          promise: endedPromise,
          _resolveEnded: resolveEnded,
        };

        this._previousMode = previousMode;
        this.mode = 'handoff';
        this._clearTakeoverTimer();
        this.takeoverPaused = false;
        this.activeHandoff = record;
        this.currentHandoff = record;

        if (effectiveTimeoutMs > 0) {
          this.handoffTimer = this.setTimer(() => {
            if (this.activeHandoff && this.activeHandoff.id === record.id) {
              this.endHandoff({ completed: false, reason: 'timeout' }).catch((err) => {
                this.log(`[handoff] timeout end failed: ${err?.message || err}`);
              });
            }
          }, effectiveTimeoutMs);
        }

        this.log(`[handoff] started ${record.id} (${initiatedBy}) reason=${reason}`);
        return record;
      }).finally(() => {
        this._startingHandoff = false;
      });
  }

  /**
   * End the active handoff, restore VNC view-only, mark all agents as needing
   * a fresh snapshot, append the audit row, and resolve any waiters.
   */
  async endHandoff({
    completed = true,
    url,
    title,
    afterScreenshot = null,
    reason,
  } = {}) {
    return this._withTransition(async () => {
      const active = this.activeHandoff;
      if (!active) {
        throw new Error('no active handoff to end');
      }
      if (this.handoffTimer) {
        this.clearTimer(this.handoffTimer);
        this.handoffTimer = null;
      }
      const endedAt = this.now();
      // Return to watch when watchers were present before the handoff.
      const nextMode = this._previousMode === 'watch' || this.watchers.size > 0 ? 'watch' : 'agent';
      let auditEntry;
      let result;

      try {
        if (typeof this.vnc.setInteractive === 'function') {
          await this.vnc.setInteractive(false);
        }
      } finally {
        this.activeHandoff = null;
        this.currentHandoff = null;
        this.mode = nextMode;

        this._markAllRequiresResnapshot();

        auditEntry = {
          id: active.id,
          startedAt: active.startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - active.startedAt),
          reason: active.reason,
          completed: Boolean(completed),
          url: url ?? null,
          title: title ?? null,
          hasBeforeScreenshot: Boolean(active.beforeScreenshot),
          hasAfterScreenshot: Boolean(afterScreenshot),
        };
        if (reason !== undefined) {
          // Keep the exact required fields above and expose the end reason too.
          auditEntry.endReason = reason;
        }
        this.audit.push(auditEntry);

        result = {
          ...auditEntry,
          endReason: reason ?? null,
        };

        this.lastEnded = { id: active.id, result };
        if (typeof active._resolveEnded === 'function') active._resolveEnded(result);
        const waiters = this._waiters.splice(0);
        for (const resolve of waiters) resolve(result);

        this.log(`[handoff] ended ${active.id} completed=${Boolean(completed)} mode=${nextMode}`);
      }

      return { ...result, auditEntry, mode: nextMode };
    });
  }

  /** Wait for the active handoff (or the next handoff) to end. */
  waitForHandoffEnd(handoffId) {
    if (this.activeHandoff && (!handoffId || this.activeHandoff.id === handoffId)) {
      if (this.activeHandoff.promise) return this.activeHandoff.promise;
      return new Promise((resolve) => {
        this._waiters.push(resolve);
      });
    }
    if (this.lastEnded && (!handoffId || this.lastEnded.id === handoffId)) {
      return Promise.resolve(this.lastEnded.result);
    }
    return Promise.resolve(null);
  }

  /**
   * Trusted human input observed in Watch mode: pause agent input and reset
   * the idle timer. After idleResumeMs without further input, automatically
   * clear the pause and require all agents to re-snapshot.
   */
  recordTrustedInput({ count = 1, lastAt = this.now(), lastType = 'input' } = {}) {
    this.lastTrustedInput = { count, lastAt, lastType };
    if (this.mode !== 'watch') {
      return { paused: this.takeoverPaused, mode: this.mode };
    }
    this.takeoverPaused = true;
    this._clearTakeoverTimer();

    if (this.idleResumeMs > 0) {
      this.takeoverTimer = this.setTimer(() => {
        this.takeoverTimer = null;
        if (this.mode !== 'watch' || !this.takeoverPaused) return;
        this.takeoverPaused = false;
        this._markAllRequiresResnapshot();
        this.log('[handoff] trusted input idle; resuming agent (re-snapshot required)');
      }, this.idleResumeMs);
    }
    return { paused: true, mode: this.mode };
  }

  /** Explicitly end a Watch-mode takeover. */
  endTakeover() {
    this._clearTakeoverTimer();
    if (this.mode === 'watch' && this.takeoverPaused) {
      this.takeoverPaused = false;
      this._markAllRequiresResnapshot();
    }
    return this.getStatus();
  }

  _clearTakeoverTimer() {
    if (this.takeoverTimer) {
      this.clearTimer(this.takeoverTimer);
      this.takeoverTimer = null;
    }
  }

  getStatus() {
    const requires = {};
    for (const [agentId, needed] of this.requiresResnapshot.entries()) {
      if (needed) requires[agentId] = true;
    }
    return {
      mode: this.mode,
      takeoverPaused: this.takeoverPaused,
      activeHandoff: this.activeHandoff
        ? {
            id: this.activeHandoff.id,
            startedAt: this.activeHandoff.startedAt,
            reason: this.activeHandoff.reason,
            instructions: this.activeHandoff.instructions,
            agentId: this.activeHandoff.agentId,
            timeoutMs: this.activeHandoff.timeoutMs,
          }
        : null,
      requiresResnapshot: Object.keys(requires),
      agents: [...this.agents.keys()],
      watchers: [...this.watchers],
      audit: this.audit,
      lastTrustedInput: this.lastTrustedInput,
      viewOnly: this.vnc.viewOnly ?? true,
    };
  }

  /** Clean up timers on server shutdown. */
  close() {
    this._clearTakeoverTimer();
    if (this.handoffTimer) {
      this.clearTimer(this.handoffTimer);
      this.handoffTimer = null;
    }
  }
}

export default HandoffManager;
