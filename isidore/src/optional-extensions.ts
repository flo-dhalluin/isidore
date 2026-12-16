/**
 * Optional built-in Pi extensions that a human can enable per isidore
 * instance from the web UI (/tools -> optional extensions).
 *
 * These are NOT stored tool records: like the always-on built-in extensions
 * (codemode, tool_search, mcp) their manifests are generated in code and never
 * written under <stateDir>/tools/<id>. Only the enabled/disabled flag is
 * persisted by ToolRegistry, in <stateDir>/tools/extensions.json (service-only,
 * outside the worker sandbox). A disabled extension has no manifest in the
 * worker's composed tool set and is never loaded.
 */
export interface OptionalExtensionDefinition {
  /** Stable identifier used in API routes and the settings file. */
  name: string;
  /** Short title shown in the web UI. */
  title: string;
  /** Human-facing description shown in the web UI. */
  description: string;
  /** Name of the Pi tool the extension registers. */
  tool: string;
  default_enabled: boolean;
}

export const OPTIONAL_EXTENSIONS: readonly OptionalExtensionDefinition[] = [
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

export function isOptionalExtensionName(value: string): boolean {
  return OPTIONAL_EXTENSION_NAMES.has(value);
}

export interface OptionalExtensionState extends OptionalExtensionDefinition {
  enabled: boolean;
}
