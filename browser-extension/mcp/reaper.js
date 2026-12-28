/**
 * Idle-agent reaper (backstop for orphaned tabs / disconnected sessions).
 *
 * Tracks agent heartbeats and expires agents silent longer than timeoutMs.
 * timeoutMs === 0 disables the reaper.
 */

export const DEFAULT_AGENT_TIMEOUT_MS = 600000; // 10 minutes
export const CLEANUP_INTERVAL_MS = 60000;

export function resolveAgentTimeout(env = process.env) {
  const raw = Number(env.CLAUDEZILLA_AGENT_TIMEOUT_MS);
  if (raw === 0) return { disabled: true, timeoutMs: 0 };
  if (Number.isFinite(raw) && raw > 0) return { disabled: false, timeoutMs: raw };
  return { disabled: false, timeoutMs: DEFAULT_AGENT_TIMEOUT_MS };
}

/**
 * @param {object} options
 * @param {number} [options.timeoutMs=600000]
 * @param {boolean} [options.disabled] - also inferred from timeoutMs === 0
 * @param {(agentId:string, idleMs:number)=>Promise<unknown>|unknown} [options.onExpire]
 * @param {(agentId:string, idleMs:number)=>Promise<unknown>|unknown} [options.onCleanup]
 */
export function createAgentReaper({
  timeoutMs = DEFAULT_AGENT_TIMEOUT_MS,
  disabled = false,
  onExpire,
  onCleanup,
  now = () => Date.now(),
  intervalMs,
  log = (message) => console.error(message),
} = {}) {
  const effectiveTimeout = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_AGENT_TIMEOUT_MS;
  const isDisabled = disabled || effectiveTimeout === 0;
  const sweepIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0
    ? intervalMs
    : Math.min(CLEANUP_INTERVAL_MS, Math.max(10, effectiveTimeout || CLEANUP_INTERVAL_MS));
  const heartbeat = new Map(); // agentId -> lastSeen
  const callback = onExpire || onCleanup;

  function touch(agentId) {
    if (!agentId || agentId === 'unknown') return;
    heartbeat.set(agentId, now());
  }

  function forget(agentId) {
    heartbeat.delete(agentId);
  }

  async function sweep() {
    if (isDisabled) return [];
    const timestamp = now();
    const expired = [];
    for (const [agentId, lastSeen] of heartbeat.entries()) {
      const idleMs = timestamp - lastSeen;
      if (idleMs >= effectiveTimeout) expired.push({ agentId, idleMs });
    }

    const reaped = [];
    for (const { agentId, idleMs } of expired) {
      const previousHeartbeat = heartbeat.get(agentId);
      try {
        if (typeof callback === 'function') await callback(agentId, idleMs);
        // If the callback refreshed the heartbeat (e.g. active handoff),
        // keep the agent alive instead of reaping it.
        if (heartbeat.get(agentId) !== previousHeartbeat) continue;
        heartbeat.delete(agentId);
        reaped.push(agentId);
      } catch (error) {
        log(`[reaper] cleanup failed for ${agentId}: ${error?.message || error}`);
      }
    }
    return reaped;
  }

  function active(agentId) {
    return heartbeat.has(agentId);
  }

  let intervalId = null;

  function start() {
    if (isDisabled || intervalId) return intervalId;
    intervalId = setInterval(() => {
      sweep().catch((error) => log(`[reaper] sweep error: ${error?.message || error}`));
    }, sweepIntervalMs);
    intervalId.unref?.();
    return intervalId;
  }

  function stop() {
    if (!intervalId) return;
    clearInterval(intervalId);
    intervalId = null;
  }

  return {
    touch,
    forget,
    sweep,
    active,
    start,
    stop,
    heartbeats: heartbeat,
    get timeoutMs() {
      return effectiveTimeout;
    },
    get disabled() {
      return isDisabled;
    },
  };
}

export default { createAgentReaper, resolveAgentTimeout };
