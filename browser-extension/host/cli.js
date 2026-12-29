#!/usr/bin/env node

/**
 * Claudezilla Isidore CLI helper.
 *
 * Connects to the host's Unix domain socket, authenticates with the auth token
 * written by the host, and sends a command. Example:
 *
 *   node host/cli.js quitBrowser
 *   node host/cli.js ping
 *   node host/cli.js getContent --ref e12 --format text
 */

import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { getSocketPath, getAuthTokenPath } from './ipc.js';
import { pathToFileURL } from 'node:url';

function readAuthToken() {
  try {
    return readFileSync(getAuthTokenPath(), 'utf8').trim();
  } catch (_) {
    return null;
  }
}

/**
 * Send a command to a running host and resolve with its newline-delimited JSON
 * response.
 */
export function sendCommand(command, params = {}) {
  const socketPath = getSocketPath();
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      try { socket.end(); } catch (_) { /* ignore */ }
      fn(value);
    };

    socket.on('connect', () => {
      const authToken = readAuthToken();
      socket.write(JSON.stringify({ command, params, authToken }) + '\n');
    });

    socket.on('data', (data) => {
      buffer += data.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline !== -1) {
        const json = buffer.slice(0, newline);
        try {
          finish(resolve, JSON.parse(json));
        } catch (error) {
          finish(reject, new Error(`Invalid response from host: ${error.message}`));
        }
      }
    });

    socket.on('error', (err) => {
      if (err.code === 'ENOENT') {
        finish(reject, new Error('Claudezilla host not running. Make sure Firefox is open with the extension loaded.'));
      } else if (err.code === 'ECONNREFUSED') {
        finish(reject, new Error('Connection refused. Make sure the extension is connected.'));
      } else {
        finish(reject, err);
      }
    });

    socket.on('close', () => {
      if (settled) return;
      if (buffer.trim()) {
        try {
          finish(resolve, JSON.parse(buffer.trim()));
          return;
        } catch (_) { /* fall through */ }
      }
      finish(reject, new Error('Connection closed before a response was received'));
    });

    socket.on('timeout', () => {
      finish(reject, new Error('Connection timed out'));
    });

    socket.setTimeout(30000);
  });
}

function parseArgs(args) {
  const result = {};
  let i = 0;
  while (i < args.length) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      let value = args[i + 1];
      if (value === undefined) {
        value = true;
        i += 1;
      } else {
        if (/^\d+$/.test(value)) value = parseInt(value, 10);
        else if (value === 'true') value = true;
        else if (value === 'false') value = false;
        i += 2;
      }
      result[key] = value;
    } else {
      i += 1;
    }
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node host/cli.js <command> [--key value ...]');
    process.exit(0);
  }

  const command = args[0];
  const params = parseArgs(args.slice(1));

  try {
    const response = await sendCommand(command, params);
    if (response.success) {
      console.log(JSON.stringify(response.result ?? { ok: true }, null, 2));
    } else {
      console.error('Error:', response.error || 'Unknown error');
      process.exit(1);
    }
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main();
}
