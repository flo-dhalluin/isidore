import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

/**
 * The web UI renders agent output with templates/_markdown.js, included in a
 * page that defines esc() first (task.html / index.html). Load the renderer
 * into a VM with the same esc() and exercise mdToHtml directly.
 */
const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const source = readFileSync(join(import.meta.dirname, "..", "templates", "_markdown.js"), "utf8");
const context = vm.createContext({ esc });
vm.runInContext(`${source}\nthis.mdToHtml = mdToHtml;`, context);
const mdToHtml = (context as { mdToHtml: (src: string) => string }).mdToHtml;

const anchor = (url: string): string =>
  `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;

test("bare http(s) URLs become clickable links", () => {
  const html = mdToHtml("PR opened: https://github.com/flo-dhalluin/isidore/pull/49");
  assert.ok(html.includes(anchor("https://github.com/flo-dhalluin/isidore/pull/49")));
  assert.ok(mdToHtml("http://example.com/x").includes(anchor("http://example.com/x")));
});

test("trailing prose punctuation stays outside the link", () => {
  const html = mdToHtml("See https://example.com/a.");
  assert.ok(html.includes(anchor("https://example.com/a") + "."));
  for (const p of [",", ";", ":", "!", "?"]) {
    assert.ok(mdToHtml(`go https://example.com/a${p}`).includes(anchor("https://example.com/a") + p), p);
  }
});

test("parenthesised URLs keep the closing paren outside; balanced parens stay in", () => {
  assert.ok(mdToHtml("(https://example.com/a)").includes(anchor("https://example.com/a") + ")"));
  const wiki = "https://en.wikipedia.org/wiki/Foo_(bar)";
  assert.ok(mdToHtml(`see ${wiki}`).includes(anchor(wiki)));
  // Unbalanced closer after a balanced pair: only the extra one is trimmed.
  assert.ok(mdToHtml(`(${wiki})`).includes(anchor(wiki) + ")"));
});

test("query-string ampersands survive escaping inside the href", () => {
  const html = mdToHtml("https://example.com/a?b=1&c=2");
  assert.ok(html.includes(anchor("https://example.com/a?b=1&amp;c=2")));
  assert.equal((html.match(/<a /g) ?? []).length, 1);
});

test("underscores in bare URLs are not turned into emphasis", () => {
  const url = "https://example.com/a_b_c";
  const html = mdToHtml(url);
  assert.ok(html.includes(anchor(url)));
  assert.ok(!html.includes("<em>"));
});

test("markdown links and angle autolinks still work, without double-linking", () => {
  const md = mdToHtml("[the PR](https://example.com/pr)");
  assert.ok(md.includes('<a href="https://example.com/pr"'));
  assert.equal((md.match(/<a /g) ?? []).length, 1);
  const angle = mdToHtml("<https://example.com/a?b=1&c=2>");
  assert.ok(angle.includes(anchor("https://example.com/a?b=1&amp;c=2")));
  assert.equal((angle.match(/<a /g) ?? []).length, 1);
});

test("URLs inside code spans and fenced blocks are left alone", () => {
  const inline = mdToHtml("run `curl https://example.com/a` now");
  assert.ok(inline.includes("<code>curl https://example.com/a</code>"));
  assert.ok(!inline.includes("<a "));
  const fenced = mdToHtml("```\nhttps://example.com/a\n```");
  assert.ok(fenced.includes("https://example.com/a"));
  assert.ok(!fenced.includes("<a "));
});

test("unsafe schemes are still refused in markdown links", () => {
  assert.ok(mdToHtml("[x](javascript:alert(1))").includes('href="#"'));
  // Bare linkification only ever matches http(s), never javascript:/data:.
  assert.ok(!mdToHtml("javascript:alert(1)").includes("<a "));
  assert.ok(!mdToHtml("data:text/html,<script>").includes("<a "));
});

test("quotes around a URL are prose, not part of the href", () => {
  const html = mdToHtml('"https://example.com/a"');
  assert.ok(html.includes("&quot;" + anchor("https://example.com/a") + "&quot;"));
});

test("non-http schemes and host-less URLs are not linkified", () => {
  assert.ok(!mdToHtml("ftp://example.com/a").includes("<a "));
  assert.ok(!mdToHtml("https://").includes("<a "));
});

test("multiple bare URLs in one paragraph each get their own link", () => {
  const html = mdToHtml("a https://one.example/x and https://two.example/y done");
  assert.ok(html.includes(anchor("https://one.example/x")));
  assert.ok(html.includes(anchor("https://two.example/y")));
  assert.equal((html.match(/<a /g) ?? []).length, 2);
});

test("URL schemes are matched case-insensitively", () => {
  const bare = mdToHtml("open HTTPS://EXAMPLE.COM/Path now");
  assert.ok(bare.includes(anchor("HTTPS://EXAMPLE.COM/Path")));
  const angle = mdToHtml("<HTTP://example.com/x>");
  assert.ok(angle.includes(anchor("HTTP://example.com/x")));
  assert.equal((angle.match(/<a /g) ?? []).length, 1);
});
