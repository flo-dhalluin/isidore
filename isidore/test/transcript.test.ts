import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { findConversationTranscript } from "../src/transcript.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "isidore-transcript-"));
  const id = "t_abc123";
  const sessions = join(root, id, "sessions");
  mkdirSync(sessions, { recursive: true });
  return { root, id, sessions, path: join(sessions, "conversation.jsonl") };
}

function writeSession(path: string, id: string, entries: unknown[] = []): void {
  const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dirname(dirname(path)) };
  writeFileSync(path, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

test("finds only the exact conversation session and preserves raw tool payloads", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const args = { command: "x".repeat(1000), nested: { secret: "complete arguments" } };
  const reply = "complete tool reply ".repeat(100);
  writeSession(f.path, f.id, [
    { type: "message", id: "a", parentId: null, timestamp: "", message: { role: "assistant", content: [{ type: "toolCall", id: "call1", name: "bash", arguments: args }] } },
    { type: "message", id: "b", parentId: "a", timestamp: "", message: { role: "toolResult", toolCallId: "call1", toolName: "bash", content: [{ type: "text", text: reply }] } },
  ]);
  writeSession(join(f.sessions, "other.jsonl"), "t_other999");

  assert.equal(findConversationTranscript(f.root, f.id), f.path);
  assert.equal(findConversationTranscript(f.root, "t_missing1"), null);
  const raw = readFileSync(f.path, "utf8");
  assert.ok(raw.includes("complete arguments"));
  assert.ok(raw.includes(reply));
  const records = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records[1].message.content[0].arguments, args);
  assert.equal(records[2].message.content[0].text, reply);
});

test("conversation header exposes an explicit transcript download link", () => {
  const template = readFileSync(new URL("../templates/task.html", import.meta.url), "utf8");
  assert.match(template, /<a class="button ghost" id="transcript" hidden download/);
  assert.match(template, /\$\("transcript"\)\.href = "\/api\/tasks\/"/);
});

test("rejects traversal, missing sessions, and symlinked session directories", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeSession(f.path, f.id);
  assert.equal(findConversationTranscript(f.root, "../secret"), null);
  assert.equal(findConversationTranscript(f.root, "t_/etc"), null);

  const linked = fixture();
  t.after(() => rmSync(linked.root, { recursive: true, force: true }));
  rmSync(linked.sessions, { recursive: true, force: true });
  symlinkSync(f.sessions, linked.sessions, "dir");
  assert.equal(findConversationTranscript(linked.root, linked.id), null);
});
