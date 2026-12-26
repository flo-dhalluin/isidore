import { readFileSync } from "node:fs";

export interface UsageTotal {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  /** Reasoning is a subset of output, not an additional amount to sum. */
  reasoning: number;
  total_tokens: number;
  /** Best available total: OpenRouter-reported billing when available, otherwise catalog estimate. */
  cost_usd: number;
  /** True only when every contributing call has provider-reported total cost. */
  provider_reported: boolean;
}

export interface ConversationUsage {
  currency: "USD";
  main: UsageTotal;
  subagents: UsageTotal;
  total: UsageTotal;
}

interface MutableTotal {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
  providerReported: boolean;
  hasUsage: boolean;
}

type Entry = Record<string, unknown>;

const emptyMutable = (): MutableTotal => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 0,
  cost: 0,
  providerReported: true,
  hasUsage: false,
});

const number = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

function record(value: unknown): Entry | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Entry)
    : null;
}

function add(total: MutableTotal, value: unknown): void {
  const usage = record(value);
  if (!usage) return;
  const cost = record(usage.cost);
  total.input += number(usage.input);
  total.output += number(usage.output);
  total.cacheRead += number(usage.cacheRead);
  total.cacheWrite += number(usage.cacheWrite);
  total.reasoning += number(usage.reasoning);
  total.totalTokens += typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)
    ? number(usage.totalTokens)
    : number(usage.input) + number(usage.output) + number(usage.cacheRead) + number(usage.cacheWrite);
  // cost.total is authoritative. In particular, do not reconstruct OpenRouter's
  // billed total from catalog-derived input/output/cache component costs.
  total.cost += number(cost?.total);
  total.providerReported = total.providerReported && cost?.totalFromProvider === true;
  total.hasUsage = true;
}

function sum(...totals: MutableTotal[]): MutableTotal {
  const result = emptyMutable();
  for (const total of totals) {
    result.input += total.input;
    result.output += total.output;
    result.cacheRead += total.cacheRead;
    result.cacheWrite += total.cacheWrite;
    result.reasoning += total.reasoning;
    result.totalTokens += total.totalTokens;
    result.cost += total.cost;
    result.providerReported = result.providerReported && total.providerReported;
    result.hasUsage = result.hasUsage || total.hasUsage;
  }
  return result;
}

function publicTotal(total: MutableTotal): UsageTotal {
  return {
    input: total.input,
    output: total.output,
    cache_read: total.cacheRead,
    cache_write: total.cacheWrite,
    reasoning: total.reasoning,
    total_tokens: total.totalTokens,
    cost_usd: total.cost,
    provider_reported: total.hasUsage && total.providerReported,
  };
}

function result(main: MutableTotal, subagents: MutableTotal): ConversationUsage {
  return {
    currency: "USD",
    main: publicTotal(main),
    subagents: publicTotal(subagents),
    total: publicTotal(sum(main, subagents)),
  };
}

export function emptyConversationUsage(): ConversationUsage {
  return result(emptyMutable(), emptyMutable());
}

/** Parse newline-delimited session entries. A worker may be appending the last
 * line while the UI refreshes, so an incomplete final line is ignored. */
export function parseTranscriptJsonl(jsonl: string): Entry[] {
  const lines = jsonl.split("\n");
  const entries: Entry[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const entry = record(JSON.parse(line));
      if (entry) entries.push(entry);
    } catch (error) {
      if (index === lines.length - 1 || lines.slice(index + 1).every((rest) => !rest.trim())) break;
      throw new Error(`invalid transcript JSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return entries;
}

/**
 * Aggregate only top-level session usage. Subagent messages live inside a
 * custom transcript entry and are accounted through separate top-level usage
 * entries, so recursively walking custom data would double count them.
 */
export function usageFromEntries(entries: readonly Entry[]): ConversationUsage {
  const main = emptyMutable();
  const subagents = emptyMutable();
  for (const entry of entries) {
    if (entry.type === "usage") {
      add(entry.kind === "subagent" ? subagents : main, entry.usage);
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      add(main, entry.usage);
      continue;
    }
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (!message) continue;
    if (message.role === "assistant" || message.role === "toolResult") add(main, message.usage);
  }
  return result(main, subagents);
}

export function usageFromTranscriptJsonl(jsonl: string): ConversationUsage {
  return usageFromEntries(parseTranscriptJsonl(jsonl));
}

export function readConversationUsage(path: string): ConversationUsage {
  return usageFromTranscriptJsonl(readFileSync(path, "utf8"));
}
