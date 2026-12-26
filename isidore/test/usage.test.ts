import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { persistSubagentSession, SUBAGENT_TRANSCRIPT_ENTRY } from "../src/subagent-extension.ts";
import { emptyConversationUsage, usageFromEntries, usageFromTranscriptJsonl } from "../src/usage.ts";

function usage(input: number, output: number, cost: number, provider = true) {
  return {
    input,
    output,
    cacheRead: 2,
    cacheWrite: 3,
    reasoning: 1,
    totalTokens: input + output + 5,
    cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100, total: cost, totalFromProvider: provider },
  };
}

const assistant = (id: string, value: unknown) => ({
  type: "message",
  id,
  message: { role: "assistant", provider: "openrouter", model: "mistralai/mistral-5-flash", usage: value, content: [] },
});

test("aggregates main and subagent tokens and authoritative OpenRouter total cost", () => {
  const result = usageFromEntries([
    assistant("main", usage(10, 20, 0.125)),
    { type: "usage", kind: "subagent", usage: usage(30, 40, 0.25) },
    { type: "usage", kind: "subagent", usage: usage(50, 60, 0.5) },
    {
      type: "custom",
      customType: "isidore.subagent.transcript",
      data: { entries: [assistant("nested", usage(1000, 1000, 999))] },
    },
  ]);
  assert.equal(result.main.total_tokens, 35);
  assert.equal(result.subagents.total_tokens, 190);
  assert.equal(result.total.total_tokens, 225);
  assert.equal(result.total.input, 90);
  assert.equal(result.total.output, 120);
  assert.equal(result.total.cache_read, 6);
  assert.equal(result.total.cache_write, 9);
  assert.equal(result.total.reasoning, 3);
  // Component costs are deliberately absurd: cost.total must remain authoritative.
  assert.equal(result.total.cost_usd, 0.875);
  assert.equal(result.total.provider_reported, true);
  assert.equal(result.currency, "USD");
});

test("marks mixed provider and catalog-estimated costs as not fully provider-reported", () => {
  const result = usageFromEntries([
    assistant("main", usage(10, 20, 0.125, true)),
    { type: "usage", kind: "subagent", usage: usage(30, 40, 0.25, false) },
  ]);
  assert.equal(result.main.provider_reported, true);
  assert.equal(result.subagents.provider_reported, false);
  assert.equal(result.total.provider_reported, false);
  assert.equal(result.total.cost_usd, 0.375);
  assert.equal(emptyConversationUsage().total.provider_reported, false);
});

test("includes tool and compaction usage once and ignores a partial final line", () => {
  const complete = [
    assistant("main", usage(10, 20, 0.1)),
    { type: "message", message: { role: "toolResult", usage: usage(1, 2, 0.01) } },
    { type: "compaction", usage: usage(3, 4, 0.02) },
    { type: "branch_summary", usage: usage(5, 6, 0.03) },
  ];
  const jsonl = complete.map((entry) => JSON.stringify(entry)).join("\n") + '\n{"type":"message","message":';
  const result = usageFromTranscriptJsonl(jsonl);
  assert.equal(result.main.total_tokens, 35 + 8 + 12 + 16);
  assert.equal(result.total.cost_usd, 0.16);
  assert.throws(() => usageFromTranscriptJsonl('{bad}\n{"type":"usage"}'), /line 1/);
});

test("persists complete child transcripts and separate subagent usage in the parent", () => {
  const parent = SessionManager.inMemory("/tmp/parent");
  const child = SessionManager.inMemory("/tmp/child");
  child.appendMessage({ role: "user", content: "inspect", timestamp: Date.now() } as never);
  child.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "/tmp/a", offset: 1, limit: 500 } }],
    api: "openai-completions",
    provider: "openrouter",
    model: "mistralai/mistral-5-flash",
    usage: usage(11, 12, 0.125),
    stopReason: "toolUse",
    timestamp: Date.now(),
  } as never);
  child.appendMessage({
    role: "toolResult",
    toolCallId: "call1",
    toolName: "read",
    content: [{ type: "text", text: "full child tool reply" }],
    isError: false,
    timestamp: Date.now(),
  } as never);

  child.appendUsage("cache_warm", "openrouter", "mistralai/mistral-5-flash", usage(1, 2, 0.01) as never);

  persistSubagentSession(parent, child, { agent: "worker", task: "inspect file", model: "openrouter/mistralai/mistral-5-flash" });
  const entries = parent.getEntries() as unknown as Array<Record<string, any>>;
  const transcript = entries.find((entry) => entry.customType === SUBAGENT_TRANSCRIPT_ENTRY);
  assert.ok(transcript);
  assert.equal(transcript.data.entries.length, 4);
  assert.equal(transcript.data.entries[1].message.content[0].arguments.limit, 500);
  assert.equal(transcript.data.entries[2].message.content[0].text, "full child tool reply");
  const usageEntries = entries.filter((entry) => entry.type === "usage");
  assert.equal(usageEntries.length, 2);
  assert.ok(usageEntries.every((entry) => entry.kind === "subagent"));
  const totals = usageFromEntries(entries);
  assert.equal(totals.main.total_tokens, 0);
  assert.equal(totals.subagents.total_tokens, 36);
  assert.equal(totals.total.cost_usd, 0.135);
});
