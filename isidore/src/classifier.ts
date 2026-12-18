/**
 * Server-side task classifier: asks an OpenRouter model to pick one of the
 * configured category ids for a turn. All failures degrade to a deterministic
 * fallback (current/default category, confidence 0) and never throw, so a
 * flaky classifier can never break task creation or turn execution.
 */

import {
  buildClassifierPrompt,
  findCategory,
  type CategoriesConfig,
} from "./categories.ts";

export const OPENROUTER_CHAT_COMPLETIONS_URL =
  "https://openrouter.ai/api/v1/chat/completions";

export interface ClassificationResult {
  category: string;
  confidence: number;
  source: "classifier" | "default" | "fallback";
  warning?: string;
}

/** Minimal, text-only view of an earlier turn used for classifier context. */
export interface HistoryTurn {
  prompt: string;
  output?: string | null;
  imageCount?: number;
}

export interface ClassifyTurnOptions {
  prompt: string;
  history?: HistoryTurn[];
  currentCategory?: string | null;
  categories: CategoriesConfig;
  apiKey: string | null | undefined;
  imageCount?: number;
  fetchFn?: typeof fetch;
}

/** Function shape accepted by Runner, allowing fake classifiers in tests. */
export interface ClassifierFn {
  (opts: ClassifyTurnOptions): Promise<ClassificationResult>;
}

function imageNote(imageCount: number | undefined): string {
  if (typeof imageCount !== "number" || !Number.isFinite(imageCount)) return "";
  const count = Math.floor(imageCount);
  if (count <= 0) return "";
  return `[user attached ${count} image(s)]`;
}

function truncateTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  const budget = maxChars - 1;
  let start = text.length - budget;
  // Avoid starting on a lone low surrogate when clipping mid-emoji.
  if (start > 0) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return `…${text.slice(start)}`;
}

/**
 * Build a bounded, text-only transcript excerpt. Only `prompt`, `output` and
 * `imageCount` are read from each turn: runtime extras such as tool args,
 * credentials, tokens or env values are never included. When the transcript
 * exceeds `maxChars`, the oldest text is dropped so recent context is kept.
 */
export function buildHistoryExcerpt(
  turns: HistoryTurn[],
  maxChars: number,
): string {
  if (!Array.isArray(turns) || !Number.isFinite(maxChars) || maxChars <= 0) {
    return "";
  }
  const blocks: string[] = [];
  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue;
    const prompt = typeof turn.prompt === "string" ? turn.prompt : "";
    const note = imageNote(turn.imageCount);
    if (prompt !== "" || note !== "") {
      blocks.push(note ? `User: ${prompt} ${note}`.trimEnd() : `User: ${prompt}`);
    }
    if (typeof turn.output === "string" && turn.output.trim() !== "") {
      blocks.push(`Assistant: ${turn.output}`);
    }
  }
  const text = blocks.join("\n");
  return text.length <= maxChars ? text : truncateTail(text, maxChars);
}

function fallbackResult(
  category: string,
  warning: string,
): ClassificationResult {
  return { category, confidence: 0, source: "fallback", warning };
}

function isTimeoutError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; code?: unknown; message?: unknown };
    if (record.name === "TimeoutError" || record.name === "AbortError") {
      return true;
    }
    if (
      record.code === "UND_ERR_HEADERS_TIMEOUT" ||
      record.code === "UND_ERR_BODY_TIMEOUT" ||
      record.code === "ETIMEDOUT"
    ) {
      return true;
    }
    if (
      typeof record.message === "string" &&
      /timeout|timed out|aborted/i.test(record.message)
    ) {
      return true;
    }
  }
  return false;
}

function extractMessageContent(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (!first || typeof first !== "object") return undefined;
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return undefined;
  return (message as { content?: unknown }).content;
}

/**
 * Classify a turn into one configured category. Never throws: missing API
 * keys, timeouts, HTTP failures, malformed responses and unknown category ids
 * all return a `source: "fallback"` result carrying the current (or default)
 * category. Warnings never contain the API key or other secret values.
 */
export async function classifyTurn(
  opts: ClassifyTurnOptions,
): Promise<ClassificationResult> {
  const {
    prompt,
    history = [],
    currentCategory = null,
    categories,
    apiKey,
    imageCount,
    fetchFn,
  } = opts;
  const fallbackCategory = currentCategory ?? categories.default_category;
  const fallback = (warning: string) =>
    fallbackResult(fallbackCategory, warning);

  try {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      return fallback("classifier API key is not configured");
    }

    const systemPrompt = buildClassifierPrompt(categories, currentCategory);
    const historyExcerpt = buildHistoryExcerpt(
      history,
      categories.classifier.max_context_chars,
    );
    const currentNote = imageNote(imageCount);
    const currentInput = currentNote
      ? `${prompt}\n${currentNote}`
      : prompt;
    const userContent = historyExcerpt
      ? `Conversation history:\n${historyExcerpt}\n\nCurrent user input:\n${currentInput}`
      : currentInput;

    const doFetch = fetchFn ?? fetch;
    let response: Response;
    try {
      response = await doFetch(OPENROUTER_CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: categories.classifier.model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
          temperature: 0,
          max_tokens: 80,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(categories.classifier.timeout_ms),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        return fallback(
          `classifier request timed out after ${categories.classifier.timeout_ms}ms`,
        );
      }
      return fallback("classifier request failed");
    }

    if (!response.ok) {
      return fallback(`classifier request failed with HTTP ${response.status}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return fallback("classifier returned invalid JSON");
    }

    const content = extractMessageContent(payload);
    if (typeof content !== "string") {
      return fallback("classifier response missing message content");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return fallback("classifier returned unparseable JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fallback("classifier returned a non-object JSON response");
    }

    const record = parsed as Record<string, unknown>;
    const category = record.category;
    if (typeof category !== "string" || !findCategory(categories, category)) {
      return fallback("classifier returned an unknown category");
    }

    const rawConfidence = record.confidence;
    if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence)) {
      return fallback("classifier returned an invalid confidence");
    }
    const confidence = Math.min(1, Math.max(0, rawConfidence));

    return { category, confidence, source: "classifier" };
  } catch {
    return fallback("classifier failed unexpectedly");
  }
}
