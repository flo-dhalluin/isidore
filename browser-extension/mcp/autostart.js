/**
 * Optional on-demand browser start.
 *
 * When CLAUDEZILLA_AUTOSTART_CMD is configured and the host socket probe
 * fails, the argv vector is spawned detached with shell:false and left to run
 * in the background. We immediately poll the host socket until it accepts
 * connections (or waitMs expires), while watching for an early non-zero exit
 * from the launcher. Concurrent ensureStarted calls share one launch, and
 * failed launches obey a retry cooldown.
 *
 * Listing MCP tools (tools/list) must never call ensureStarted().
 */

import { spawn } from 'node:child_process';
import { connect } from 'node:net';

export const DEFAULT_AUTOSTART_WAIT_MS = 45000;
export const DEFAULT_LAUNCH_TIMEOUT_MS = 20000;
export const DEFAULT_RETRY_COOLDOWN_MS = 60000;
const PROBE_INTERVAL_MS = 500;
const PROBE_TIMEOUT_MS = 1000;

/**
 * Parse CLAUDEZILLA_AUTOSTART_CMD into an argv vector.
 * Accepts a JSON array of strings or a plain whitespace-separated string.
 * Never invokes a shell.
 * @param {string|undefined} value
 * @returns {string[]|null}
 */
export function parseAutostartArgv(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`CLAUDEZILLA_AUTOSTART_CMD is not valid JSON: ${error.message}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((part) => typeof part !== 'string' || !part)) {
      throw new Error('CLAUDEZILLA_AUTOSTART_CMD must be a non-empty JSON array of strings');
    }
    return parsed;
  }

  const argv = trimmed.split(/\s+/).filter(Boolean);
  return argv.length ? argv : null;
}

// Original claudezilla name, kept for compatibility.
export const parseAutostartCommand = parseAutostartArgv;

/**
 * Probe a Unix socket / named pipe by attempting a connection.
 * @param {string} socketPath
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<boolean>}
 */
export function probeHostSocket(socketPath, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (up) => {
      if (settled) return;
      settled = true;
      resolve(up);
    };
    let socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref?.();
    socket.on('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      finish(true);
    });
    socket.on('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

export function withAutostartDetail(err, startError) {
  if (!startError) return err;
  err.message = `${err.message}\n\n${startError.message}`;
  return err;
}

/**
 * Create the autostart controller.
 *
 * @param {object} options
 * @param {string} options.socketPath
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {Function} [options.spawnFn] - injectable child_process.spawn
 * @param {(socketPath:string)=>Promise<boolean>} [options.probeFn]
 * @param {(socketPath:string)=>Promise<boolean>} [options.probe]
 */
export function createAutostart({
  socketPath,
  env = process.env,
  spawnFn = spawn,
  probeFn,
  probe,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (message) => console.error(message),
} = {}) {
  const configured = env.CLAUDEZILLA_AUTOSTART_CMD || '';
  const waitMs = Number(env.CLAUDEZILLA_AUTOSTART_WAIT_MS) > 0
    ? Number(env.CLAUDEZILLA_AUTOSTART_WAIT_MS)
    : DEFAULT_AUTOSTART_WAIT_MS;
  const launchTimeoutMs = Number(env.CLAUDEZILLA_AUTOSTART_LAUNCH_TIMEOUT_MS) > 0
    ? Number(env.CLAUDEZILLA_AUTOSTART_LAUNCH_TIMEOUT_MS)
    : DEFAULT_LAUNCH_TIMEOUT_MS;
  const cooldownMs = env.CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS !== undefined
    && Number(env.CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS) >= 0
    ? Number(env.CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS)
    : DEFAULT_RETRY_COOLDOWN_MS;

  const probeSocket = probeFn || probe || ((path) => probeHostSocket(path));

  let hostUp = null; // null unknown, true reachable, false known down
  let launchPromise = null;
  let lastFailureAt = 0;
  let lastError = null;
  let launchCount = 0;

  function isConfigured() {
    return Boolean(configured && configured.trim());
  }

  function markHostDown() {
    hostUp = false;
  }

  async function launch() {
    const argv = parseAutostartArgv(configured);
    if (!argv) throw new Error('CLAUDEZILLA_AUTOSTART_CMD is not set');
    launchCount += 1;
    log(`[autostart] No host at ${socketPath}; starting browser: ${argv.join(' ')}`);

    let child;
    let earlyExit = null;
    let childError = null;
    try {
      child = spawnFn(argv[0], argv.slice(1), {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      });
      child?.unref?.();
      if (child && typeof child.on === 'function') {
        child.on('error', (error) => {
          childError = error;
        });
        child.on('exit', (code, signal) => {
          if (code !== 0 && code !== null) {
            earlyExit = { code, signal };
          } else if (signal && !code) {
            earlyExit = { code: 1, signal };
          }
        });
      }
    } catch (error) {
      lastFailureAt = now();
      lastError = new Error(`Autostart command could not be run: ${error.message}`);
      throw lastError;
    }

    const deadline = now() + waitMs;
    while (true) {
      if (childError) {
        lastFailureAt = now();
        lastError = new Error(`Autostart command failed to start: ${childError.message || childError}`);
        throw lastError;
      }
      if (earlyExit) {
        lastFailureAt = now();
        lastError = new Error(
          `Autostart command exited early with code ${earlyExit.code}` +
          (earlyExit.signal ? ` (signal ${earlyExit.signal})` : ''),
        );
        throw lastError;
      }
      if (await probeSocket(socketPath)) {
        hostUp = true;
        lastError = null;
        return;
      }
      if (now() >= deadline) break;
      await sleep(PROBE_INTERVAL_MS);
    }
    lastFailureAt = now();
    lastError = new Error(`Browser did not come up within ${waitMs} ms`);
    throw lastError;
  }

  /**
   * Ensure the browser/host is running, launching it if needed.
   * @returns {Promise<{started:boolean, reason:string, error?:Error, stderr?:string}>}
   */
  async function ensureStarted() {
    if (!isConfigured()) return { started: false, reason: 'not-configured' };
    if (hostUp === true) return { started: false, reason: 'already-running' };

    // Probe unless we already know the host is reachable. This also catches
    // a browser started manually after an earlier failure.
    if (await probeSocket(socketPath)) {
      hostUp = true;
      return { started: false, reason: 'already-running' };
    }
    hostUp = false;

    if (launchPromise) {
      try {
        await launchPromise;
      } catch (error) {
        return { started: false, reason: 'launch-failed', error, stderr: error?.message };
      }
      return { started: true, reason: 'joined-launch' };
    }

    if (lastFailureAt && now() - lastFailureAt < cooldownMs) {
      return {
        started: false,
        reason: 'cooldown',
        error: new Error('Autostart skipped: the previous start failed and the retry cooldown has not elapsed.'),
      };
    }

    launchPromise = launch().finally(() => {
      launchPromise = null;
    });
    try {
      await launchPromise;
    } catch (error) {
      return { started: false, reason: 'launch-failed', error, stderr: error.message };
    }
    return { started: true, reason: 'launched' };
  }

  function state() {
    return {
      configured: isConfigured(),
      hostUp,
      launching: Boolean(launchPromise),
      lastFailureAt,
      cooldownMs,
      waitMs,
      launchTimeoutMs,
      launchCount,
      lastError: lastError ? lastError.message : null,
    };
  }

  return { ensureStarted, markHostDown, isConfigured, isRunning: () => hostUp === true, state };
}

export default { createAutostart, parseAutostartArgv, probeHostSocket };
