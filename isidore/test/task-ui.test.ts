import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const template = readFileSync(join(import.meta.dirname, "..", "templates", "task.html"), "utf8");

function extractFunction(name: string): string {
  const start = template.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists in task.html`);
  const end = template.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `${name} has a complete body`);
  return template.slice(start, end + 3);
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
