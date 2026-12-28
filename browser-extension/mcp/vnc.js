/**
 * x11vnc view-only / interactive switching.
 *
 * x11vnc runs with `-viewonly` in the container. Remote control (-R) toggles
 * that setting on the running server without restarting VNC or dropping the
 * human's live view. execFile is used with shell:false so display/password
 * values can never be interpreted by a shell.
 */

import { execFile } from 'node:child_process';

export function createVncController({
  display = ':99',
  execFileFn = execFile,
  passwordFile = '/tmp/vncpass',
  noopOnMissing = true,
  timeoutMs = 5000,
  log = (message) => console.error(message),
} = {}) {
  let viewOnly = true;
  let lastError = null;
  let chain = Promise.resolve();

  function runX11vnc(args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout: stdout || '', stderr: stderr || '' });
        }
      };

      try {
        const maybePromise = execFileFn(
          'x11vnc',
          args,
          { shell: false, timeout: timeoutMs, windowsHide: true },
          (err, stdout, stderr) => finish(err, stdout, stderr),
        );
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            (value) => finish(null, value?.stdout, value?.stderr),
            (err) => finish(err),
          );
        }
      } catch (err) {
        finish(err);
      }
    });
  }

  async function applyViewOnly(nextViewOnly) {
    const args = ['-display', display, '-R', `viewonly:${nextViewOnly ? 1 : 0}`];
    try {
      await runX11vnc(args);
      viewOnly = nextViewOnly;
      lastError = null;
      log(`[vnc] x11vnc viewonly:${nextViewOnly ? 1 : 0} applied (display ${display})`);
      return { ok: true, viewOnly, interactive: !viewOnly };
    } catch (err) {
      lastError = err;
      const missing = err?.code === 'ENOENT' || /ENOENT|not found/i.test(String(err?.message || ''));
      if (missing && noopOnMissing) {
        // No x11vnc in test/development environments: keep tracking the
        // logical state so handoff semantics remain testable.
        viewOnly = nextViewOnly;
        log(`[vnc] x11vnc not available; tracking viewOnly=${viewOnly} without applying`);
        return { ok: false, missing: true, viewOnly, interactive: !viewOnly };
      }
      log(`[vnc] failed to set viewonly:${nextViewOnly ? 1 : 0}: ${err?.message || err}`);
      throw err;
    }
  }

  function enqueue(nextViewOnly) {
    const operation = chain.then(() => applyViewOnly(Boolean(nextViewOnly)));
    // Keep the chain alive even when an operation fails.
    chain = operation.catch(() => {});
    return operation;
  }

  return {
    display,
    passwordFile,
    get viewOnly() {
      return viewOnly;
    },
    get interactive() {
      return !viewOnly;
    },
    get lastError() {
      return lastError;
    },
    /** True => view-only (no human input); false => interactive. */
    setViewOnly(nextViewOnly) {
      return enqueue(Boolean(nextViewOnly));
    },
    /** true => allow the human to control the VNC session. */
    setInteractive(interactive) {
      return enqueue(!interactive);
    },
    toggle() {
      return enqueue(!viewOnly);
    },
    toggleViewOnly() {
      return enqueue(!viewOnly);
    },
    state() {
      return {
        display,
        viewOnly,
        interactive: !viewOnly,
        lastError: lastError ? String(lastError.message || lastError) : null,
      };
    },
  };
}

export default { createVncController };
