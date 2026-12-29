/**
 * Optional built-in Pi extensions that a human can enable per task /
 * conversation from the web UI (new-task form or conversation page).
 *
 * These are NOT stored tool records: like the always-on built-in extensions
 * (codemode, tool_search, mcp) their manifests are generated in code and never
 * written under <stateDir>/tools/<id>. Enablement is stored per task in its
 * task record (`Task.extensions`), so it never leaks globally across
 * conversations. A disabled extension has no manifest in the worker's composed
 * tool set and is never loaded.
 */
export interface OptionalExtensionDefinition {
  /** Stable identifier used in API routes and task records. */
  name: string;
  /** Short title shown in the web UI. */
  title: string;
  /** Human-facing description shown in the web UI. */
  description: string;
  /** Name of the Pi tool the extension registers. */
  tool: string;
  /** Optional extensions are always off on a fresh task unless requested. */
  default_enabled: boolean;
}

export const OPTIONAL_EXTENSIONS: readonly OptionalExtensionDefinition[] = [
  {
    name: "browser_extension",
    title: "Extension browser + live handoff",
    description:
      "Use the headed Firefox extension backend with noVNC human handoff (browser_handoff) instead of headless Selenium for this conversation.",
    tool: "browser",
    default_enabled: false,
  },
  {
    name: "subagent",
    title: "Sub-agent delegation",
    description:
      "Opt-in Pi extension that registers the `subagent` tool. Runs isolated child Pi sessions " +
      "(single, parallel, or chained) against the task workspace with built-in worker, scout, " +
      "planner and reviewer agents. Each profile has a default model and every call can override " +
      "it with a whitelisted model. Off by default because each child consumes model calls and " +
      "shares the task's model budget.",
    tool: "subagent",
    default_enabled: false,
  },
];

export const OPTIONAL_EXTENSION_NAMES: ReadonlySet<string> = new Set(
  OPTIONAL_EXTENSIONS.map((extension) => extension.name),
);

export function isOptionalExtensionName(value: string): value is string {
  return OPTIONAL_EXTENSION_NAMES.has(value);
}

export interface OptionalExtensionState extends OptionalExtensionDefinition {
  enabled: boolean;
}

/** Full list of optional extensions with the enabled state for one task/conversation. */
export function optionalExtensionStates(enabledNames: readonly string[] | null | undefined): OptionalExtensionState[] {
  const enabled = new Set(enabledNames ?? []);
  return OPTIONAL_EXTENSIONS.map((extension) => ({
    ...extension,
    enabled: enabled.has(extension.name),
  }));
}

export type OptionalExtensionParseResult = { ok: true; value: string[] } | { ok: false; error: string };

/**
 * Validate a task/followup `extensions` request field: an optional array of
 * known optional-extension names. Unknown names and non-arrays are rejected;
 * duplicates are removed while preserving request order.
 */
export function parseOptionalExtensions(raw: unknown): OptionalExtensionParseResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "extensions must be an array of optional extension names" };
  }
  const seen = new Set<string>();
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !isOptionalExtensionName(item)) {
      return {
        ok: false,
        error: `unknown optional extension: ${String(item)} (allowed: ${[...OPTIONAL_EXTENSION_NAMES].join(", ")})`,
      };
    }
    if (!seen.has(item)) {
      seen.add(item);
      value.push(item);
    }
  }
  return { ok: true, value };
}

/** Normalize a persisted task extensions list (hand-edited/corrupt records tolerated). */
export function normalizeOptionalExtensions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && isOptionalExtensionName(item) && !seen.has(item)) {
      seen.add(item);
      value.push(item);
    }
  }
  return value;
}
