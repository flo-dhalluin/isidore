import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HandoffManager,
  LOCKED_ERROR,
  RESNAPSHOT_ERROR,
} from '../mcp/handoff.js';
import { createVncController } from '../mcp/vnc.js';

function makeVnc() {
  const calls = [];
  return {
    calls,
    viewOnly: true,
    async setInteractive(interactive) {
      calls.push(['setInteractive', interactive]);
      this.viewOnly = !interactive;
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('HandoffManager', () => {
  it('switches between agent and watch, and never allows agent-initiated handoff via setMode', () => {
    const vnc = makeVnc();
    const manager = new HandoffManager({ vnc });
    assert.equal(manager.mode, 'agent');

    manager.setMode('watch');
    assert.equal(manager.mode, 'watch');
    manager.setMode('agent');
    assert.equal(manager.mode, 'agent');

    assert.throws(() => manager.setMode('handoff'), /startHandoff|handoff/i);
    assert.equal(manager.mode, 'agent');
    assert.equal(manager.takeoverPaused, false);
  });

  it('starts a handoff, locks mutating tools, allows reads, ends it and requires a fresh snapshot', async () => {
    const vnc = makeVnc();
    let clock = 1000;
    const manager = new HandoffManager({ vnc, now: () => clock });
    manager.touchAgent('agent_a');
    manager.touchAgent('agent_b');

    const record = await manager.startHandoff({
      agentId: 'agent_a',
      reason: '2FA code',
      instructions: 'Enter the SMS code',
      timeoutMs: 60000,
      beforeScreenshot: 'data:image/png;base64,AAA',
    });
    assert.match(record.id, /^handoff_/);
    assert.equal(record.reason, '2FA code');
    assert.equal(record.instructions, 'Enter the SMS code');
    assert.equal(record.startedAt, 1000);
    assert.equal(manager.mode, 'handoff');
    assert.deepEqual(vnc.calls.at(-1), ['setInteractive', true]);
    assert.equal(vnc.viewOnly, false);

    // Mutating tools are locked; read-only tools remain allowed.
    assert.throws(() => manager.assertToolAllowed('browser_click', 'agent_a'), (err) => err.message === LOCKED_ERROR);
    assert.throws(() => manager.assertToolAllowed('browser_navigate', 'agent_a'), (err) => err.message === LOCKED_ERROR);
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_snapshot', 'agent_a'));
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_get_text', 'agent_a'));
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_screenshot', 'agent_a'));

    const waitPromise = manager.waitForHandoffEnd(record.id);
    clock = 1500;
    const ended = await manager.endHandoff({
      completed: true,
      url: 'https://example.com/done',
      title: 'Done',
      afterScreenshot: 'data:image/png;base64,BBB',
    });
    const waited = await waitPromise;
    assert.equal(waited.completed, true);
    assert.equal(ended.mode, 'agent');
    assert.equal(manager.mode, 'agent');
    assert.deepEqual(vnc.calls.at(-1), ['setInteractive', false]);
    assert.equal(vnc.viewOnly, true);

    // Audit entry has all required fields.
    assert.equal(manager.audit.length, 1);
    const audit = manager.audit[0];
    assert.equal(audit.id, record.id);
    assert.equal(audit.startedAt, 1000);
    assert.equal(audit.endedAt, 1500);
    assert.equal(audit.durationMs, 500);
    assert.equal(audit.reason, '2FA code');
    assert.equal(audit.completed, true);
    assert.equal(audit.url, 'https://example.com/done');
    assert.equal(audit.title, 'Done');
    assert.equal(audit.hasBeforeScreenshot, true);
    assert.equal(audit.hasAfterScreenshot, true);

    // Both active agents must re-snapshot; only the one that snapshots is cleared.
    assert.equal(manager.needsResnapshot('agent_a'), true);
    assert.equal(manager.needsResnapshot('agent_b'), true);
    for (const tool of ['browser_click', 'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_hover']) {
      assert.throws(() => manager.assertToolAllowed(tool, 'agent_a'), (err) => err.message === RESNAPSHOT_ERROR);
    }
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_navigate', 'agent_a'));
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_snapshot', 'agent_a'));

    // Read-only tools that take a ref also require a fresh snapshot.
    assert.throws(
      () => manager.assertToolAllowed('browser_get_text', 'agent_a', { ref: 'e1' }),
      (err) => err.message === RESNAPSHOT_ERROR,
    );
    assert.throws(
      () => manager.assertToolAllowed('browser_screenshot', 'agent_a', { ref: 'e1' }),
      (err) => err.message === RESNAPSHOT_ERROR,
    );
    assert.throws(
      () => manager.assertToolAllowed('browser_evaluate', 'agent_a', { ref: 'e1' }),
      (err) => err.message === RESNAPSHOT_ERROR,
    );
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_get_text', 'agent_a', {}));
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_screenshot', 'agent_a', {}));

    manager.clearRequiresResnapshot('agent_a');
    assert.equal(manager.needsResnapshot('agent_a'), false);
    assert.equal(manager.needsResnapshot('agent_b'), true);
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_click', 'agent_a'));
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_get_text', 'agent_a', { ref: 'e1' }));
    assert.throws(() => manager.assertToolAllowed('browser_click', 'agent_b'), (err) => err.message === RESNAPSHOT_ERROR);
  });

  it('returns to watch mode after handoff when watchers are active', async () => {
    const vnc = makeVnc();
    const manager = new HandoffManager({ vnc });
    manager.addWatcher('user_1');
    manager.setMode('watch');
    await manager.startHandoff({ agentId: 'agent_a', reason: 'CAPTCHA', timeoutMs: 60000 });
    const result = await manager.endHandoff({ completed: true });
    assert.equal(result.mode, 'watch');
    assert.equal(manager.mode, 'watch');
  });

  it('auto-pauses on trusted input in watch mode and resumes with mandatory re-snapshot after idle', async () => {
    const vnc = makeVnc();
    const manager = new HandoffManager({ vnc, idleResumeMs: 30 });
    manager.setMode('watch');
    manager.touchAgent('agent_a');

    manager.recordTrustedInput({ count: 2, lastAt: Date.now(), lastType: 'keydown' });
    assert.equal(manager.takeoverPaused, true);
    assert.throws(() => manager.assertToolAllowed('browser_click', 'agent_a'), (err) => err.message === LOCKED_ERROR);
    assert.throws(() => manager.assertToolAllowed('browser_navigate', 'agent_a'), (err) => err.message === LOCKED_ERROR);
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_snapshot', 'agent_a'));

    await delay(60);
    assert.equal(manager.takeoverPaused, false);
    assert.equal(manager.needsResnapshot('agent_a'), true);
    assert.throws(() => manager.assertToolAllowed('browser_click', 'agent_a'), (err) => err.message === RESNAPSHOT_ERROR);
    manager.clearRequiresResnapshot('agent_a');
    assert.doesNotThrow(() => manager.assertToolAllowed('browser_click', 'agent_a'));
  });

  it('endTakeover clears pause and marks all agents for re-snapshot', () => {
    const vnc = makeVnc();
    const manager = new HandoffManager({ vnc, idleResumeMs: 60000 });
    manager.setMode('watch');
    manager.touchAgent('agent_a');
    manager.touchAgent('agent_b');
    manager.recordTrustedInput({ count: 1, lastType: 'pointerdown' });
    assert.equal(manager.takeoverPaused, true);

    manager.endTakeover();
    assert.equal(manager.takeoverPaused, false);
    assert.equal(manager.needsResnapshot('agent_a'), true);
    assert.equal(manager.needsResnapshot('agent_b'), true);
    assert.throws(() => manager.assertToolAllowed('browser_type', 'agent_a'), (err) => err.message === RESNAPSHOT_ERROR);
  });

  it('vnc controller toggles viewonly with shell:false and tolerates missing x11vnc', async () => {
    const calls = [];
    const vnc = createVncController({
      display: ':99',
      noopOnMissing: true,
      log: () => {},
      execFileFn: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(null, '', '');
      },
    });
    assert.equal(vnc.viewOnly, true);
    await vnc.setInteractive(true);
    assert.equal(vnc.viewOnly, false);
    await vnc.setInteractive(false);
    assert.equal(vnc.viewOnly, true);
    assert.deepEqual(calls.map((c) => c.args), [
      ['-display', ':99', '-R', 'viewonly:0'],
      ['-display', ':99', '-R', 'viewonly:1'],
    ]);
    assert.equal(calls[0].opts.shell, false);

    const missing = createVncController({
      display: ':99',
      noopOnMissing: true,
      log: () => {},
      execFileFn: (cmd, args, opts, cb) => {
        const err = Object.assign(new Error('spawn x11vnc ENOENT'), { code: 'ENOENT' });
        cb(err, '', '');
      },
    });
    const result = await missing.setInteractive(true);
    assert.equal(result.missing, true);
    assert.equal(missing.viewOnly, false);
  });

  it('automatically times out a handoff with completed=false', async () => {
    const vnc = makeVnc();
    const manager = new HandoffManager({ vnc });
    manager.touchAgent('agent_a');
    const record = await manager.startHandoff({ agentId: 'agent_a', reason: 'timeout test', timeoutMs: 20 });
    const result = await manager.waitForHandoffEnd(record.id);
    assert.equal(result.completed, false);
    assert.equal(result.endReason, 'timeout');
    assert.equal(manager.mode, 'agent');
    assert.equal(manager.audit.length, 1);
    assert.equal(manager.audit[0].completed, false);
    assert.equal(manager.needsResnapshot('agent_a'), true);
  });

  it('guards concurrent startHandoff calls and only enters handoff after VNC succeeds', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const vnc = {
      viewOnly: true,
      async setInteractive(interactive) {
        calls.push(interactive);
        if (interactive === true) await gate;
        this.viewOnly = !interactive;
      },
    };
    const manager = new HandoffManager({ vnc });
    const first = manager.startHandoff({ agentId: 'agent_a', timeoutMs: 60000 });
    const second = manager.startHandoff({ agentId: 'agent_b', timeoutMs: 60000 });

    await assert.rejects(second, /already active/);
    assert.equal(manager.mode, 'agent');
    assert.equal(manager.activeHandoff, null);
    assert.deepEqual(calls, [true]);

    release();
    const record = await first;
    assert.equal(manager.mode, 'handoff');
    assert.equal(manager.activeHandoff.id, record.id);
    assert.deepEqual(calls, [true]);
    await manager.endHandoff({ completed: true });
    assert.equal(manager.mode, 'agent');
  });

  it('recovers cleanly when vnc.setInteractive(true) throws during startHandoff', async () => {
    let shouldFail = true;
    const calls = [];
    const vnc = {
      viewOnly: true,
      async setInteractive(interactive) {
        calls.push(interactive);
        if (interactive && shouldFail) throw new Error('vnc interactive failed');
        this.viewOnly = !interactive;
      },
    };
    const manager = new HandoffManager({ vnc });
    manager.touchAgent('agent_a');

    await assert.rejects(
      () => manager.startHandoff({ agentId: 'agent_a', timeoutMs: 60000 }),
      /vnc interactive failed/,
    );
    assert.equal(manager.mode, 'agent');
    assert.equal(manager.activeHandoff, null);
    assert.equal(manager.needsResnapshot('agent_a'), false);
    assert.doesNotThrow(() => manager.setMode('agent'));
    assert.ok(calls.includes(false), 'reverts VNC view-only after failure');

    shouldFail = false;
    const record = await manager.startHandoff({ agentId: 'agent_a', timeoutMs: 60000 });
    assert.equal(manager.mode, 'handoff');
    assert.equal(manager.activeHandoff.id, record.id);
    await manager.endHandoff({ completed: true });
  });

  it('still marks re-snapshot, records audit, cleans state, and resolves waiters when vnc.setInteractive(false) throws', async () => {
    let failEnd = false;
    const vnc = {
      viewOnly: true,
      async setInteractive(interactive) {
        if (!interactive && failEnd) throw new Error('vnc viewonly failed');
        this.viewOnly = !interactive;
      },
    };
    const manager = new HandoffManager({ vnc });
    manager.touchAgent('agent_a');
    manager.touchAgent('agent_b');
    const record = await manager.startHandoff({ agentId: 'agent_a', reason: '2FA', timeoutMs: 60000 });
    const wait = manager.waitForHandoffEnd(record.id);

    failEnd = true;
    await assert.rejects(
      () => manager.endHandoff({ completed: true, url: 'https://example.com/done', title: 'Done' }),
      /vnc viewonly failed/,
    );
    assert.equal(manager.mode, 'agent');
    assert.equal(manager.activeHandoff, null);
    assert.equal(manager.audit.length, 1);
    assert.equal(manager.audit[0].id, record.id);
    assert.equal(manager.audit[0].completed, true);
    assert.equal(manager.needsResnapshot('agent_a'), true);
    assert.equal(manager.needsResnapshot('agent_b'), true);
    const waited = await wait;
    assert.equal(waited.id, record.id);
    assert.equal(waited.completed, true);
  });
});
