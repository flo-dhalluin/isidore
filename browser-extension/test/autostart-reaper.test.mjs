import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAutostartArgv,
  createAutostart,
} from '../mcp/autostart.js';
import {
  createAgentReaper,
  resolveAgentTimeout,
  DEFAULT_AGENT_TIMEOUT_MS,
} from '../mcp/reaper.js';

describe('parseAutostartArgv', () => {
  it('parses JSON arrays exactly without shell interpretation', () => {
    assert.deepEqual(
      parseAutostartArgv('["/opt/browser-ext/start-browser.sh","--flag","a b; rm -rf /"]'),
      ['/opt/browser-ext/start-browser.sh', '--flag', 'a b; rm -rf /'],
    );
  });

  it('splits plain strings on whitespace into argv', () => {
    assert.deepEqual(parseAutostartArgv('  firefox-esr   --profile /tmp/x  '), ['firefox-esr', '--profile', '/tmp/x']);
  });

  it('handles blank input and rejects malformed JSON arrays', () => {
    assert.equal(parseAutostartArgv(''), null);
    assert.equal(parseAutostartArgv('   '), null);
    assert.equal(parseAutostartArgv(undefined), null);
    assert.throws(() => parseAutostartArgv('["unterminated"'), /not valid JSON/);
    assert.throws(() => parseAutostartArgv('[]'), /non-empty JSON array/);
    assert.throws(() => parseAutostartArgv('[1,2]'), /non-empty JSON array/);
  });
});

function makeChild({ exitCode = null, exitDelayMs = 0 } = {}) {
  const listeners = new Map();
  return {
    unrefCalled: false,
    unref() { this.unrefCalled = true; },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      if (event === 'exit' && exitCode !== null) {
        setTimeout(() => {
          for (const fn of listeners.get(event) || []) fn(exitCode, null);
        }, exitDelayMs);
      }
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
  };
}

describe('createAutostart', () => {
  it('spawns detached with shell:false, unrefs, probes until up, and does not wait for exit', async () => {
    let up = false;
    let probes = 0;
    const spawnCalls = [];
    const child = makeChild();
    let monotonic = 1000;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {
        CLAUDEZILLA_AUTOSTART_CMD: '["/opt/start-browser.sh","--arg","two words"]',
        CLAUDEZILLA_AUTOSTART_WAIT_MS: '1000',
        CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS: '500',
      },
      spawnFn: (file, args, opts) => {
        spawnCalls.push({ file, args, opts });
        return child;
      },
      probeFn: async () => {
        probes += 1;
        if (probes >= 3) up = true;
        return up;
      },
      sleep: async () => { monotonic += 100; },
      now: () => monotonic,
      log: () => {},
    });

    const first = await autostart.ensureStarted();
    assert.equal(first.started, true);
    assert.equal(first.reason, 'launched');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].file, '/opt/start-browser.sh');
    assert.deepEqual(spawnCalls[0].args, ['--arg', 'two words']);
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnCalls[0].opts.shell, false);
    assert.equal(child.unrefCalled, true);
    assert.equal(probes >= 3, true);

    const second = await autostart.ensureStarted();
    assert.equal(second.started, false);
    assert.equal(second.reason, 'already-running');
    assert.equal(spawnCalls.length, 1);
  });

  it('fails fast when the spawned command exits non-zero before the socket opens', async () => {
    let monotonic = 1000;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {
        CLAUDEZILLA_AUTOSTART_CMD: '["broken-start"]',
        CLAUDEZILLA_AUTOSTART_WAIT_MS: '5000',
      },
      spawnFn: () => makeChild({ exitCode: 7, exitDelayMs: 5 }),
      probeFn: async () => false,
      sleep: async () => { monotonic += 100; await new Promise((r) => setTimeout(r, 1)); },
      now: () => monotonic,
      log: () => {},
    });
    const result = await autostart.ensureStarted();
    assert.equal(result.started, false);
    assert.equal(result.reason, 'launch-failed');
    assert.match(result.error.message, /exited early with code 7/);
  });

  it('does not launch when the socket probe already succeeds', async () => {
    let spawnCount = 0;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: { CLAUDEZILLA_AUTOSTART_CMD: 'start-browser' },
      probeFn: async () => true,
      spawnFn: () => {
        spawnCount += 1;
        return makeChild();
      },
      log: () => {},
    });
    const result = await autostart.ensureStarted();
    assert.equal(result.started, false);
    assert.equal(result.reason, 'already-running');
    assert.equal(spawnCount, 0);
  });

  it('deduplicates concurrent ensureStarted calls into one launch', async () => {
    let up = false;
    let spawnCount = 0;
    let spawned = false;
    let releaseProbe;
    let probeGateResolved = false;
    const probeGate = new Promise((resolve) => {
      releaseProbe = () => { probeGateResolved = true; resolve(); };
    });

    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: { CLAUDEZILLA_AUTOSTART_CMD: '["start-browser"]', CLAUDEZILLA_AUTOSTART_WAIT_MS: '1000' },
      spawnFn: () => {
        spawnCount += 1;
        spawned = true;
        return makeChild();
      },
      probeFn: async () => {
        if (!spawned) return false;
        if (!probeGateResolved) await probeGate;
        return up;
      },
      sleep: async () => {},
      now: () => 1000,
      log: () => {},
    });

    const first = autostart.ensureStarted();
    const second = autostart.ensureStarted();
    await new Promise((resolve) => setTimeout(resolve, 10));
    up = true;
    releaseProbe();
    const results = await Promise.all([first, second]);
    assert.equal(spawnCount, 1);
    assert.deepEqual(results.map((r) => r.started), [true, true]);
    assert.deepEqual(results.map((r) => r.reason).sort(), ['joined-launch', 'launched']);
  });

  it('returns launch-failed to concurrent joined callers when the shared launch fails', async () => {
    let monotonic = 1000;
    let spawnCount = 0;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {
        CLAUDEZILLA_AUTOSTART_CMD: '["broken-start"]',
        CLAUDEZILLA_AUTOSTART_WAIT_MS: '5000',
      },
      spawnFn: () => {
        spawnCount += 1;
        return makeChild({ exitCode: 4, exitDelayMs: 10 });
      },
      probeFn: async () => false,
      sleep: async () => { monotonic += 100; await new Promise((r) => setTimeout(r, 1)); },
      now: () => monotonic,
      log: () => {},
    });

    const [first, second] = await Promise.all([
      autostart.ensureStarted(),
      autostart.ensureStarted(),
    ]);
    assert.equal(spawnCount, 1);
    assert.equal(first.started, false);
    assert.equal(second.started, false);
    assert.equal(first.reason, 'launch-failed');
    assert.equal(second.reason, 'launch-failed');
    assert.ok(first.error instanceof Error);
    assert.ok(second.error instanceof Error);
    assert.match(second.error.message, /exited early with code 4/);
  });

  it('enforces CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS after a failed launch', async () => {
    let nowMs = 1000;
    let spawnCount = 0;
    const cooldownMs = 500;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {
        CLAUDEZILLA_AUTOSTART_CMD: '["broken-start"]',
        CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS: String(cooldownMs),
        CLAUDEZILLA_AUTOSTART_WAIT_MS: '100',
      },
      probeFn: async () => false,
      spawnFn: () => {
        spawnCount += 1;
        return makeChild({ exitCode: 1, exitDelayMs: 0 });
      },
      sleep: async () => { nowMs += 10; await new Promise((r) => setTimeout(r, 1)); },
      now: () => nowMs,
      log: () => {},
    });

    const first = await autostart.ensureStarted();
    assert.equal(first.started, false);
    assert.equal(first.reason, 'launch-failed');
    assert.equal(spawnCount, 1);

    nowMs += 100;
    const second = await autostart.ensureStarted();
    assert.equal(second.started, false);
    assert.equal(second.reason, 'cooldown');
    assert.equal(spawnCount, 1);

    nowMs += cooldownMs + 1;
    const third = await autostart.ensureStarted();
    assert.equal(third.started, false);
    assert.equal(third.reason, 'launch-failed');
    assert.equal(spawnCount, 2);
  });

  it('times out when the socket never opens', async () => {
    let nowMs = 1000;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {
        CLAUDEZILLA_AUTOSTART_CMD: '["slow-start"]',
        CLAUDEZILLA_AUTOSTART_WAIT_MS: '250',
        CLAUDEZILLA_AUTOSTART_RETRY_COOLDOWN_MS: '0',
      },
      spawnFn: () => makeChild(),
      probeFn: async () => false,
      sleep: async () => { nowMs += 100; },
      now: () => nowMs,
      log: () => {},
    });
    const result = await autostart.ensureStarted();
    assert.equal(result.started, false);
    assert.equal(result.reason, 'launch-failed');
    assert.match(result.error.message, /did not come up/);
  });

  it('is inert when CLAUDEZILLA_AUTOSTART_CMD is unset', async () => {
    let probed = false;
    const autostart = createAutostart({
      socketPath: '/tmp/fake.sock',
      env: {},
      probeFn: async () => { probed = true; return false; },
      log: () => {},
    });
    assert.equal(autostart.isConfigured(), false);
    const result = await autostart.ensureStarted();
    assert.equal(result.reason, 'not-configured');
    assert.equal(probed, false);
  });
});

describe('createAgentReaper', () => {
  it('reaps only agents idle beyond timeoutMs', async () => {
    let nowMs = 0;
    const expired = [];
    const reaper = createAgentReaper({
      timeoutMs: 100,
      now: () => nowMs,
      onExpire: (agentId, idleMs) => { expired.push({ agentId, idleMs }); },
      log: () => {},
    });

    reaper.touch('agent_a');
    nowMs = 50;
    reaper.touch('agent_b');
    nowMs = 120;
    assert.deepEqual(await reaper.sweep(), ['agent_a']);
    assert.deepEqual(expired, [{ agentId: 'agent_a', idleMs: 120 }]);
    assert.equal(reaper.active('agent_a'), false);
    assert.equal(reaper.active('agent_b'), true);

    nowMs = 151;
    assert.deepEqual(await reaper.sweep(), ['agent_b']);
    assert.equal(expired.length, 2);
  });

  it('timeoutMs=0 disables the reaper', async () => {
    let nowMs = 0;
    let calls = 0;
    const reaper = createAgentReaper({
      timeoutMs: 0,
      now: () => nowMs,
      onExpire: () => { calls += 1; },
      log: () => {},
    });
    reaper.touch('agent_a');
    nowMs = 10_000_000;
    assert.deepEqual(await reaper.sweep(), []);
    assert.equal(calls, 0);
    assert.equal(reaper.start(), null);
    assert.equal(reaper.disabled, true);
  });

  it('uses default timeout 600000ms and respects env override', () => {
    assert.equal(DEFAULT_AGENT_TIMEOUT_MS, 600000);
    assert.deepEqual(resolveAgentTimeout({}), { disabled: false, timeoutMs: 600000 });
    assert.deepEqual(resolveAgentTimeout({ CLAUDEZILLA_AGENT_TIMEOUT_MS: '0' }), { disabled: true, timeoutMs: 0 });
    assert.deepEqual(resolveAgentTimeout({ CLAUDEZILLA_AGENT_TIMEOUT_MS: '1234' }), { disabled: false, timeoutMs: 1234 });
    const reaper = createAgentReaper({ timeoutMs: 50, onExpire: () => {}, log: () => {} });
    assert.equal(reaper.timeoutMs, 50);
  });
});
