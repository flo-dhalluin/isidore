import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const template = readFileSync(join(import.meta.dirname, "..", "templates", "task.html"), "utf8");
const indexTemplate = readFileSync(join(import.meta.dirname, "..", "templates", "index.html"), "utf8");

function extractFunction(name: string, source: string = template): string {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists in template`);
  if (start >= 6 && source.slice(start - 6, start) === "async ") start -= 6;
  const end = source.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `${name} has a complete body`);
  return source.slice(start, end + 3);
}

const context = vm.createContext({
  openTools: new Set<string>(),
  esc: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
  )),
});
vm.runInContext(`${extractFunction("formatToolArgs")}\n${extractFunction("toolList")}`, context);
const formatToolArgs = context.formatToolArgs as (args: unknown) => string;
const toolList = context.toolList as (task: any) => string;

test("expanded tool calls pretty-print nested JSON and escape its contents", () => {
  const args = {
    command: "printf '<img src=x onerror=alert(1)>'",
    options: { recursive: true, retries: 2 },
    long: "x".repeat(500),
  };
  const html = toolList({
    id: "t_tool",
    tool_calls: [{ name: "bash", args: JSON.stringify(args), status: "ok", duration_ms: 12 }],
  });

  assert.ok(html.includes('<pre class="tool-args">{'));
  assert.ok(html.includes('\n  &quot;options&quot;: {\n    &quot;recursive&quot;: true,\n    &quot;retries&quot;: 2\n  }'));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes('<div class="tool-head">'));
});

test("tool argument formatting retains legacy non-JSON values", () => {
  const truncated = `{"command":"${"x".repeat(240)}…`;
  assert.equal(formatToolArgs(truncated), truncated);
  assert.equal(formatToolArgs(undefined), "");
  assert.equal(formatToolArgs({ nested: { value: 1 } }), '{\n  "nested": {\n    "value": 1\n  }\n}');
});

test("tool argument layout wraps long values instead of creating horizontal overflow", () => {
  const argsStyle = template.match(/\.tool \.tool-args \{([^}]+)\}/)?.[1] || "";
  assert.match(argsStyle, /min-width:\s*0/);
  assert.match(argsStyle, /max-width:\s*100%/);
  assert.match(argsStyle, /white-space:\s*pre-wrap/);
  assert.match(argsStyle, /overflow-wrap:\s*anywhere/);
  assert.match(argsStyle, /overflow-x:\s*hidden/);
  assert.match(template, /\.tool \{ display: grid; gap: \.35rem; min-width: 0;/);
});

test("browser_handoff approval card renders noVNC handoff UI with escaped instructions", () => {
  const context = vm.createContext({
    openTools: new Set<string>(),
    esc: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
    )),
  });
  vm.runInContext(extractFunction("approvalCard"), context);
  const approvalCard = context.approvalCard as (a: any) => string;
  const html = approvalCard({
    id: "abcdef123456",
    task_id: "t_handoff",
    kind: "browser_handoff",
    tool_name: "browser_handoff",
    summary: "Complete 2FA <script>alert(1)</script>",
    summary_source: "agent",
    status: "pending",
    handoff: { task_id: "t_handoff", mode: "handoff", instructions: "Type the code <b>now</b>" },
  });
  assert.match(html, /class="approval handoff-card"/);
  assert.match(html, /HANDOFF · interactive/);
  assert.match(html, /⚠️ description provided by the agent — not verified by isidore/);
  assert.match(html, /Complete 2FA &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Type the code &lt;b&gt;now&lt;\/b&gt;/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>now</b>"));
  assert.match(html, /<iframe class="handoff-iframe" data-handoff-task="t_handoff" data-handoff-id="abcdef123456"/);
  assert.match(html, /data-approve="abcdef123456">Done — return control</);
  assert.match(html, /data-deny="abcdef123456">Cancel handoff</);
});

test("renderApprovals preserves mounted handoff iframes when the pending list is unchanged", async () => {
  let innerWrites = 0;
  let inner = "";
  const frames = [{ dataset: { handoffTask: "t_handoff", handoffId: "abcdef123456" }, src: "" }];
  const context = vm.createContext({
    openTools: new Set<string>(),
    lastApprovalsSig: null,
    TOKEN: "",
    esc: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
    )),
    $: () => ({
      set innerHTML(value: string) { innerWrites += 1; inner = value; },
      get innerHTML() { return inner; },
    }),
    document: {
      querySelectorAll: (selector: string) => (selector === "iframe.handoff-iframe" ? frames : []),
    },
    fetch: async () => ({ ok: true, json: async () => ({ token: "live-token" }) }),
    api: async () => ({}),
    alert: () => {},
    refreshApprovals: () => {},
  });
  vm.runInContext(`${extractFunction("approvalCard")}\n${extractFunction("renderApprovals")}`, context);
  const renderApprovals = context.renderApprovals as (list: any[]) => void;
  const approval = {
    id: "abcdef123456",
    task_id: "t_handoff",
    kind: "browser_handoff",
    summary: "Complete 2FA",
    status: "pending",
    handoff: { task_id: "t_handoff", instructions: "Enter code" },
  };
  renderApprovals([approval]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(innerWrites, 1);
  assert.match(inner, /class="approval handoff-card"/);
  const mountedSrc = frames[0].src;
  assert.equal(mountedSrc, "/api/tasks/t_handoff/browser/viewer?token=live-token");

  // The 2s approval poll re-renders the same pending list: no innerHTML rewrite and no iframe reload.
  renderApprovals([{ ...approval }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(innerWrites, 1);
  assert.equal(frames[0].src, mountedSrc);

  // A changed list (resolved/removed) does re-render.
  renderApprovals([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(innerWrites, 2);
  assert.equal(inner, "");
});

test("task page tracks activeTurnTaskId for browser watch requests and refreshes tokens", async () => {
  assert.match(template, /let activeTurnTaskId = ROOT;/);
  assert.match(template, /activeTurnTaskId = \(last && last\.id\)/);
  assert.match(template, /pendingHandoff\.task_id\) activeTurnTaskId = pendingHandoff\.task_id/);
  assert.match(template, /encodeURIComponent\(activeTurnTaskId \|\| ROOT\) \+ "\/browser\/status"/);
  assert.match(template, /encodeURIComponent\(taskId\) \+ "\/browser\/live-view-token"/);
  assert.match(template, /handoff-error/);

  let calls: Array<{ path: string; opts: any }> = [];
  const iframe: any = { dataset: {}, hidden: true, src: "" };
  const context = vm.createContext({
    ROOT: "t_root",
    encodeURIComponent,
    Date,
    $: (id: string) => (id === "browser-watch-iframe" ? iframe : {}),
    api: async (path: string, opts: any) => {
      calls.push({ path, opts });
      return { token: `tok-${calls.length}`, expiresAt: Date.now() + 300_000 };
    },
  });
  vm.runInContext(
    `let activeTurnTaskId = "t_turn"; let watchTokenIssuedAt = 0; let watchTokenExpiresAt = 0;\n${extractFunction("loadBrowserWatchIframe")}`,
    context,
  );
  const load = context.loadBrowserWatchIframe as (force?: boolean) => Promise<void>;

  await load(true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/tasks/t_turn/browser/live-view-token");
  assert.match(iframe.src, /\/api\/tasks\/t_turn\/browser\/viewer\?token=tok-1/);

  // Fresh cached token is reused when not forced.
  await load(false);
  assert.equal(calls.length, 1);

  // A token older than 240s is refreshed instead of reused forever.
  vm.runInContext("watchTokenIssuedAt = Date.now() - 241000;", context);
  await load(false);
  assert.equal(calls.length, 2);
  assert.match(iframe.src, /token=tok-2/);
});

test("index approvalCard renders a clear browser handoff card with escaped content", () => {
  const context = vm.createContext({
    esc: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
    )),
    encodeURIComponent,
  });
  vm.runInContext(extractFunction("approvalCard", indexTemplate), context);
  const approvalCard = context.approvalCard as (a: any) => string;
  const html = approvalCard({
    id: "abcdef123456",
    task_id: "t_turn",
    root_id: "t_root/../x",
    kind: "browser_handoff",
    tool_name: "browser_handoff",
    summary: "Complete 2FA <script>alert(1)</script>",
    summary_source: "agent",
    status: "pending",
    handoff: { instructions: "Type <b>code</b>" },
  });
  assert.match(html, /Browser handoff required/);
  assert.match(html, /href="\/tasks\/t_root%2F..%2Fx"/);
  assert.match(html, /Done — return control/);
  assert.match(html, /Cancel handoff/);
  assert.match(html, /Complete 2FA &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Type &lt;b&gt;code&lt;\/b&gt;/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>code</b>"));
});
