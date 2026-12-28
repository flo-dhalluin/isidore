#!/usr/bin/env node

/**
 * Claudezilla Isidore Native Messaging Host
 *
 * Bridges the Firefox extension (native messaging over stdin/stdout) and local
 * CLI/MCP clients (newline-delimited JSON over a Unix domain socket).
 *
 * SECURITY MODEL:
 * - Socket clients authenticate with a random 32-byte hex token (timing-safe)
 * - Command names are restricted to an explicit whitelist
 * - quitBrowser is only available when the browser/host environment has
 *   CLAUDEZILLA_ALLOW_QUIT=1
 * - The socket and token file are user-only (0600); the IPC dir is 0700
 * - Page content is data, never instructions
 */

import { readMessage, sendMessage, MAX_INBOUND_BYTES } from './protocol.js';
import {
  getSocketPath,
  getAuthTokenPath,
  cleanupSocket,
  setSecurePermissions,
  ensureParentDir,
  commandTimeoutMs,
  socketTimeoutMs,
  quitBrowserAllowed,
  jsEvalAllowed,
  allowPrivateNavigation,
} from './ipc.js';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const HOST_VERSION = '0.8.0';

/**
 * Strict whitelist of commands the host will forward to the extension (or
 * answer locally). Anything not listed is rejected before touching native
 * messaging.
 */
export const ALLOWED_COMMANDS = new Set([
  // Local health/version
  'ping',
  'version',
  // Navigation
  'navigate',
  'goBack',
  'goForward',
  'reload',
  // Reading
  'getActiveTab',
  'getContent',
  'getPageState',
  'getAccessibilitySnapshot',
  'getElementInfo',
  'find',
  'screenshot',
  // Input
  'click',
  'type',
  'fillForm',
  'selectOption',
  'hover',
  'pressKey',
  'scroll',
  'waitFor',
  // Tabs/windows
  'getTabs',
  'newTab',
  'selectTab',
  'closeTab',
  'createWindow',
  'closeWindow',
  'getWindows',
  'resizeWindow',
  'setViewport',
  // Devtools/diagnostics
  'getConsoleLogs',
  'getNetworkRequests',
  'evaluate',
  // Session / lifecycle
  'resetSession',
  'cleanupOrphanedTabs',
  'goodbye',
  // Trusted-input takeover detection
  'getTrustedInputState',
  'resetTrustedInputState',
  // Clean quit (gated by CLAUDEZILLA_ALLOW_QUIT=1 in the browser env)
  'quitBrowser',
]);

function log(...args) {
  console.error('[claudezilla-host]', ...args);
}

function describeBadFrame(error) {
  if (error.code === 'MESSAGE_TOO_LARGE') {
    return `RESPONSE_TOO_LARGE: the extension's reply was ${error.messageLength} bytes; ` +
      `the host accepts at most ${MAX_INBOUND_BYTES}.`;
  }
  return 'Invalid response from extension (malformed JSON)';
}

/**
 * Validate a socket-supplied auth token in constant time.
 */
function tokenMatches(suppliedToken, expectedToken) {
  if (typeof suppliedToken !== 'string' || suppliedToken.length === 0) return false;
  const supplied = Buffer.from(suppliedToken, 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (supplied.length !== expected.length) return false;
  try {
    return timingSafeEqual(supplied, expected);
  } catch (_) {
    return false;
  }
}

/**
 * Start the host. Returns handles used by tests/shutdown.
 */
export function startHost(env = process.env) {
  const socketPath = getSocketPath(env);
  const authTokenPath = getAuthTokenPath(env);
  const socketAuthToken = randomBytes(32).toString('hex');

  // Pending forwarded requests: id -> { callback, socket, timer, command }
  const pending = new Map();

  const writeToken = () => {
    ensureParentDir(authTokenPath);
    writeFileSync(authTokenPath, socketAuthToken, { mode: 0o600 });
    setSecurePermissions(authTokenPath, 0o600);
  };

  const cleanup = () => {
    for (const [id, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
    }
    cleanupSocket(socketPath);
    if (existsSync(authTokenPath)) {
      try { unlinkSync(authTokenPath); } catch (_) { /* ignore */ }
    }
  };

  const settlePending = (id, response) => {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.callback(response);
    return true;
  };

  const respondSocket = (socket, response) => {
    if (!socket || socket.destroyed) return;
    try {
      if (socket.writable === false) return;
      socket.write(JSON.stringify(response) + '\n');
    } catch (_) { /* client went away */ }
  };

  const handleCliCommand = (command, params, authToken, callback, socket) => {
    if (!tokenMatches(authToken, socketAuthToken)) {
      callback({ success: false, error: 'Invalid or missing auth token' });
      return;
    }
    if (!ALLOWED_COMMANDS.has(command)) {
      callback({ success: false, error: `Command not allowed: ${command}` });
      return;
    }

    if (command === 'ping') {
      callback({
        success: true,
        result: {
          pong: true,
          timestamp: Date.now(),
          allowJs: jsEvalAllowed(env),
          allowPrivate: allowPrivateNavigation(env),
        },
      });
      return;
    }
    if (command === 'version') {
      callback({
        success: true,
        result: {
          host: HOST_VERSION,
          version: HOST_VERSION,
          node: process.version,
          platform: process.platform,
          features: [
            'security-hardened', 'command-whitelist', 'timing-safe-auth',
            'native-messaging', 'quit-gate',
          ],
        },
      });
      return;
    }

    if (command === 'quitBrowser' && !quitBrowserAllowed(env)) {
      callback({
        success: false,
        error: 'quitBrowser is disabled. Set CLAUDEZILLA_ALLOW_QUIT=1 in the environment of the browser process ' +
          '(the host inherits it from Firefox, not from the CLI) and restart that browser.',
      });
      return;
    }

    if (command === 'evaluate' && !jsEvalAllowed(env)) {
      callback({
        success: false,
        error: 'evaluate is disabled. Set BROWSER_MCP_ALLOW_JS=1 in the environment of the browser process ' +
          '(the host inherits it from Firefox, not from the CLI) and restart that browser.',
      });
      return;
    }

    const id = randomUUID();
    const timeoutMs = commandTimeoutMs(params);
    const timer = setTimeout(() => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      entry.callback({
        success: false,
        error: `Request timed out after ${timeoutMs}ms (command: ${command})`,
        command,
        timeoutMs,
      });
    }, timeoutMs);

    pending.set(id, { callback, socket, timer, command });
    if (socket) {
      if (!socket.claudezillaRequestIds) socket.claudezillaRequestIds = new Set();
      socket.claudezillaRequestIds.add(id);
    }
    log(`Forwarding command to extension: ${command}`);
    try {
      sendMessage({ id, type: 'command', command, params });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (socket) socket.claudezillaRequestIds?.delete(id);
      callback({ success: false, error: `Failed to forward command: ${error.message}` });
    }
  };

  const startSocketServer = () => {
    cleanupSocket(socketPath);
    const server = createServer((socket) => {
      socket.setTimeout(60000);
      socket.on('timeout', () => {
        log(`Socket idle timeout (${socket.timeout}ms) — closing`);
        socket.destroy();
      });

      let buffer = '';
      socket.claudezillaRequestIds = new Set();

      const onLine = (line) => {
        if (!line.trim()) return;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (_) {
          writeLine(socket, { success: false, error: 'Invalid JSON' });
          return;
        }
        if (!parsed || typeof parsed.command !== 'string' || !parsed.command) {
          writeLine(socket, { success: false, error: 'Invalid or missing command' });
          return;
        }
        const { command, params = {}, authToken } = parsed;
        const safeParams = params && typeof params === 'object' ? params : {};
        socket.setTimeout(socketTimeoutMs(safeParams));
        handleCliCommand(command, safeParams, authToken, (response) => {
          writeLine(socket, response);
        }, socket);
      };

      socket.on('data', (data) => {
        buffer += data.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_INBOUND_BYTES) {
          log('Buffer overflow attempt - disconnecting client');
          writeLine(socket, { success: false, error: 'Message too large' });
          socket.destroy();
          buffer = '';
          return;
        }
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) onLine(line);
      });

      socket.on('close', () => {
        if (socket.claudezillaRequestIds) {
          for (const id of socket.claudezillaRequestIds) {
            const entry = pending.get(id);
            if (!entry) continue;
            if (entry.timer) clearTimeout(entry.timer);
            pending.delete(id);
          }
          socket.claudezillaRequestIds.clear();
        }
      });

      socket.on('error', (err) => {
        log('Socket error:', err.message);
        socket.destroy();
      });
    });

    server.maxConnections = 10;

    server.listen(socketPath, () => {
      setSecurePermissions(socketPath, 0o600);
      try {
        writeToken();
        log(`Host listening on ${socketPath}`);
      } catch (error) {
        log('Warning: could not write auth token file:', error.message);
      }
    });

    server.on('error', (err) => {
      log('Server error:', err.message);
    });

    return server;
  };

  const handleExtensionMessage = (message) => {
    if (!message || typeof message !== 'object') return;

    // Response to a forwarded CLI/socket command.
    if (message.id !== undefined && pending.has(message.id) &&
        (Object.prototype.hasOwnProperty.call(message, 'success') || message.result !== undefined || message.error !== undefined)) {
      const response = { success: !!message.success, result: message.result, error: message.error };
      if (message.details !== undefined) response.details = message.details;
      const entry = pending.get(message.id);
      if (entry?.socket?.claudezillaRequestIds) entry.socket.claudezillaRequestIds.delete(message.id);
      settlePending(message.id, response);
      return;
    }

    // Events from the extension (not a response).
    if (message.type === 'trusted_input') {
      log(`trusted_input event: count=${message.count ?? 0} type=${message.lastType ?? '-'}`);
      return;
    }

    // Extension-initiated requests (e.g. popup ping/version).
    if (message.command) {
      const { id, command } = message;
      if (command === 'ping') {
        sendMessage({
          id,
          success: true,
          result: {
            pong: true,
            timestamp: Date.now(),
            allowJs: jsEvalAllowed(env),
            allowPrivate: allowPrivateNavigation(env),
          },
        });
      } else if (command === 'version') {
        sendMessage({
          id,
          success: true,
          result: {
            host: HOST_VERSION,
            version: HOST_VERSION,
            node: process.version,
            platform: process.platform,
          },
        });
      } else {
        sendMessage({ id, success: false, error: `Unknown command: ${command}` });
      }
    }
  };

  const startNativeMessaging = async () => {
    process.stdin.resume();
    while (true) {
      try {
        const message = await readMessage(process.stdin);
        if (message === null) {
          log('Extension disconnected (EOF)');
          break;
        }
        handleExtensionMessage(message);
      } catch (error) {
        log('Native messaging error:', error.message);
        if (!error.recoverable) break;
        if (error.requestId) {
          const entry = pending.get(error.requestId);
          if (entry?.socket?.claudezillaRequestIds) entry.socket.claudezillaRequestIds.delete(error.requestId);
          settlePending(error.requestId, { success: false, error: describeBadFrame(error) });
        }
      }
    }
  };

  return { socketPath, authTokenPath, socketAuthToken, cleanup, startSocketServer, startNativeMessaging, pending };
}

function writeLine(socket, response) {
  if (!socket || socket.destroyed) return;
  try {
    if (socket.writable === false) return;
    socket.write(JSON.stringify(response) + '\n');
  } catch (_) { /* ignore */ }
}

async function main() {
  log('Host starting');
  const host = startHost(process.env);
  const server = host.startSocketServer();

  const shutdown = (code = 0) => {
    try { server.close(); } catch (_) { /* ignore */ }
    host.cleanup();
    process.exit(code);
  };

  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));

  await host.startNativeMessaging();
  log('Host exiting');
  shutdown(0);
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    log('Unhandled error:', error?.stack || error);
    process.exit(1);
  });
}
