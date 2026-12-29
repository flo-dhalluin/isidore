/**
 * Newline-delimited JSON client for the local claudezilla-compatible host.
 *
 * The auth token is read from disk on every request (host restarts rotate
 * it), and agentId/sessionId are attached to the request so the host can
 * enforce per-agent tab ownership and session-scoped operations.
 */

import { connect } from 'node:net';
import { readFileSync } from 'node:fs';

export const DEFAULT_SOCKET_TIMEOUT_MS = 150000;

function readToken(tokenPath, explicitToken) {
  if (explicitToken) return explicitToken;
  if (!tokenPath) return null;
  try {
    return readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {string} options.socketPath
 * @param {string} [options.tokenPath]
 * @param {string} [options.authToken]
 * @param {string} options.command
 * @param {object} [options.params]
 * @param {string} [options.agentId]
 * @param {string} [options.sessionId]
 * @param {number} [options.timeoutMs]
 * @param {(code: string) => string} [options.describeError]
 * @returns {Promise<object>} parsed host response ({success, result, error})
 */
export function requestOverSocket({
  socketPath,
  tokenPath,
  authToken: explicitToken,
  command,
  params = {},
  agentId,
  sessionId,
  timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  describeError = (code) => `Browser host error: ${code}`,
}) {
  return new Promise((resolve, reject) => {
    const authToken = readToken(tokenPath, explicitToken);
    if (!authToken) {
      const err = new Error('Browser extension host is not connected (auth token missing)');
      err.code = 'NO_AUTH_TOKEN';
      reject(err);
      return;
    }

    const mergedParams = { ...(params || {}) };
    if (agentId && mergedParams.agentId === undefined) mergedParams.agentId = agentId;
    if (sessionId && mergedParams.sessionId === undefined) mergedParams.sessionId = sessionId;

    const payload = { command, params: mergedParams, authToken };
    // Also expose top-level identities for hosts that read them there.
    if (agentId) payload.agentId = agentId;
    if (sessionId) payload.sessionId = sessionId;

    let socket;
    try {
      socket = connect(socketPath);
    } catch (error) {
      reject(error);
      return;
    }

    let buffer = '';
    let settled = false;

    function finish(fn, value) {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      fn(value);
    }

    socket.setTimeout(timeoutMs);

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      if (!line) return;
      try {
        finish(resolve, JSON.parse(line));
      } catch (error) {
        finish(reject, new Error(`Invalid response from browser host: ${error.message}`));
      }
    });

    socket.on('error', (error) => {
      const code = error?.code || 'SOCKET_ERROR';
      const wrapped = new Error(describeError(code));
      wrapped.code = code;
      finish(reject, wrapped);
    });

    socket.on('close', () => {
      if (settled) return;
      if (buffer.trim()) {
        try {
          finish(resolve, JSON.parse(buffer.trim()));
          return;
        } catch {
          // fall through to closed-without-response error
        }
      }
      const err = new Error(`Browser host closed connection without responding (command: ${command})`);
      err.code = 'HOST_CLOSED';
      finish(reject, err);
    });

    socket.on('timeout', () => {
      const err = new Error(`Connection timed out after ${timeoutMs}ms (command: ${command})`);
      err.code = 'ETIMEDOUT';
      finish(reject, err);
    });
  });
}

export default { requestOverSocket };
