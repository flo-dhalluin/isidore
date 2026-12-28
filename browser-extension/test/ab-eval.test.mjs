import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  runEvalSuite,
  formatMarkdownReport,
  estimateTokens,
  extractSnapshotRefs,
  measureScreenshotBytes,
  parseCliArgs,
  pickRpcMessage,
} from '../bench/ab-eval.mjs';

const BASE_TOOLS = [
  'browser_navigate',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_snapshot',
  'browser_get_text',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_hover',
  'browser_press_key',
  'browser_wait_for',
  'browser_screenshot',
  'browser_tabs',
  'browser_reset',
];

const SCREENSHOT_PAYLOAD = Buffer.from('PNG-FAKE-IMAGE-BYTES-0123456789');

/**
 * Minimal streamable-HTTP MCP mock server. It speaks JSON-RPC over POST /mcp,
 * returns a Mcp-Session-Id on initialize, accepts notifications with 202, and
 * replies with deterministic tool outputs (optionally over SSE).
 */
async function startMockMcpServer({
  label,
  latencyMs = 0,
  snapshotText = '[ref=e1] button Submit\n[ref=e2] textbox Email\n',
  screenshotPayload = SCREENSHOT_PAYLOAD,
  failTools = [],
  includeHandoff = false,
  sse = false,
  toolResponses = {},
  prependSseRequest = false,
} = {}) {
  const failures = new Set(failTools);
  const requests = [];
  const deletes = [];
  const toolCallCounts = new Map();
  const server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE' && req.url === '/mcp') {
      deletes.push({ method: 'DELETE', sessionId: req.headers['mcp-session-id'] ?? null });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'bad json' } }));
      return;
    }
    requests.push(message);

    if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
      res.writeHead(202, { 'mcp-session-id': `mock-${label}` });
      res.end();
      return;
    }

    if (latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
    }

    let result;
    let error = null;
    if (message.method === 'initialize') {
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: label, version: '0.1.0' },
      };
    } else if (message.method === 'tools/list') {
      const names = [...BASE_TOOLS];
      if (includeHandoff) names.push('browser_handoff');
      result = { tools: names.map((name) => ({ name })) };
    } else if (message.method === 'tools/call') {
      const toolName = message.params?.name;
      if (failures.has(toolName)) {
        result = {
          isError: true,
          content: [{ type: 'text', text: `${label}: simulated ${toolName} failure` }],
        };
      } else if (Object.prototype.hasOwnProperty.call(toolResponses, toolName)) {
        const configured = toolResponses[toolName];
        let spec = configured;
        if (Array.isArray(configured)) {
          const count = toolCallCounts.get(toolName) ?? 0;
          toolCallCounts.set(toolName, count + 1);
          spec = configured[Math.min(count, configured.length - 1)];
        } else if (typeof configured === 'function') {
          spec = configured(message);
        }
        if (typeof spec === 'string') {
          result = { content: [{ type: 'text', text: spec }] };
        } else {
          result = spec;
        }
      } else if (toolName === 'browser_snapshot') {
        result = { content: [{ type: 'text', text: snapshotText }] };
      } else if (toolName === 'browser_screenshot') {
        result = {
          content: [
            { type: 'image', data: screenshotPayload.toString('base64'), mimeType: 'image/png' },
          ],
        };
      } else if (toolName === 'browser_navigate') {
        result = { content: [{ type: 'text', text: 'URL: https://fixture.example/\nTitle: Fixture\n' }] };
      } else if (toolName === 'browser_get_text') {
        result = { content: [{ type: 'text', text: 'Example page body text.' }] };
      } else {
        result = { content: [{ type: 'text', text: `${label}: ${toolName} ok` }] };
      }
    } else {
      error = { code: -32601, message: `Method not found: ${message.method}` };
    }

    const responseBody = error
      ? { jsonrpc: '2.0', id: message.id, error }
      : { jsonrpc: '2.0', id: message.id, result };
    const headers = {
      'content-type': sse ? 'text/event-stream' : 'application/json',
      'mcp-session-id': `mock-${label}`,
    };
    if (sse) {
      let body = '';
      if (prependSseRequest) {
        // Server-initiated JSON-RPC request reusing the pending response id:
        // a correct client must not mistake it for the RPC response.
        const serverRequest = {
          jsonrpc: '2.0',
          id: message.id,
          method: 'roots/list',
          params: {},
        };
        body += `event: message\ndata: ${JSON.stringify(serverRequest)}\n\n`;
      }
      body += `event: message\ndata: ${JSON.stringify(responseBody)}\n\n`;
      res.writeHead(200, headers);
      res.end(body);
    } else {
      res.writeHead(200, headers);
      res.end(JSON.stringify(responseBody));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    deletes,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describe('ab-eval harness', () => {
  it('compares success, latency, snapshot tokens, screenshot bytes and handoff availability', async () => {
    const latencyMs = 25;
    const seleniumSnapshot = '[ref=e1] button Submit\n[ref=e2] textbox Email\n';
    const extensionSnapshot = `${seleniumSnapshot}[ref=e3] link Details\n[ref=e4] textbox Name\n`;
    const selenium = await startMockMcpServer({
      label: 'selenium',
      latencyMs,
      snapshotText: seleniumSnapshot,
      failTools: ['browser_screenshot'],
      includeHandoff: false,
    });
    const extension = await startMockMcpServer({
      label: 'extension',
      latencyMs,
      snapshotText: extensionSnapshot,
      includeHandoff: true,
      sse: true,
    });

    try {
      const report = await runEvalSuite({
        seleniumUrl: selenium.url,
        extensionUrl: extension.url,
        tasks: [{ name: 'form-smoke', url: 'https://fixture.example/form' }],
      });

      const sel = report.backends.selenium;
      const ext = report.backends.extension;

      // One initialize + one tools/list + 7 tool flows = 9 measured operations.
      assert.equal(ext.total, 9);
      assert.equal(ext.passed, 9);
      assert.equal(ext.successRate, 1);
      assert.equal(ext.flowSuccessRate, 1);
      assert.equal(ext.taskSuccessRate, 1);

      assert.equal(sel.total, 9);
      assert.equal(sel.passed, 8);
      assert.equal(sel.successRate, 8 / 9);
      assert.equal(sel.flowSuccessRate, 6 / 7);
      assert.equal(sel.taskSuccessRate, 0);
      assert.ok(sel.errors.some((entry) => entry.name === 'browser_screenshot'));

      assert.equal(ext.snapshotChars, extensionSnapshot.length);
      assert.equal(ext.snapshotTokens, Math.ceil(extensionSnapshot.length / 4));
      assert.equal(ext.snapshot.estimatedTokens, estimateTokens(extensionSnapshot.length));
      assert.equal(sel.snapshotChars, seleniumSnapshot.length);
      assert.equal(sel.snapshotTokens, Math.ceil(seleniumSnapshot.length / 4));

      assert.equal(ext.screenshotBytes, SCREENSHOT_PAYLOAD.length);
      assert.equal(sel.screenshotBytes, 0);

      assert.equal(ext.handoff.checked, true);
      assert.equal(ext.handoffAvailable, true);
      assert.equal(sel.handoff.checked, true);
      assert.equal(sel.handoffAvailable, false);
      assert.ok(ext.tools.includes('browser_handoff'));
      assert.ok(!sel.tools.includes('browser_handoff'));

      // Every measured RPC is delayed by the mock; p50/mean must reflect that.
      assert.equal(ext.latency.samples, 9);
      assert.ok(ext.meanMs >= latencyMs * 0.8, `mean ${ext.meanMs} should be >= ${latencyMs * 0.8}`);
      assert.ok(ext.p50Ms >= latencyMs * 0.8, `p50 ${ext.p50Ms} should be >= ${latencyMs * 0.8}`);
      assert.ok(ext.meanMs < 5000, 'mean latency should be plausible in ms');
      assert.ok(ext.latency.minMs <= ext.latency.p50Ms);
      assert.ok(ext.latency.p50Ms <= ext.latency.maxMs);
      assert.ok(ext.meanMs >= ext.latency.minMs && ext.meanMs <= ext.latency.maxMs);

      const toolFlowNames = ext.flows
        .filter((flow) => flow.kind === 'tool')
        .map((flow) => flow.name);
      assert.deepEqual(toolFlowNames, [
        'browser_navigate',
        'browser_snapshot',
        'browser_get_text',
        'browser_type',
        'browser_fill_form',
        'browser_click',
        'browser_screenshot',
      ]);

      const markdown = formatMarkdownReport(report);
      assert.match(markdown, /\| Metric \| Selenium \| Extension \|/);
      assert.match(markdown, /\| Success rate \| 88\.9% \(8\/9\) \| 100\.0% \(9\/9\) \|/);
      assert.match(markdown, /\| Latency p50 \(ms\) \|/);
      assert.match(markdown, /\| Latency mean \(ms\) \|/);
      assert.ok(markdown.includes(`| Snapshot chars | ${seleniumSnapshot.length} | ${extensionSnapshot.length} |`));
      assert.ok(
        markdown.includes(
          `| Estimated snapshot tokens (ceil(chars/4)) | ${Math.ceil(seleniumSnapshot.length / 4)} | ${Math.ceil(extensionSnapshot.length / 4)} |`,
        ),
      );
      assert.ok(markdown.includes(`| Screenshot bytes | 0 | ${SCREENSHOT_PAYLOAD.length} |`));
      assert.match(markdown, /\| Handoff available \| no \| yes \|/);
    } finally {
      await selenium.close();
      await extension.close();
    }
  });

  it('parses snapshot refs and screenshot images from MCP tool results', () => {
    const parsed = extractSnapshotRefs(
      'heading Login\n[ref=e1] textbox Email\n[ref=e2] textbox Password\n[ref=e3] button Sign in\n',
    );
    assert.deepEqual(parsed.refs, ['e1', 'e2', 'e3']);
    assert.equal(parsed.typeRef, 'e1');
    assert.deepEqual(parsed.fillRefs, ['e1', 'e2']);
    assert.equal(parsed.clickRef, 'e3');

    assert.equal(
      measureScreenshotBytes({
        content: [{ type: 'image', data: SCREENSHOT_PAYLOAD.toString('base64'), mimeType: 'image/png' }],
      }),
      SCREENSHOT_PAYLOAD.length,
    );
    assert.equal(
      measureScreenshotBytes({
        content: [{ type: 'text', text: JSON.stringify({ dataUrl: `data:image/png;base64,${SCREENSHOT_PAYLOAD.toString('base64')}` }) }],
      }),
      SCREENSHOT_PAYLOAD.length,
    );
    assert.equal(
      measureScreenshotBytes({
        content: [
          { type: 'image', data: SCREENSHOT_PAYLOAD.toString('base64'), mimeType: 'image/png' },
          {
            type: 'text',
            text: JSON.stringify({
              bytes: SCREENSHOT_PAYLOAD.length,
              dataUrl: `data:image/png;base64,${SCREENSHOT_PAYLOAD.toString('base64')}`,
            }),
          },
        ],
      }),
      SCREENSHOT_PAYLOAD.length,
      'inline image and duplicate text metadata must not be double-counted',
    );
    assert.equal(
      measureScreenshotBytes({ content: [{ type: 'text', text: JSON.stringify({ bytes: 4321 }) }] }),
      4321,
    );
    assert.equal(measureScreenshotBytes({ content: [{ type: 'text', text: 'no image' }] }), 0);
  });

  it('parses bullet-prefixed real snapshot lines and ref_N variants, excluding selects/checks from fillRefs', () => {
    const parsed = extractSnapshotRefs(
      '  - textbox "Email" [ref=e1]\n'
      + '  - combobox "Country" [ref=e2]\n'
      + '  - button "Submit" [ref=e3]\n',
    );
    assert.deepEqual(parsed.refs, ['e1', 'e2', 'e3']);
    assert.deepEqual(parsed.textInputs, ['e1']);
    assert.deepEqual(parsed.fillRefs, ['e1']);
    assert.equal(parsed.typeRef, 'e1');
    assert.equal(parsed.clickRef, 'e3');

    const refVariants = extractSnapshotRefs(
      '  - textbox "Email" [ref_1]\n'
      + '  - combobox "Country" [ref=ref_2]\n'
      + '  - button "Submit" [ref=ref_3]\n',
    );
    assert.deepEqual(refVariants.refs, ['ref_1', 'ref_2', 'ref_3']);
    assert.deepEqual(refVariants.fillRefs, ['ref_1']);
    assert.equal(refVariants.clickRef, 'ref_3');

    const excluded = extractSnapshotRefs(
      '  - checkbox "Agree" [ref=e1]\n'
      + '  - radio "Choice A" [ref=e2]\n'
      + '  - combobox "Country" [ref=e3]\n',
    );
    assert.deepEqual(excluded.fillRefs, []);
  });

  it('re-extracts fresh refs from snapshots returned by mutating tools', async () => {
    const extension = await startMockMcpServer({
      label: 'dynamic-refs',
      includeHandoff: true,
      snapshotText:
        '  - textbox "Email" [ref=e1]\n'
        + '  - textbox "Name" [ref=e2]\n'
        + '  - button "Submit" [ref=e3]\n',
      toolResponses: {
        browser_type: [
          '  - textbox "Email" [ref=e11]\n'
          + '  - textbox "Name" [ref=e12]\n'
          + '  - button "Submit" [ref=e13]\n',
        ],
        browser_fill_form: [
          '  - textbox "Email" [ref=e21]\n'
          + '  - textbox "Name" [ref=e22]\n'
          + '  - button "Submit" [ref=e23]\n',
        ],
      },
    });
    try {
      await runEvalSuite({
        extensionUrl: extension.url,
        tasks: [{ name: 'dynamic', url: 'https://fixture.example/form' }],
      });
      const calls = extension.requests.filter((message) => message.method === 'tools/call');
      const callFor = (name) => calls.find((message) => message.params?.name === name);
      assert.equal(callFor('browser_type').params.arguments.ref, 'e1');
      assert.deepEqual(
        callFor('browser_fill_form').params.arguments.fields.map((field) => field.ref),
        ['e11', 'e12'],
      );
      assert.equal(callFor('browser_click').params.arguments.ref, 'e23');
    } finally {
      await extension.close();
    }
  });

  it('falls back cleanly when mutating tools return no snapshot text', async () => {
    const extension = await startMockMcpServer({
      label: 'fallback-refs',
      includeHandoff: true,
      snapshotText:
        '  - textbox "Email" [ref_1]\n'
        + '  - button "Submit" [ref_3]\n',
      toolResponses: {
        browser_type: ['typed ok'],
        browser_fill_form: ['filled ok'],
      },
    });
    try {
      await runEvalSuite({
        extensionUrl: extension.url,
        tasks: [{ name: 'fallback', url: 'https://fixture.example/form' }],
      });
      const calls = extension.requests.filter((message) => message.method === 'tools/call');
      const callFor = (name) => calls.find((message) => message.params?.name === name);
      assert.equal(callFor('browser_type').params.arguments.ref, 'ref_1');
      assert.deepEqual(
        callFor('browser_fill_form').params.arguments.fields.map((field) => field.ref),
        ['ref_1'],
      );
      assert.equal(callFor('browser_click').params.arguments.ref, 'ref_3');
    } finally {
      await extension.close();
    }
  });

  it('sends DELETE /mcp with Mcp-Session-Id to clean up sessions', async () => {
    const extension = await startMockMcpServer({ label: 'cleanup', includeHandoff: true });
    try {
      await runEvalSuite({
        extensionUrl: extension.url,
        tasks: [{ name: 'cleanup', url: 'https://fixture.example/form' }],
      });
      assert.equal(extension.deletes.length, 1);
      assert.equal(extension.deletes[0].method, 'DELETE');
      assert.equal(extension.deletes[0].sessionId, 'mock-cleanup');
    } finally {
      await extension.close();
    }
  });

  it('reports a skipped backend with null deltas and n/a Markdown cells', async () => {
    const extension = await startMockMcpServer({
      label: 'single-backend',
      includeHandoff: true,
      sse: true,
    });
    try {
      const report = await runEvalSuite({
        extensionUrl: extension.url,
        tasks: [{ name: 'target', url: 'https://fixture.example/form' }],
      });
      assert.equal(report.backends.selenium.skipped, true);
      assert.equal(report.backends.extension.skipped, false);
      assert.equal(report.comparison.successRateDelta, null);
      assert.equal(report.comparison.p50LatencyDeltaMs, null);
      assert.equal(report.comparison.meanLatencyDeltaMs, null);
      assert.equal(report.comparison.snapshotCharsDelta, null);
      assert.equal(report.comparison.snapshotTokensDelta, null);
      assert.equal(report.comparison.screenshotBytesDelta, null);
      assert.equal(report.comparison.handoffAvailable.selenium, null);
      assert.equal(report.comparison.handoffAvailable.extension, true);

      const markdown = formatMarkdownReport(report);
      assert.match(markdown, /\| Endpoint \| skipped \| http:\/\//);
      assert.match(markdown, /\| Success rate \| n\/a \| 100\.0% \(9\/9\) \|/);
      assert.match(markdown, /\| Flow success rate \| n\/a \| 100\.0% \|/);
      assert.match(markdown, /\| Latency p50 \(ms\) \| n\/a \|/);
      assert.match(markdown, /\| Handoff available \| n\/a \| yes \|/);
      assert.match(markdown, /\| target \| browser_navigate \| n\/a \| pass/);
      assert.ok(!markdown.includes('0.0% (0/0)'));
      assert.ok(!markdown.includes('| 0.00 |'));
    } finally {
      await extension.close();
    }
  });

  it('parses CLI arguments and rejects conflicting --json / --markdown', () => {
    const parsed = parseCliArgs([
      '--selenium-url', 'http://selenium.example/mcp',
      '--extension-url', 'http://extension.example/mcp',
      '--target-url', 'https://fixture.example/form',
      '--timeout-ms', '1500',
      '--json',
    ]);
    assert.equal(parsed.seleniumUrl, 'http://selenium.example/mcp');
    assert.equal(parsed.extensionUrl, 'http://extension.example/mcp');
    assert.equal(parsed.targetUrl, 'https://fixture.example/form');
    assert.equal(parsed.timeoutMs, 1500);
    assert.equal(parsed.jsonOnly, true);
    assert.equal(parsed.markdownOnly, false);

    const help = parseCliArgs(['--help']);
    assert.equal(help.help, true);

    assert.throws(
      () => parseCliArgs(['--json', '--markdown']),
      /--json and --markdown cannot be used together/,
    );
    assert.throws(
      () => parseCliArgs(['--timeout-ms', '0']),
      /--timeout-ms must be a positive number/,
    );
    assert.throws(
      () => parseCliArgs(['--timeout-ms', 'nope']),
      /--timeout-ms must be a positive number/,
    );
  });

  it('pickRpcMessage ignores non-response SSE frames, including matching ids', () => {
    const serverRequest = { jsonrpc: '2.0', id: 7, method: 'roots/list', params: {} };
    const response = { jsonrpc: '2.0', id: 7, result: { content: [] } };
    assert.deepEqual(pickRpcMessage([serverRequest, response], 7), response);
    assert.deepEqual(pickRpcMessage([serverRequest], 7), null);
  });

  it('handles SSE streams that prepend server-initiated requests', async () => {
    const extension = await startMockMcpServer({
      label: 'sse-shadow',
      includeHandoff: true,
      sse: true,
      prependSseRequest: true,
    });
    try {
      const report = await runEvalSuite({
        extensionUrl: extension.url,
        tasks: [{ name: 'sse', url: 'https://fixture.example/form' }],
      });
      assert.equal(report.backends.extension.skipped, false);
      assert.equal(report.backends.extension.passed, 9);
      assert.equal(report.backends.extension.successRate, 1);
    } finally {
      await extension.close();
    }
  });
});
