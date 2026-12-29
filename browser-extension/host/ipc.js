/**
 * IPC paths and security helpers for the native messaging host/CLI.
 *
 * Supports a per-instance IPC directory via CLAUDEZILLA_IPC_DIR so multiple
 * browser instances can run side by side. Paths are validated against NUL
 * bytes and traversal, and the directory is tightened to 0700.
 */

import { platform, tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { existsSync, unlinkSync, chmodSync, mkdirSync } from 'node:fs';

const IS_WINDOWS = platform() === 'win32';

export const DEFAULT_COMMAND_TIMEOUT_MS = 150000;
export const MIN_COMMAND_TIMEOUT_MS = 5000;
export const MAX_COMMAND_TIMEOUT_MS = 300000;
export const SOCKET_TIMEOUT_GRACE_MS = 5000;

/**
 * Resolve the per-command timeout from params._timeout (5s-300s range).
 * @param {object} [params]
 * @returns {number}
 */
export function commandTimeoutMs(params) {
  const requested = params && params._timeout;
  return (typeof requested === 'number' &&
    requested >= MIN_COMMAND_TIMEOUT_MS &&
    requested <= MAX_COMMAND_TIMEOUT_MS)
    ? requested
    : DEFAULT_COMMAND_TIMEOUT_MS;
}

/**
 * Socket idle timeout, a backstop above the per-request timeout.
 * @param {object} [params]
 * @returns {number}
 */
export function socketTimeoutMs(params) {
  return commandTimeoutMs(params) + SOCKET_TIMEOUT_GRACE_MS;
}

/**
 * Whether this host may run quitBrowser. The opt-in is read from the host's
 * own environment (inherited from Firefox), never from the socket client.
 *
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
export function quitBrowserAllowed(env = process.env) {
  return !!env && env.CLAUDEZILLA_ALLOW_QUIT === '1';
}

/**
 * Whether JavaScript evaluation is allowed. This is an explicit opt-in read
 * from the host's own environment (inherited from Firefox), never from the
 * socket client or extension settings.
 *
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
export function jsEvalAllowed(env = process.env) {
  return !!env && env.BROWSER_MCP_ALLOW_JS === '1';
}

/**
 * Whether navigation to private/loopback addresses should be allowed inside
 * the browser (for tests/local development). Never inferred from page input.
 *
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
export function allowPrivateNavigation(env = process.env) {
  return !!env && env.BROWSER_MCP_ALLOW_PRIVATE === '1';
}

/**
 * Validate a filesystem path: non-empty string, no NUL bytes, no `..`
 * traversal segments/substrings, and no UNC network paths on Windows.
 *
 * @param {string} path
 * @param {string} [context='path']
 * @returns {boolean}
 */
export function validatePath(path, context = 'path') {
  if (!path || typeof path !== 'string') {
    throw new Error(`${context} is empty or invalid`);
  }
  if (path.includes('\0')) {
    throw new Error(`${context} contains null byte`);
  }
  if (path.includes('..')) {
    throw new Error(`${context} contains path traversal`);
  }
  if (IS_WINDOWS && path.startsWith('\\\\') && !path.startsWith('\\\\.\\pipe\\')) {
    throw new Error(`${context} is a UNC network path`);
  }
  return true;
}

function tightenDirectory(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!IS_WINDOWS) {
    try {
      chmodSync(dir, 0o700);
    } catch (_) {
      // Best effort; the directory may live on a filesystem without chmod.
    }
  }
  return dir;
}

/**
 * Resolve (and create) the IPC directory.
 *
 * Honors CLAUDEZILLA_IPC_DIR from `env`; invalid values (NUL bytes, path
 * traversal, non-string) are rejected with an error. Permissions are tightened
 * to 0700.
 *
 * @param {object} [env=process.env]
 * @returns {string}
 */
export function getIpcDir(env = process.env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const configured = source.CLAUDEZILLA_IPC_DIR;

  if (configured !== undefined && configured !== null && configured !== '') {
    validatePath(configured, 'CLAUDEZILLA_IPC_DIR');
    return tightenDirectory(configured);
  }

  if (IS_WINDOWS) {
    const localAppData = source.LOCALAPPDATA || join(source.USERPROFILE || '', 'AppData', 'Local');
    return tightenDirectory(join(localAppData, 'claudezilla'));
  }

  // Prefer XDG_RUNTIME_DIR when available (already per-user, secure).
  if (source.XDG_RUNTIME_DIR) {
    try {
      validatePath(source.XDG_RUNTIME_DIR, 'XDG_RUNTIME_DIR');
      if (existsSync(source.XDG_RUNTIME_DIR)) return tightenDirectory(source.XDG_RUNTIME_DIR);
    } catch (_) {
      // Ignore invalid XDG_RUNTIME_DIR and use the home fallback.
    }
  }

  const home = source.HOME || homedir();
  if (home) {
    const dir = join(home, '.claudezilla');
    try {
      validatePath(dir, 'home fallback dir');
      return tightenDirectory(dir);
    } catch (_) {
      // Fall back to tmp below.
    }
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return tightenDirectory(join(tmpdir(), `claudezilla-${uid}`));
}

/**
 * Path of the Unix domain socket.
 * @param {object} [env=process.env]
 * @returns {string}
 */
export function getSocketPath(env = process.env) {
  if (IS_WINDOWS) return '\\\\.\\pipe\\claudezilla';
  return join(getIpcDir(env), 'claudezilla.sock');
}

/**
 * Path of the auth token file written by the host (0600).
 * @param {object} [env=process.env]
 * @returns {string}
 */
export function getAuthTokenPath(env = process.env) {
  if (IS_WINDOWS) {
    const source = env && typeof env === 'object' ? env : process.env;
    const localAppData = source.LOCALAPPDATA || join(source.USERPROFILE || '', 'AppData', 'Local');
    return join(localAppData, 'claudezilla', 'auth.token');
  }
  return join(getIpcDir(env), 'claudezilla-auth.token');
}

/**
 * Path of the optional debug log.
 * @param {object} [env=process.env]
 * @returns {string}
 */
export function getDebugLogPath(env = process.env) {
  if (IS_WINDOWS) {
    const source = env && typeof env === 'object' ? env : process.env;
    const localAppData = source.LOCALAPPDATA || join(source.USERPROFILE || '', 'AppData', 'Local');
    return join(localAppData, 'claudezilla', 'debug.log');
  }
  return join(getIpcDir(env), 'claudezilla-debug.log');
}

/**
 * Remove a stale Unix socket file.
 * @param {string} socketPath
 */
export function cleanupSocket(socketPath) {
  if (IS_WINDOWS) return;
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
    } catch (_) { /* ignore */ }
  }
}

/**
 * Best-effort chmod for sockets/token files.
 * @param {string} filePath
 * @param {number} [mode=0o600]
 */
export function setSecurePermissions(filePath, mode = 0o600) {
  if (IS_WINDOWS) return;
  try {
    chmodSync(filePath, mode);
  } catch (_) {
    // Defense in depth; don't fail command handling if chmod is unsupported.
  }
}

/**
 * Ensure the parent directory of a file exists.
 * @param {string} filePath
 */
export function ensureParentDir(filePath) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function isWindows() {
  return IS_WINDOWS;
}

export function getPaths(env = process.env) {
  return {
    platform: platform(),
    isWindows: IS_WINDOWS,
    ipcDir: getIpcDir(env),
    socketPath: getSocketPath(env),
    authTokenPath: getAuthTokenPath(env),
    debugLogPath: getDebugLogPath(env),
  };
}
