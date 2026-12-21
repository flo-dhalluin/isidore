/**
 * Task categories: config-driven bundles of model, thinking level, prompt
 * addendum and tool filter. The config is service-side and read-only to
 * tasks; humans edit it through the web-UI profile editor (categories-api.ts
 * + CategoriesStore) or by hand. Validation fails fast at load time and on
 * every save.
 */

import { readFileSync } from "node:fs";
import {
  DECISION_MODEL_WHITELIST,
  DEFAULT_DECISION_MODEL,
  MODEL_WHITELIST,
} from "./models.ts";
import type { CollectionRegistry } from "./collections.ts";
import type { ResolvedTool } from "./tools.ts";

export type CategorySource = "user" | "classifier" | "default" | "inherited";
export type ReclassifyPolicy = "first-turn" | "every-turn" | "every-n-turns";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface CategoryToolFilter {
  allow: "*" | string[];
  deny?: string[];
}

export interface CategoryDef {
  id: string;
  description: string;
  model: string;
  thinking_level: ThinkingLevel;
  prompt_append: string;
  tools: CategoryToolFilter;
}

export interface ClassifierConfig {
  model: string;
  timeout_ms: number;
  max_context_chars: number;
  reclassify: ReclassifyPolicy;
  n_turns: number;
  switch_threshold: number;
}

export interface CategoriesConfig {
  version: 1;
  default_category: string;
  classifier: ClassifierConfig;
  categories: CategoryDef[];
}

export const DEFAULT_CLASSIFIER: ClassifierConfig = {
  model: DEFAULT_DECISION_MODEL,
  timeout_ms: 8000,
  max_context_chars: 4000,
  reclassify: "every-turn",
  n_turns: 3,
  switch_threshold: 0.7,
};

const CATEGORY_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const TOOL_NAME_RE = /^(?:builtin:)?[a-z][a-z0-9_-]{0,63}$/;
/**
 * Collection selector: `collection:<name>` (or `collection:<col_id>`). Matches
 * every member tool of the collection at spawn time, so a category can allow
 * a whole dynamic tool set authored through the tool-authoring MCP. The
 * collection id form (col_ + hex) also matches the name pattern.
 */
const COLLECTION_SELECTOR_RE = /^collection:[a-z][a-z0-9_-]{0,63}$/;
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);
const RECLASSIFY_POLICIES: ReadonlySet<string> = new Set(["first-turn", "every-turn", "every-n-turns"]);

const TOP_KEYS: ReadonlySet<string> = new Set(["version", "default_category", "classifier", "categories"]);
const CLASSIFIER_KEYS: ReadonlySet<string> = new Set([
  "model",
  "timeout_ms",
  "max_context_chars",
  "reclassify",
  "n_turns",
  "switch_threshold",
]);
const CATEGORY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "description",
  "model",
  "thinking_level",
  "prompt_append",
  "tools",
]);
const TOOL_FILTER_KEYS: ReadonlySet<string> = new Set(["allow", "deny"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`${label}: unknown field "${key}"`);
  }
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function validateModel(
  value: unknown,
  label: string,
  allowedModels: readonly string[] = MODEL_WHITELIST,
  whitelistName = "MODEL_WHITELIST",
): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`${label} must be a non-empty model id`);
  }
  if (!allowedModels.includes(value)) {
    throw new Error(`${label} "${value}" is not in the built-in model whitelist (${whitelistName})`);
  }
  return value;
}

const CLASSIFIER_MODEL_WHITELIST: readonly string[] = [
  ...MODEL_WHITELIST,
  ...DECISION_MODEL_WHITELIST,
];

function parseNumber(
  value: unknown,
  fallback: number,
  label: string,
  opts: { integer?: boolean; positive?: boolean; min?: number; max?: number } = {},
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  if (opts.integer && !Number.isInteger(value)) throw new Error(`${label} must be an integer`);
  if (opts.positive && value <= 0) throw new Error(`${label} must be greater than 0`);
  if (opts.min !== undefined && value < opts.min) throw new Error(`${label} must be >= ${opts.min}`);
  if (opts.max !== undefined && value > opts.max) throw new Error(`${label} must be <= ${opts.max}`);
  return value;
}

function parseToolList(value: unknown, label: string, allowWildcard: boolean): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of tool names`);
  const names: string[] = [];
  for (const item of value) {
    if (allowWildcard && item === "*") {
      throw new Error(`${label}: "*" may only be used as the top-level allow value`);
    }
    if (typeof item !== "string" || (!TOOL_NAME_RE.test(item) && !COLLECTION_SELECTOR_RE.test(item))) {
      throw new Error(
        `${label}: invalid tool name ${JSON.stringify(item)} (must be a tool name, builtin:<name> or collection:<name>)`,
      );
    }
    names.push(item);
  }
  return names;
}

function parseToolFilter(value: unknown, label: string): CategoryToolFilter {
  if (value === undefined) return { allow: "*" };
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  assertKnownKeys(value, TOOL_FILTER_KEYS, label);
  let allow: "*" | string[];
  if (value.allow === undefined || value.allow === "*") {
    allow = "*";
  } else if (Array.isArray(value.allow)) {
    allow = parseToolList(value.allow, `${label}.allow`, true);
  } else {
    throw new Error(`${label}.allow must be "*" or an array of tool names`);
  }
  let deny: string[] | undefined;
  if (value.deny !== undefined) {
    deny = parseToolList(value.deny, `${label}.deny`, false);
  }
  return deny === undefined ? { allow } : { allow, deny };
}

function parseClassifier(value: unknown): ClassifierConfig {
  if (!isObject(value)) throw new Error("classifier must be an object");
  assertKnownKeys(value, CLASSIFIER_KEYS, "classifier");
  const model = validateModel(
    value.model,
    "classifier.model",
    CLASSIFIER_MODEL_WHITELIST,
    "MODEL_WHITELIST or DECISION_MODEL_WHITELIST",
  );
  const timeout_ms = parseNumber(value.timeout_ms, 8000, "classifier.timeout_ms", { integer: true, positive: true });
  const max_context_chars = parseNumber(
    value.max_context_chars,
    4000,
    "classifier.max_context_chars",
    { integer: true, positive: true },
  );
  const reclassify = (value.reclassify ?? "every-turn") as ReclassifyPolicy;
  if (typeof reclassify !== "string" || !RECLASSIFY_POLICIES.has(reclassify)) {
    throw new Error('classifier.reclassify must be one of "first-turn", "every-turn" or "every-n-turns"');
  }
  const n_turns = parseNumber(value.n_turns, 3, "classifier.n_turns", { integer: true, positive: true });
  const switch_threshold = parseNumber(value.switch_threshold, 0.7, "classifier.switch_threshold", {
    min: 0,
    max: 1,
  });
  return { model, timeout_ms, max_context_chars, reclassify, n_turns, switch_threshold };
}

function parseCategory(value: unknown, index: number): CategoryDef {
  const label = `categories[${index}]`;
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  assertKnownKeys(value, CATEGORY_KEYS, label);
  const id = requireNonEmptyString(value.id, `${label}.id`);
  if (!CATEGORY_ID_RE.test(id)) {
    throw new Error(`${label}.id "${id}" must match ^[a-z][a-z0-9_-]{0,63}$`);
  }
  const description = requireNonEmptyString(value.description, `${label} (${id}).description`);
  const model = validateModel(value.model, `${label} (${id}).model`);
  const thinking_level = (value.thinking_level ?? "medium") as ThinkingLevel;
  if (typeof thinking_level !== "string" || !THINKING_LEVEL_SET.has(thinking_level)) {
    throw new Error(
      `${label} (${id}).thinking_level must be one of ${THINKING_LEVELS.join(", ")}`,
    );
  }
  let prompt_append = "";
  if (value.prompt_append !== undefined) {
    if (typeof value.prompt_append !== "string") {
      throw new Error(`${label} (${id}).prompt_append must be a string`);
    }
    prompt_append = value.prompt_append;
  }
  const tools = parseToolFilter(value.tools, `${label} (${id}).tools`);
  return { id, description, model, thinking_level, prompt_append, tools };
}

/** Validate and normalize a parsed categories config object. Throws on invalid input. */
export function parseCategoriesConfig(raw: unknown): CategoriesConfig {
  if (!isObject(raw)) throw new Error("categories config must be a JSON object");
  assertKnownKeys(raw, TOP_KEYS, "categories config");

  if (raw.version !== 1) {
    throw new Error(`categories config version must be 1 (got ${JSON.stringify(raw.version)})`);
  }

  const default_category = requireNonEmptyString(raw.default_category, "default_category");
  const classifier = parseClassifier(raw.classifier);

  if (!Array.isArray(raw.categories)) throw new Error("categories must be an array");
  if (raw.categories.length === 0) throw new Error("categories must not be empty");
  const categories: CategoryDef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.categories.length; index++) {
    const category = parseCategory(raw.categories[index], index);
    if (seen.has(category.id)) throw new Error(`duplicate category id "${category.id}"`);
    seen.add(category.id);
    categories.push(category);
  }
  if (!seen.has(default_category)) {
    throw new Error(`default_category "${default_category}" does not exist in categories`);
  }

  return { version: 1, default_category, classifier, categories };
}

/** Read and validate a categories config file. Throws a descriptive Error on failure. */
export function loadCategories(filePath: string): CategoriesConfig {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to read categories config ${filePath}: ${message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid JSON in categories config ${filePath}: ${message}`);
  }
  try {
    return parseCategoriesConfig(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid categories config ${filePath}: ${message}`);
  }
}

export function findCategory(config: CategoriesConfig, id: string | null | undefined): CategoryDef | undefined {
  if (!id) return undefined;
  return config.categories.find((category) => category.id === id);
}

function toolMatches(tool: ResolvedTool, selector: string, collectionMembers: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const manifest = tool.manifest;
  if (selector.startsWith("collection:")) {
    // Unknown/empty collections expand to the empty set: an allow selector
    // grants nothing (fail closed), a deny selector forbids nothing.
    return collectionMembers.get(selector)?.has(manifest.id) ?? false;
  }
  return selector === manifest.name || selector === manifest.id || selector === `builtin:${manifest.name}`;
}

/**
 * Expand every `collection:<name|id>` selector in the filter to the set of
 * member tool ids, resolved LIVE against the collection registry so tools
 * added to (or removed from) a collection after the category was saved are
 * picked up at the next spawn.
 */
function expandCollectionSelectors(
  filter: CategoryToolFilter,
  collections?: CollectionRegistry,
): ReadonlyMap<string, ReadonlySet<string>> {
  const selectors = [...(filter.allow === "*" ? [] : filter.allow), ...(filter.deny ?? [])];
  const expanded = new Map<string, ReadonlySet<string>>();
  for (const selector of selectors) {
    if (!selector.startsWith("collection:") || expanded.has(selector)) continue;
    const key = selector.slice("collection:".length);
    const collection = collections?.get(key) ?? collections?.list().find((entry) => entry.name === key);
    expanded.set(selector, new Set(collection?.tool_ids ?? []));
  }
  return expanded;
}

function isApprovals(tool: ResolvedTool): boolean {
  const manifest = tool.manifest;
  return manifest.name === "approvals" || manifest.id === "builtin:approvals";
}

/**
 * Apply a category's tool filter to an already-resolved tool set. The filter
 * can only shrink the set (never add tools the registry did not compose).
 * `approvals` is always kept so the human approval gate can never disappear.
 * `collection:<name|id>` selectors expand to the collection's CURRENT member
 * tools (live membership, resolved through the optional collection registry).
 */
export function filterTools(resolved: ResolvedTool[], def?: CategoryDef, collections?: CollectionRegistry): ResolvedTool[] {
  if (!def?.tools) return [...resolved];
  const filter = def.tools;
  const allow = filter.allow ?? "*";
  const deny = filter.deny ?? [];
  const collectionMembers = expandCollectionSelectors(filter, collections);
  return resolved.filter((tool) => {
    if (isApprovals(tool)) return true;
    if (allow !== "*" && !allow.some((selector) => toolMatches(tool, selector, collectionMembers))) return false;
    if (deny.some((selector) => toolMatches(tool, selector, collectionMembers))) return false;
    return true;
  });
}

/**
 * Live categories accessor. The runner, Telegram bot and HTTP routes read the
 * config through this provider on every use, so web-UI edits (CategoriesStore)
 * take effect on the next turn without a service restart.
 */
export type CategoriesProvider = () => CategoriesConfig | null;

/** Accept a static config (tests, programmatic callers) or a live provider. */
export function normalizeCategoriesProvider(
  value: CategoriesConfig | null | undefined | CategoriesProvider,
): CategoriesProvider {
  if (typeof value === "function") return value;
  const config = value ?? null;
  return () => config;
}

/** Generate the classifier routing prompt from the loaded category definitions. */
export function buildClassifierPrompt(config: CategoriesConfig, currentCategory?: string | null): string {
  const lines: string[] = [
    "Classify the user's input into exactly one task category.",
    "",
    "Categories:",
    ...config.categories.map((category) => `- ${category.id}: ${category.description}`),
    "",
    `Default category: ${config.default_category}`,
  ];
  const current = currentCategory && findCategory(config, currentCategory) ? currentCategory : null;
  if (current) {
    lines.push(`Current category: ${current}`);
    lines.push(`Keep the current category ("${current}") unless the new input clearly calls for a different one.`);
  } else {
    lines.push("Current category: none (first turn).");
  }
  lines.push(
    "",
    'Respond with a JSON object only: {"category": "<category id>", "confidence": <number from 0 to 1>}.',
    `The category must be one of: ${config.categories.map((category) => category.id).join(", ")}.`,
  );
  return lines.join("\n");
}
