/**
 * Tool registry: immutable per-version tool manifests under <stateDir>/tools.
 *
 * Layout (service-only; workers never read this tree — Landlock denies it):
 *   <root>/<id>/index.json            the ONLY mutable record per tool
 *   <root>/<id>/<version>/manifest.json   immutable once written
 *   <root>/<id>/<version>/files/<name>    immutable command/extension sources
 *
 * Versions are staged in <root>/<id>/.tmp-<rand> and renamed into place; an
 * existing version directory is never overwritten. Builtins (browser,
 * scheduler, and the informational extension entries) are generated in code
 * from the environment and NEVER persisted.
 *
 * The runner composes each spawn from resolveFor() and copies command sources
 * into the read-only per-conversation tool-cache (tool-cache.ts). Live state
 * (scope/status/ownership/current version) lives ONLY on the index; version
 * manifests are immutable. Human approval (tools-api.ts) is the only path
 * that makes an agent-authored tool active+global.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MAX_COMMAND_TIMEOUT_S,
  MAX_MANIFEST_BYTES,
  MAX_SOURCE_BYTES,
  MAX_TOOL_FILES,
  MAX_TOOLS_PER_CONVERSATION,
} from "./limits.ts";
import { ASKPASS_HELPER_NAME } from "./tool-cache.ts";
import { validateCredentialEnvName } from "./credentials.ts";
import { MAX_APPROVAL_TIMEOUT_S } from "./approvals.ts";
import { newId, utcnow } from "./store.ts";
import { OPTIONAL_EXTENSIONS, OPTIONAL_EXTENSION_NAMES } from "./optional-extensions.ts";

export type ToolKind = "mcp" | "command" | "extension";
export type ToolScope = "task" | "conversation" | "global";
export type ToolStatus = "active" | "disabled" | "pending_approval";

export interface ToolManifest {
  /** "tl_"+12hex for stored tools; "builtin:browser" etc. for builtins. */
  id: string;
  /** ^[a-z][a-z0-9_-]{0,63}$, unique among the owner's tools + globals + builtins. */
  name: string;
  /** Incrementing int, 1-based; each version is immutable. */
  version: number;
  kind: ToolKind;
  description: string;
  scope: ToolScope;
  status: ToolStatus;
  /** command tools: JSON Schema with type:"object" (required). */
  input_schema?: object;
  mcp?: { url: string; headers?: Record<string, string>; exposure?: "direct" | "codemode" | "deferred"; timeout?: number };
  /** argv entries may carry {{param}} templates bound to input_schema properties. */
  command?: { argv: string[]; files: Record<string, string>; timeout_seconds?: number };
  /** Relative module path; human-only kind. */
  extension?: { entry: string };
  /** extension sources: relative path -> module text (command sources live in command.files). */
  files?: Record<string, string>;
  /**
   * Agent-declarable REQUEST (never a grant): env var names this tool expects
   * the service to inject. Binding them to stored credentials is a human
   * action (credentials.ts / credentials-api.ts).
   */
  required_credentials?: string[];
  /**
   * Declarative approval gate (command tools): registry-extension.ts blocks the
   * spawn and asks a human BEFORE the command runs. Enforced in the worker, so
   * the agent cannot bypass it, and the request is built from service-side
   * manifest data (summary_source: "service").
   */
  requires_approval?: boolean;
  /** How long the gate waits for a human; default 120s, hard cap 600s. */
  approval_timeout_seconds?: number;
  provenance: { task_id: string | null; root_id: string | null; origin: string; created_at: string; sha256: string };
}

/** <root>/<id>/index.json — the only mutable record. */
export interface ToolIndex {
  id: string;
  name: string;
  scope: ToolScope;
  status: ToolStatus;
  owner_root_id: string | null;
  owner_task_id: string | null;
  current_version: number;
  versions: number[];
  /** Agent's stated reason when it requested promotion (Phase 3); cleared on other status changes. */
  promotion_reason?: string;
  /** Parent tool collection (collections.ts); members share its scope/ownership. */
  collection_id?: string;
}

export interface ResolvedTool {
  manifest: ToolManifest;
  /** Phase 2 fills this with the read-only tool-cache copy; null in Phase 1. */
  cachePath: string | null;
}

/** Authoring input for create/update (scope and ownership come from the caller). */
export interface ToolInput {
  name: string;
  kind: ToolKind;
  description: string;
  input_schema?: object;
  mcp?: { url: string; headers?: Record<string, string>; exposure?: "direct" | "codemode" | "deferred"; timeout?: number };
  command?: { argv: string[]; files: Record<string, string>; timeout_seconds?: number };
  extension?: { entry: string };
  /** extension-only source files (relative path -> text); must include the entry. */
  files?: Record<string, string>;
  /** Env vars the tool expects the service to inject; binding them is human-only. */
  required_credentials?: string[];
  /** Command tools only: ask a human before every execution. */
  requires_approval?: boolean;
  /** Command tools only: approval wait budget in seconds (1..600, default 120). */
  approval_timeout_seconds?: number;
}

/** Who owns a created tool; provenance is derived from this, never from input. */
export interface ToolOwner {
  scope: ToolScope;
  rootId: string | null;
  taskId: string | null;
  origin: string;
}

export interface ToolFilter {
  scope?: ToolScope;
  status?: ToolStatus;
  owner_root_id?: string | null;
  owner_task_id?: string | null;
  collection_id?: string;
}

/**
 * Names that would shadow Pi's own tools. Verified against the pinned
 * @earendil-works/pi-coding-agent: core tools are bash/read/edit/write/find/
 * grep/ls/powershell (Pi uses "find", not "glob"); the built-in extensions
 * register codemode and tool_search; "mcp" guards the MCP tool namespace.
 */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "find",
  "grep",
  "ls",
  "powershell",
  "codemode",
  "tool_search",
  "mcp",
  "subagent",
  "browser_extension",
]);

/** Builtin names are reserved even when the corresponding URL is unset. */
const BUILTIN_NAMES: ReadonlySet<string> = new Set([
  "browser",
  "browser_extension",
  "scheduler",
  "tools",
  "files",
  "approvals",
  "codemode",
  "tool_search",
  "mcp",
  "subagent",
]);

const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const TOOL_KINDS: ReadonlySet<string> = new Set(["mcp", "command", "extension"]);
const TOOL_SCOPES: ReadonlySet<string> = new Set(["task", "conversation", "global"]);
const TOOL_STATUSES: ReadonlySet<string> = new Set(["active", "disabled", "pending_approval"]);
const MCP_EXPOSURES: ReadonlySet<string> = new Set(["direct", "codemode", "deferred"]);
/** Shell metacharacters (and whitespace) forbidden in a bare program name. */
const SHELL_METACHARS = /[|&;<>()$`\\"'*?[\]{}!#~=%\s]/;
const INPUT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "kind",
  "description",
  "input_schema",
  "mcp",
  "command",
  "extension",
  "files",
  "required_credentials",
  "requires_approval",
  "approval_timeout_seconds",
]);
const MCP_KEYS: ReadonlySet<string> = new Set(["url", "headers", "exposure", "timeout"]);
/** RFC 7230 token: the only chars legal in an HTTP header name. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/**
 * Env vars a pi MCP config must never expand for an AGENT-authored server:
 * the worker's task capability token / origin, scheduler credentials and the
 * sandbox URLs (which embed service config). Pi's `resolveConfigValue` reads
 * `process.env`, so a `${VAR}` header would exfiltrate them from the worker.
 */
const FORBIDDEN_HEADER_VAR_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const FORBIDDEN_HEADER_VAR_PREFIX_RE = /^(ISIDORE_|SCHEDULER_|PI_SANDBOX_)/;
const FORBIDDEN_HEADER_VARS: ReadonlySet<string> = new Set(["OPENROUTER_API_KEY"]);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const MAX_REQUIRED_CREDENTIALS = 32;

/**
 * Reject argv tokens that are routes to a persisted or process-visible
 * credential: userinfo embedded in a URL (git persists it into .git/config)
 * and git's `http.extraHeader` config flag (visible in the process table).
 * This is a speed bump for the honest-but-naive tool, not containment — a
 * hostile tool body ignores argv entirely (see docs/briefs/tool-plan.md).
 */
function assertNoCredentialArgv(argv: string[]): void {
  const urlUserinfo = /https?:\/\/[^/@\s]*[:@]/;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (urlUserinfo.test(token)) {
      throw new Error(`command.argv must not embed credentials in a URL: ${token}`);
    }
    const isConfigFlag = /^--config(=|$)/i.test(token) || token === "-c" || /^-c[A-Za-z]/.test(token);
    if (!isConfigFlag) continue;
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : "";
    const next = token === "-c" || /^--config$/i.test(token) ? argv[index + 1] ?? "" : "";
    if (/http\.extraheader/i.test(`${token} ${inline} ${next}`)) {
      throw new Error(`command.argv must not set git config http.extraHeader (credentials belong in a human-set binding, not argv): ${token}`);
    }
  }
}

/**
 * Pi's MCP namespace key, verified against the pinned SDK
 * (dist/core/mcp-servers.js: mcpNamespace = `mcp__${name.replace(/-/g, "_")}`).
 * Names are already lowercase (NAME_RE), so `-` -> `_` is the whole
 * normalization: "my-server" and "my_server" would share mcp__my_server and
 * pi.registerMcpServer throws on the clash. Used for authoring-time collision
 * checks so a clash can never reach spawn-time registration.
 */
export function mcpNamespaceKey(name: string): string {
  return name.replace(/-/g, "_");
}

/** JSON with recursively sorted object keys — stable provenance hashes. */
function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === "object") {
      const record = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortKeys(record[key])]));
    }
    return v;
  };
  return JSON.stringify(sortKeys(value));
}

/**
 * provenance.sha256: canonical JSON of {files:{name:sha256(content)}} for
 * command/extension (extension also pins its entry path), {url,headers} for mcp.
 */
function provenanceHash(input: ToolInput): string {
  if (input.kind === "mcp") {
    return sha256(canonicalJson({ url: input.mcp?.url ?? "", headers: input.mcp?.headers ?? {} }));
  }
  const files: Record<string, string> = {};
  const sources = input.kind === "extension" ? (input.files ?? input.command?.files ?? {}) : (input.command?.files ?? {});
  for (const [name, content] of Object.entries(sources)) files[name] = sha256(content);
  if (input.kind === "extension") {
    return sha256(canonicalJson({ entry: input.extension?.entry ?? "", files }));
  }
  return sha256(canonicalJson({ files }));
}

/** Source-file map validation shared by command.files and extension files. */
function assertSourceFiles(files: unknown, label: string): Record<string, string> {
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new Error(`${label} must be an object mapping relative paths to source text`);
  }
  const record = files as Record<string, unknown>;
  const names = Object.keys(record);
  if (names.length > MAX_TOOL_FILES) throw new Error(`too many tool files (max ${MAX_TOOL_FILES})`);
  let total = 0;
  for (const [name, content] of Object.entries(record)) {
    assertRelativePath(name, label);
    // The service writes its GIT_ASKPASS helper at the root of the cache copy;
    // a tool must not supply a file under that path (it would otherwise
    // shadow/override the credential helper).
    if (name === ASKPASS_HELPER_NAME || name.endsWith(`/${ASKPASS_HELPER_NAME}`)) {
      throw new Error(`${label}[${name}]: "${ASKPASS_HELPER_NAME}" is a reserved service file`);
    }
    if (typeof content !== "string") throw new Error(`${label}[${name}] must be a string`);
    total += Buffer.byteLength(content, "utf8");
  }
  if (total > MAX_SOURCE_BYTES) throw new Error(`tool sources exceed ${MAX_SOURCE_BYTES} bytes`);
  return record as Record<string, string>;
}

/** Relative path only: no absolute paths, no ".."/"." segments, no backslashes. */
function assertRelativePath(name: string, label: string): void {
  if (typeof name !== "string" || name === "" || name.includes("\0")) {
    throw new Error(`${label}: empty or invalid path`);
  }
  if (name.startsWith("/") || name.includes("\\") || /^[a-zA-Z]:/.test(name)) {
    throw new Error(`${label}: path must be relative (${name})`);
  }
  if (name.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${label}: path must not contain empty, "." or ".." segments (${name})`);
  }
}

function assertTimeout(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > MAX_COMMAND_TIMEOUT_S) {
    throw new Error(`${label}: timeout must be an integer in 1..${MAX_COMMAND_TIMEOUT_S} seconds`);
  }
}

/** Approval waits are longer than command timeouts: 120s default, 600s cap. */
function assertApprovalTimeout(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > MAX_APPROVAL_TIMEOUT_S) {
    throw new Error(`${label}: timeout must be an integer in 1..${MAX_APPROVAL_TIMEOUT_S} seconds`);
  }
}

/**
 * Reject $ref/$dynamicRef KEYS anywhere in the schema (Pi's registerTool cast
 * cannot resolve references). A recursive key walk, not a string search, so
 * description text merely mentioning "$ref" is accepted.
 */
function assertNoSchemaRefs(value: unknown, where: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSchemaRefs(item, where);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" || key === "$dynamicRef") {
      throw new Error(`input_schema must not contain ${key} (at ${where})`);
    }
    assertNoSchemaRefs(child, `${where}.${key}`);
  }
}

/**
 * Validate authoring input. Throws on any violation. Agent-supplied auth/oauth
 * fields are rejected (unknown keys anywhere in the mcp block or at the top
 * level); ${VAR} header templates are kept verbatim for Pi to expand.
 */
export function validateToolInput(input: ToolInput, opts: { allowExtension: boolean }): void {
  if (!input || typeof input !== "object") throw new Error("tool input must be an object");
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) throw new Error(`unknown tool field: ${key}`);
  }
  if (typeof input.name !== "string" || !NAME_RE.test(input.name)) {
    throw new Error("tool name must match ^[a-z][a-z0-9_-]{0,63}$");
  }
  // Pi's MCP namespace is mcp__<server>__<tool>. An agent-authored tool must
  // never claim a name there: a command tool named mcp__tools__tool_create
  // would shadow the real tools MCP tool and could forge its tool_result
  // payload (registry-extension.ts).
  if (input.name.startsWith("mcp__")) {
    throw new Error('tool name must not start with "mcp__" (reserved for Pi\'s MCP namespace)');
  }
  if (typeof input.kind !== "string" || !TOOL_KINDS.has(input.kind)) {
    throw new Error(`tool kind must be one of mcp, command, extension`);
  }
  if (input.kind === "extension" && !opts.allowExtension) {
    throw new Error("extension tools are human-only");
  }
  if (typeof input.description !== "string" || input.description.trim() === "") {
    throw new Error("tool description must be a non-empty string");
  }

  if (input.required_credentials !== undefined) {
    if (!Array.isArray(input.required_credentials)) throw new Error("required_credentials must be an array of env var names");
    if (input.required_credentials.length > MAX_REQUIRED_CREDENTIALS) {
      throw new Error(`required_credentials may name at most ${MAX_REQUIRED_CREDENTIALS} env vars`);
    }
    const seen = new Set<string>();
    for (const name of input.required_credentials) {
      // Declaring a name grants nothing, but it must still be a plausible,
      // non-service env name so the binding UI can offer it directly.
      validateCredentialEnvName(name);
      if (seen.has(name)) throw new Error(`required_credentials must not contain duplicates: ${name}`);
      seen.add(name);
    }
  }

  // The declarative approval gate only applies to command tools, where the
  // worker can intercept the spawn. mcp tools are connected by Pi itself.
  if (input.requires_approval !== undefined) {
    if (typeof input.requires_approval !== "boolean") throw new Error("requires_approval must be a boolean");
    if (input.kind !== "command") throw new Error("requires_approval is only valid for command tools");
  }
  if (input.approval_timeout_seconds !== undefined) {
    if (input.kind !== "command") throw new Error("approval_timeout_seconds is only valid for command tools");
    assertApprovalTimeout(input.approval_timeout_seconds, "approval_timeout_seconds");
  }

  if (input.input_schema !== undefined) {
    const schema = input.input_schema as Record<string, unknown>;
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error("input_schema must be a JSON Schema object");
    }
    if (schema.type !== "object") throw new Error('input_schema must have type:"object"');
    if (schema.properties !== undefined && (typeof schema.properties !== "object" || schema.properties === null || Array.isArray(schema.properties))) {
      throw new Error("input_schema.properties must be an object");
    }
    // Plain schemas only: Pi's registerTool cast cannot resolve references.
    assertNoSchemaRefs(schema, "input_schema");
  }

  if (input.kind === "command") {
    if (!input.input_schema) throw new Error("command tools require an input_schema");
    const command = input.command;
    if (!command || typeof command !== "object") throw new Error("command tools require a command block");
    if (!Array.isArray(command.argv) || command.argv.length === 0 || command.argv.some((a) => typeof a !== "string")) {
      throw new Error("command.argv must be a non-empty array of strings");
    }
    const program = command.argv[0];
    if (program === "" || program === "." || program === ".." || program.includes("/") || program.includes("{{") || SHELL_METACHARS.test(program)) {
      throw new Error("command.argv[0] must be a bare program name (no path, no shell metacharacters)");
    }
    const properties = ((input.input_schema as Record<string, unknown>).properties ?? {}) as Record<string, unknown>;
    for (const token of command.argv) {
      for (const match of token.matchAll(/\{\{([^{}]*)\}\}/g)) {
        if (!/^\w+$/.test(match[1]) || !(match[1] in properties)) {
          throw new Error(`argv placeholder {{${match[1]}}} must reference an input_schema property`);
        }
      }
      const stripped = token.replace(/\{\{[^{}]*\}\}/g, "");
      if (stripped.includes("{{") || stripped.includes("}}")) {
        throw new Error(`malformed argv placeholder in: ${token}`);
      }
    }
    assertSourceFiles(command.files, "command.files");
    assertNoCredentialArgv(command.argv);
    if (command.timeout_seconds !== undefined) assertTimeout(command.timeout_seconds, "command.timeout_seconds");
  } else if (input.command !== undefined) {
    throw new Error("command block is only valid for command tools");
  }

  if (input.kind === "mcp") {
    const mcp = input.mcp;
    if (!mcp || typeof mcp !== "object") throw new Error("mcp tools require an mcp block");
    for (const key of Object.keys(mcp)) {
      // Rejects agent-supplied auth/oauth fields along with any other extras.
      if (!MCP_KEYS.has(key)) throw new Error(`unknown mcp field: ${key}`);
    }
    let url: URL;
    try {
      url = new URL(mcp.url);
    } catch {
      throw new Error("mcp.url must be a valid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("mcp.url must be http(s)");
    if (url.username || url.password) throw new Error("mcp.url must not embed credentials");
    if (mcp.headers !== undefined) {
      if (!mcp.headers || typeof mcp.headers !== "object" || Array.isArray(mcp.headers)) {
        throw new Error("mcp.headers must be an object");
      }
      for (const [name, value] of Object.entries(mcp.headers)) {
        if (!name || typeof value !== "string") throw new Error("mcp.headers must map names to string values");
        // Early authoring errors: header injection (CR/LF) and malformed names
        // are rejected here, not at connect time. ${VAR} placeholders in values
        // stay verbatim (Pi expands them); only control chars are forbidden.
        if (!HEADER_NAME_RE.test(name)) {
          throw new Error(`mcp.headers: "${name}" is not a valid HTTP header name (token chars only, no CR/LF)`);
        }
        if (/[\r\n\0]/.test(value)) {
          throw new Error(`mcp.headers[${name}]: value must not contain CR/LF or NUL`);
        }
        // Pi executes a leading "!" as a shell command and expands ${VAR} from
        // the worker's process.env. An agent-authored MCP server must never
        // reach the task token / service config that way.
        if (value.trimStart().startsWith("!")) {
          throw new Error(
            `mcp.headers[${name}]: value must not start with "!" (shell-command expansion is reserved for human-authored tools)`,
          );
        }
        for (const match of value.matchAll(FORBIDDEN_HEADER_VAR_RE)) {
          const variable = match[1] ?? match[2];
          if (FORBIDDEN_HEADER_VAR_PREFIX_RE.test(variable) || FORBIDDEN_HEADER_VARS.has(variable)) {
            throw new Error(
              `mcp.headers[${name}]: value must not reference ${variable} (service credentials must never be exposed to an agent-authored MCP server)`,
            );
          }
        }
      }
    }
    if (mcp.exposure !== undefined && !MCP_EXPOSURES.has(mcp.exposure)) {
      throw new Error("mcp.exposure must be direct, codemode or deferred");
    }
    if (mcp.timeout !== undefined) assertTimeout(mcp.timeout, "mcp.timeout");
  } else if (input.mcp !== undefined) {
    throw new Error("mcp block is only valid for mcp tools");
  }

  if (input.kind === "extension") {
    if (!input.extension || typeof input.extension !== "object") throw new Error("extension tools require an extension block");
    assertRelativePath(input.extension.entry, "extension.entry");
    if (input.files !== undefined) {
      const files = assertSourceFiles(input.files, "files");
      // An extension whose entry is not among its sources could never load.
      if (!(input.extension.entry in files)) {
        throw new Error(`files must include the extension entry (${input.extension.entry})`);
      }
    }
  } else {
    if (input.extension !== undefined) throw new Error("extension block is only valid for extension tools");
    if (input.files !== undefined) throw new Error("files is only valid for extension tools (command sources live in command.files)");
  }
}

/**
 * Manifest with the LIVE index state overlaid. Version manifests are
 * immutable: they carry the scope/status as written at authoring time, which
 * goes stale as soon as the index changes (approval flips a pending global to
 * active+global; a version written while disabled carries status:"disabled").
 * Composition (resolveFor) and the admin API therefore overlay the index's
 * scope/status; provenance, version and everything else stay immutable.
 */
export function withLiveState(manifest: ToolManifest, index: ToolIndex): ToolManifest {
  return { ...manifest, scope: index.scope, status: index.status };
}

const BROWSER_DESCRIPTION = "Headless Firefox: open pages, read and interact with them, fill forms, take screenshots";
const BROWSER_EXTENSION_DESCRIPTION =
  "Headed Firefox (extension-driven): open pages, read and interact with them, fill forms, take screenshots, and call browser_handoff for human help (2FA, CAPTCHA, trusted clicks)";
const SCHEDULER_DESCRIPTION = "Schedule one-shot or recurring tasks that spawn isolated Pi agents";
const TOOLS_DESCRIPTION =
  "Author and manage this conversation's tools: tool_create, tool_list, tool_get, tool_update, tool_disable, tool_remove, tool_request_promotion. New command/mcp tools are live in the same turn";
const FILES_DESCRIPTION =
  "Send files from this task's workspace to the user: send_file copies a file and adds a download link to the task view";
const APPROVALS_DESCRIPTION =
  "Ask a human to approve a specific action before doing it: request_approval blocks until approved, denied or expired (default 120s, max 600s)";
const SUBAGENT_DESCRIPTION =
  "Optional Pi extension: the subagent tool delegates work to isolated child agents (single, parallel or chain) with built-in worker, scout, planner and reviewer profiles";
/**
 * MCP client timeout for the approvals server. It must EXCEED the approval
 * cap, or Pi would abort the tool call before the service's own expiry.
 */
const APPROVALS_MCP_TIMEOUT_S = MAX_APPROVAL_TIMEOUT_S + 20;

function builtinProvenance(): ToolManifest["provenance"] {
  return { task_id: null, root_id: null, origin: "builtin", created_at: utcnow(), sha256: "" };
}

/**
 * Builtin manifests, generated in code and never persisted. browser/scheduler
 * are byte-equivalent to the legacy entrypoint.sh jq block: exposure direct,
 * timeouts 120/30, scheduler task-token + origin headers (Pi expands ${VAR}
 * from the worker env), browser without auth headers. Entries vanish when the
 * corresponding PI_SANDBOX_*_URL is unset. builtin:tools (Phase 3) uses
 * ISIDORE_TOOLS_URL when set, else http://127.0.0.1:<port>/mcp/tools when a
 * port is given; builtin:files uses ISIDORE_FILES_URL, else the same host at
 * /mcp/files. With neither URL nor port those entries are omitted (bare
 * dev/test environments).
 * The codemode/tool_search/mcp entries are informational — the worker already
 * loads those extensions through the SDK factories. Optional extensions
 * (opt-in via the web UI) are included only when enabled, so a disabled one
 * never reaches a worker's composed tool set.
 */
export function builtinManifests(
  env: NodeJS.ProcessEnv,
  port?: number,
  opts: { enabledExtensions?: ReadonlySet<string> } = {},
): ToolManifest[] {
  const manifests: ToolManifest[] = [];
  const browserUrl = env.PI_SANDBOX_BROWSER_URL;
  const useExtension =
    env.PI_SANDBOX_BROWSER_BACKEND === "extension" || Boolean(opts.enabledExtensions?.has("browser_extension"));
  const browserExtTarget =
    env.PI_SANDBOX_BROWSER_EXT_URL ||
    (env.PI_SANDBOX_BROWSER_BACKEND === "extension" ? env.PI_SANDBOX_BROWSER_URL : undefined);
  const hasPort = port !== undefined && port > 0;
  if (browserUrl && !(useExtension && browserExtTarget)) {
    // Legacy headless Selenium entry: byte-identical to the entrypoint.sh jq block.
    // Also the safe fallback when browser_extension is toggled on without an
    // extension backend container/URL configured.
    manifests.push({
      id: "builtin:browser",
      name: "browser",
      version: 1,
      kind: "mcp",
      description: BROWSER_DESCRIPTION,
      scope: "global",
      status: "active",
      mcp: { url: browserUrl, exposure: "direct", timeout: 120 },
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: browserUrl, headers: {} })) },
    });
  } else if (useExtension && browserExtTarget) {
    const proxyBaseRaw = env.ISIDORE_BROWSER_PROXY_URL || (hasPort ? `http://127.0.0.1:${port}` : undefined);
    if (proxyBaseRaw) {
      const proxyUrl = `${proxyBaseRaw.replace(/\/+$/, "")}/mcp/browser`;
      const headers = { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" };
      manifests.push({
        id: "builtin:browser",
        name: "browser",
        version: 1,
        kind: "mcp",
        description: BROWSER_EXTENSION_DESCRIPTION,
        scope: "global",
        status: "active",
        mcp: { url: proxyUrl, headers, exposure: "direct", timeout: APPROVALS_MCP_TIMEOUT_S },
        provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: proxyUrl, headers })) },
      });
    } else {
      manifests.push({
        id: "builtin:browser",
        name: "browser",
        version: 1,
        kind: "mcp",
        description: BROWSER_EXTENSION_DESCRIPTION,
        scope: "global",
        status: "active",
        mcp: { url: browserExtTarget, exposure: "direct", timeout: APPROVALS_MCP_TIMEOUT_S },
        provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: browserExtTarget, headers: {} })) },
      });
    }
  }
  const schedulerUrl = env.PI_SANDBOX_SCHEDULER_URL;
  if (schedulerUrl) {
    const headers = { "X-Isidore-Task-Token": "${ISIDORE_TASK_TOKEN}", "X-Isidore-Origin": "${ISIDORE_TASK_ORIGIN}" };
    manifests.push({
      id: "builtin:scheduler",
      name: "scheduler",
      version: 1,
      kind: "mcp",
      description: SCHEDULER_DESCRIPTION,
      scope: "global",
      status: "active",
      mcp: { url: schedulerUrl, headers, exposure: "direct", timeout: 30 },
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: schedulerUrl, headers })) },
    });
  }
  const toolsUrl = env.ISIDORE_TOOLS_URL || (hasPort ? `http://127.0.0.1:${port}/mcp/tools` : undefined);
  if (toolsUrl) {
    const headers = { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" };
    manifests.push({
      id: "builtin:tools",
      name: "tools",
      version: 1,
      kind: "mcp",
      description: TOOLS_DESCRIPTION,
      scope: "global",
      status: "active",
      mcp: { url: toolsUrl, headers, exposure: "direct", timeout: 30 },
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: toolsUrl, headers })) },
    });
  }
  const filesUrl = env.ISIDORE_FILES_URL || (hasPort ? `http://127.0.0.1:${port}/mcp/files` : undefined);
  if (filesUrl) {
    const headers = { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" };
    manifests.push({
      id: "builtin:files",
      name: "files",
      version: 1,
      kind: "mcp",
      description: FILES_DESCRIPTION,
      scope: "global",
      status: "active",
      mcp: { url: filesUrl, headers, exposure: "direct", timeout: 30 },
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: filesUrl, headers })) },
    });
  }
  const approvalsUrl = env.ISIDORE_APPROVALS_URL || (hasPort ? `http://127.0.0.1:${port}/mcp/approvals` : undefined);
  if (approvalsUrl) {
    const headers = { Authorization: "Bearer ${ISIDORE_TASK_TOKEN}" };
    manifests.push({
      id: "builtin:approvals",
      name: "approvals",
      version: 1,
      kind: "mcp",
      description: APPROVALS_DESCRIPTION,
      scope: "global",
      status: "active",
      mcp: { url: approvalsUrl, headers, exposure: "direct", timeout: APPROVALS_MCP_TIMEOUT_S },
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ url: approvalsUrl, headers })) },
    });
  }
  const extensions: Array<[string, string]> = [
    ["codemode", "Built into the worker (createCodemodeExtension): run TypeScript against the tool API"],
    ["tool_search", "Built into the worker (createToolSearchExtension): search and load deferred tools"],
    ["mcp", "Built into the worker (createMcpExtension): connects the registered MCP servers"],
  ];
  for (const extension of OPTIONAL_EXTENSIONS) {
    if (opts.enabledExtensions?.has(extension.name) && OPTIONAL_EXTENSION_NAMES.has(extension.name)) {
      extensions.push([extension.name, extension.name === "subagent" ? SUBAGENT_DESCRIPTION : extension.description]);
    }
  }
  for (const [name, description] of extensions) {
    manifests.push({
      id: `builtin:${name}`,
      name,
      version: 1,
      kind: "extension",
      description,
      scope: "global",
      status: "active",
      provenance: { ...builtinProvenance(), sha256: sha256(canonicalJson({ entry: "", files: {} })) },
    });
  }
  return manifests;
}

/**
 * In-memory index over the on-disk tool records, one directory per tool.
 * Sync fs, single process — same atomic-write pattern as TaskStore.
 */
export class ToolRegistry {
  private readonly root: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly port?: number;
  private readonly indexes = new Map<string, ToolIndex>();

  constructor(root: string, env: NodeJS.ProcessEnv = process.env, port?: number) {
    this.root = root;
    this.env = env;
    this.port = port;
    mkdirSync(this.root, { recursive: true });
    this.load();
  }

  private load(): void {
    for (const entry of readdirSync(this.root).sort()) {
      if (!entry.startsWith("tl_")) continue;
      const path = join(this.root, entry, "index.json");
      try {
        const index = JSON.parse(readFileSync(path, "utf8")) as ToolIndex;
        if (index && typeof index.id === "string" && Array.isArray(index.versions)) {
          // Harden path joins: only integer version numbers are usable.
          index.versions = index.versions.filter((version) => Number.isInteger(version));
          this.indexes.set(index.id, index);
        } else {
          console.error(`isidore: tool registry: skipping ${path}: invalid index shape`);
        }
      } catch (error) {
        // Unreadable/corrupt index: skip rather than fail startup, but say so.
        console.error(`isidore: tool registry: skipping ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private writeIndex(index: ToolIndex): void {
    const path = join(this.root, index.id, "index.json");
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(index, null, 2));
    renameSync(tmp, path);
  }

  /** Stage the whole version dir, then rename; refuse to overwrite (immutability). */
  private writeVersion(manifest: ToolManifest, files: Record<string, string>): void {
    const toolDir = join(this.root, manifest.id);
    mkdirSync(toolDir, { recursive: true });
    const final = join(toolDir, String(manifest.version));
    if (existsSync(final)) throw new Error(`version ${manifest.version} of ${manifest.id} already exists`);
    const stage = join(toolDir, `.tmp-${randomBytes(6).toString("hex")}`);
    mkdirSync(stage);
    try {
      writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
      for (const [name, content] of Object.entries(files)) {
        const path = join(stage, "files", name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      renameSync(stage, final);
    } catch (error) {
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  }

  private assertManifestSize(manifest: ToolManifest): void {
    if (Buffer.byteLength(JSON.stringify(manifest), "utf8") > MAX_MANIFEST_BYTES) {
      throw new Error(`manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
    }
  }

  /**
   * Uniqueness among the names the owner will actually see at spawn: ACTIVE
   * globals + builtins + the same owner's tools (any status). A PENDING global
   * of another conversation is invisible to this owner and must not block its
   * names (no cross-conversation name squatting). Two conversations may hold
   * same-name pending globals; Phase 4 human approval MUST re-check name
   * collisions before activating a global.
   *
   * Also rejects MCP-namespace collisions (names differing only in `-`/`_`,
   * see mcpNamespaceKey): pi.registerMcpServer throws on those, which would
   * otherwise surface only at spawn time.
   */
  private assertNameAvailable(name: string, owner: ToolOwner, excludeId: string | null): void {
    if (RESERVED_TOOL_NAMES.has(name) || BUILTIN_NAMES.has(name)) {
      throw new Error(`tool name "${name}" is reserved`);
    }
    if (name.startsWith("mcp__")) {
      throw new Error(`tool name "${name}" is reserved: the mcp__ prefix belongs to Pi's MCP namespace`);
    }
    const normalized = mcpNamespaceKey(name);
    for (const builtin of BUILTIN_NAMES) {
      if (mcpNamespaceKey(builtin) === normalized) {
        throw new Error(`tool name "${name}" collides with builtin "${builtin}" after MCP namespace normalization (- and _ are equivalent)`);
      }
    }
    for (const index of this.indexes.values()) {
      if (index.id === excludeId) continue;
      const sameOwner =
        (owner.rootId !== null && index.owner_root_id === owner.rootId) ||
        (owner.taskId !== null && index.owner_task_id === owner.taskId);
      const visible = sameOwner || (index.scope === "global" && index.status === "active");
      if (!visible) continue;
      if (index.name === name) {
        throw new Error(`tool name "${name}" already exists`);
      }
      if (mcpNamespaceKey(index.name) === normalized) {
        throw new Error(`tool name "${name}" collides with "${index.name}" after MCP namespace normalization (- and _ are equivalent)`);
      }
    }
  }

  /**
   * Phase 4 approval re-check: the name must be free among ACTIVE globals +
   * builtins (with MCP-namespace normalization) right before a pending tool
   * becomes active+global. Two conversations may hold same-name pending
   * globals (no cross-conversation squatting at authoring time), so the
   * authoring-time check alone is not enough — approval re-checks and the
   * second approval of a colliding name is refused with 409.
   */
  assertGlobalNameAvailable(name: string, excludeId: string | null): void {
    if (RESERVED_TOOL_NAMES.has(name) || BUILTIN_NAMES.has(name)) {
      throw new Error(`tool name "${name}" is reserved`);
    }
    if (name.startsWith("mcp__")) {
      throw new Error(`tool name "${name}" is reserved: the mcp__ prefix belongs to Pi's MCP namespace`);
    }
    const normalized = mcpNamespaceKey(name);
    for (const builtin of BUILTIN_NAMES) {
      if (mcpNamespaceKey(builtin) === normalized) {
        throw new Error(`tool name "${name}" collides with builtin "${builtin}" after MCP namespace normalization (- and _ are equivalent)`);
      }
    }
    for (const index of this.indexes.values()) {
      if (index.id === excludeId) continue;
      if (!(index.scope === "global" && index.status === "active")) continue;
      if (index.name === name) {
        throw new Error(`tool name "${name}" already exists as an active global tool`);
      }
      if (mcpNamespaceKey(index.name) === normalized) {
        throw new Error(`tool name "${name}" collides with active global "${index.name}" after MCP namespace normalization (- and _ are equivalent)`);
      }
    }
  }

  create(
    input: ToolInput,
    owner: ToolOwner,
    opts: { allowExtension?: boolean; forcePendingApproval?: boolean } = {},
  ): ToolManifest {
    validateToolInput(input, { allowExtension: opts.allowExtension ?? false });
    if (owner.scope === "conversation" && !owner.rootId) throw new Error("conversation scope requires a rootId");
    if (owner.scope === "task" && (!owner.rootId || !owner.taskId)) throw new Error("task scope requires rootId and taskId");
    // Defense in depth: a global born pending_approval MUST keep creator
    // ownership. An unowned pending global, once rejected, would be a
    // disabled UNOWNED global that enable() could activate without approval.
    const bornPending = owner.scope === "global" && (owner.origin !== "human" || opts.forcePendingApproval);
    if (bornPending && (!owner.rootId || !owner.taskId)) {
      throw new Error("a pending global tool requires creator rootId and taskId (ownership is kept until human approval)");
    }
    this.assertNameAvailable(input.name, owner, null);
    // Quota counts ALL indexes owned by the conversation — including its
    // pending globals (ownership is kept until human approval), so pending
    // globals cannot be used to bypass the per-conversation limit.
    if (owner.rootId) {
      const count = [...this.indexes.values()].filter((index) => index.owner_root_id === owner.rootId).length;
      if (count >= MAX_TOOLS_PER_CONVERSATION) {
        throw new Error(`conversation already has ${MAX_TOOLS_PER_CONVERSATION} tools`);
      }
    }
    const id = newId("tl");
    // Globals authored by agents await human approval; humans activate
    // directly. forcePendingApproval lets the tools MCP force approval for
    // task callers even when their origin string happens to be "human" —
    // the FINAL status is written into the immutable version manifest once.
    const status: ToolStatus =
      owner.scope === "global" && (owner.origin !== "human" || opts.forcePendingApproval) ? "pending_approval" : "active";
    const manifest: ToolManifest = {
      id,
      name: input.name,
      version: 1,
      kind: input.kind,
      description: input.description,
      scope: owner.scope,
      status,
      ...(input.input_schema !== undefined ? { input_schema: input.input_schema } : {}),
      ...(input.required_credentials !== undefined ? { required_credentials: input.required_credentials } : {}),
      ...(input.requires_approval !== undefined ? { requires_approval: input.requires_approval } : {}),
      ...(input.approval_timeout_seconds !== undefined
        ? { approval_timeout_seconds: input.approval_timeout_seconds }
        : {}),
      ...(input.mcp !== undefined ? { mcp: input.mcp } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.extension !== undefined ? { extension: input.extension } : {}),
      provenance: {
        task_id: owner.taskId,
        root_id: owner.rootId,
        origin: owner.origin,
        created_at: utcnow(),
        sha256: provenanceHash(input),
      },
    };
    this.assertManifestSize(manifest);
    this.writeVersion(manifest, input.command?.files ?? input.files ?? {});
    // PENDING globals KEEP creator ownership: the creator can still see and
    // manage them (withdraw/update/disable/remove), they count against its
    // quota, and they stay invisible to every other conversation. Ownership
    // is cleared ONLY when a human approval makes the tool active+global
    // (registry.approve() does it atomically with activation). Active globals
    // are unowned.
    const pendingGlobal = owner.scope === "global" && status === "pending_approval";
    const index: ToolIndex = {
      id,
      name: input.name,
      scope: owner.scope,
      status,
      owner_root_id: owner.scope === "global" && !pendingGlobal ? null : owner.rootId,
      // Every OWNED tool (task, conversation, pending global) records the
      // authoring task, so reject/disable keep full ownership and the creator
      // can revise + re-promote. Only unowned active globals carry null.
      owner_task_id: owner.scope === "global" && !pendingGlobal ? null : owner.taskId,
      current_version: 1,
      versions: [1],
    };
    this.indexes.set(id, index);
    this.writeIndex(index);
    return manifest;
  }

  /** New immutable version; prior version dirs are never touched. */
  update(id: string, input: ToolInput, opts: { allowExtension?: boolean } = {}): ToolManifest {
    const index = this.indexes.get(id);
    if (!index) throw new Error(`unknown tool: ${id}`);
    const current = this.get(id);
    if (!current) throw new Error(`missing manifest for ${id}`);
    if (input.kind !== current.kind) throw new Error("tool kind cannot change between versions");
    validateToolInput(input, { allowExtension: opts.allowExtension ?? current.kind === "extension" });
    const owner: ToolOwner = {
      scope: index.scope,
      rootId: index.owner_root_id,
      taskId: index.owner_task_id,
      origin: current.provenance.origin,
    };
    if (input.name !== index.name) this.assertNameAvailable(input.name, owner, id);
    // Crash-window reconciliation: writeVersion renames the staged dir into
    // place BEFORE writeIndex records it, so a crash in between leaves an
    // orphaned <v>/ absent from index.versions. Adopt the on-disk numeric
    // version dirs and bump past their max instead of colliding forever.
    // Immutability holds: existing dirs are never rewritten (writeVersion
    // still refuses an existing final path as a backstop).
    let onDisk: number[] = [];
    try {
      onDisk = readdirSync(join(this.root, id)).filter((entry) => /^\d+$/.test(entry)).map(Number);
    } catch {
      // tool dir absent: nothing to reconcile (writeVersion recreates it)
    }
    for (const version of onDisk) {
      if (!index.versions.includes(version)) index.versions.push(version);
    }
    index.versions.sort((a, b) => a - b);
    const version = Math.max(0, ...index.versions) + 1;
    const manifest: ToolManifest = {
      ...current,
      name: input.name,
      version,
      scope: index.scope,
      status: index.status,
      description: input.description,
      input_schema: input.input_schema,
      required_credentials: input.required_credentials,
      requires_approval: input.requires_approval,
      approval_timeout_seconds: input.approval_timeout_seconds,
      mcp: input.mcp,
      command: input.command,
      extension: input.extension,
      provenance: { ...current.provenance, created_at: utcnow(), sha256: provenanceHash(input) },
    };
    // Drop keys the new version no longer carries (spread keeps undefined otherwise).
    for (const key of [
      "input_schema",
      "required_credentials",
      "requires_approval",
      "approval_timeout_seconds",
      "mcp",
      "command",
      "extension",
    ] as const) {
      if (manifest[key] === undefined) delete manifest[key];
    }
    this.assertManifestSize(manifest);
    this.writeVersion(manifest, input.command?.files ?? input.files ?? {});
    index.name = input.name;
    index.current_version = version;
    index.versions.push(version);
    this.writeIndex(index);
    return manifest;
  }

  list(filter: ToolFilter = {}): ToolIndex[] {
    const indexes = [...this.indexes.values()].filter((index) =>
      (Object.keys(filter) as Array<keyof ToolFilter>).every((key) => filter[key] === undefined || index[key] === filter[key]),
    );
    indexes.sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
    return indexes;
  }

  /** Read an immutable manifest; defaults to the current version. */
  get(id: string, version?: number): ToolManifest | undefined {
    const index = this.indexes.get(id);
    if (!index) return undefined;
    const v = version ?? index.current_version;
    if (!index.versions.includes(v)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.root, id, String(v), "manifest.json"), "utf8")) as ToolManifest;
    } catch {
      return undefined;
    }
  }

  getIndex(id: string): ToolIndex | undefined {
    return this.indexes.get(id);
  }

  /**
   * Absolute path of a version's immutable source dir (<root>/<id>/<v>/files),
   * or null when the tool/version is unknown. Service-side only: the runner
   * copies from here into the per-conversation tool-cache at spawn (Phase 2).
   */
  filesDir(id: string, version?: number): string | null {
    const index = this.indexes.get(id);
    if (!index) return null;
    const v = version ?? index.current_version;
    if (!index.versions.includes(v)) return null;
    return join(this.root, id, String(v), "files");
  }

  /**
   * Read one version's immutable source files (relative path -> text).
   * Command sources are also inside the manifest (`command.files`), but
   * EXTENSION sources live only on disk - the manifest keeps `extension.entry`
   * alone - so export code must read them here to stay self-contained.
   * Unreadable trees are reported as null; individual unreadable files are
   * skipped (the version dir is immutable and service-written).
   */
  sourceFiles(id: string, version?: number): Record<string, string> | null {
    const dir = this.filesDir(id, version);
    if (!dir) return null;
    const files: Record<string, string> = {};
    const walk = (abs: string, prefix: string): void => {
      let entries;
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) walk(join(abs, entry.name), rel);
        else if (entry.isFile()) {
          try {
            files[rel] = readFileSync(join(abs, entry.name), "utf8");
          } catch {
            // unreadable file: skip it, export stays best-effort
          }
        }
      }
    };
    walk(dir, "");
    return files;
  }

  setStatus(id: string, status: ToolStatus): boolean {
    if (!TOOL_STATUSES.has(status)) throw new Error(`invalid tool status: ${status}`);
    const index = this.indexes.get(id);
    if (!index) return false;
    index.status = status;
    // A promotion reason only makes sense while the tool awaits approval.
    if (status !== "pending_approval") delete index.promotion_reason;
    this.writeIndex(index);
    return true;
  }

  /**
   * Change the live scope (index only; version manifests stay immutable).
   * Phase 4's human approval uses this to make a pending tool global.
   */
  setScope(id: string, scope: ToolScope): boolean {
    if (!TOOL_SCOPES.has(scope)) throw new Error(`invalid tool scope: ${scope}`);
    const index = this.indexes.get(id);
    if (!index) return false;
    index.scope = scope;
    this.writeIndex(index);
    return true;
  }

  /**
   * Human approval (Phase 4): pending_approval -> active AND scope global AND
   * creator ownership cleared AND promotion reason dropped — in ONE atomic
   * index write. A multi-write sequence (setStatus -> setScope ->
   * clearOwnership) could crash mid-way and leave an active+global tool still
   * owned by its creator conversation (which would keep canMutate over a live
   * global). The caller (approvePromotion) re-checks name collisions first.
   */
  approve(id: string): boolean {
    const index = this.indexes.get(id);
    if (!index) return false;
    index.status = "active";
    index.scope = "global";
    index.owner_root_id = null;
    index.owner_task_id = null;
    delete index.promotion_reason;
    this.writeIndex(index);
    return true;
  }

  /**
   * Attach a tool to (or detach it from) a collection. Membership is live
   * index state; the collection record's tool_ids/revision are managed by
   * CollectionRegistry (the caller keeps both sides in sync).
   */
  setCollection(id: string, collectionId: string | null): boolean {
    const index = this.indexes.get(id);
    if (!index) return false;
    if (collectionId === null) delete index.collection_id;
    else index.collection_id = collectionId;
    this.writeIndex(index);
    return true;
  }

  /**
   * Clear creator ownership on its own (tests/repair). Human approval uses
   * approve() instead, which clears ownership atomically with activation.
   */
  clearOwnership(id: string): boolean {
    const index = this.indexes.get(id);
    if (!index) return false;
    index.owner_root_id = null;
    index.owner_task_id = null;
    this.writeIndex(index);
    return true;
  }

  /**
   * Agent-requested promotion (Phase 3): pending_approval + the stated reason
   * recorded on the index for the human approval surface (Phase 4).
   */
  requestPromotion(id: string, reason: string): boolean {
    const index = this.indexes.get(id);
    if (!index) return false;
    index.status = "pending_approval";
    index.promotion_reason = reason;
    this.writeIndex(index);
    return true;
  }

  /** Rollback (or roll-forward) to any recorded immutable version. */
  setCurrentVersion(id: string, version: number): boolean {
    const index = this.indexes.get(id);
    if (!index) return false;
    if (!index.versions.includes(version)) throw new Error(`version ${version} not recorded for ${id}`);
    index.current_version = version;
    this.writeIndex(index);
    return true;
  }

  remove(id: string): boolean {
    if (!this.indexes.delete(id)) return false;
    rmSync(join(this.root, id), { recursive: true, force: true });
    return true;
  }

  /** Conversation deletion cascade: indexes AND version dirs. */
  removeConversation(rootId: string): string[] {
    const removed: string[] = [];
    for (const index of this.list({ owner_root_id: rootId })) {
      if (this.remove(index.id)) removed.push(index.id);
    }
    return removed;
  }

  /**
   * Active globals + conversation-owned + task-owned tools, then pinned
   * inherited versions (exact immutable version, even if current_version moved
   * on), then builtins. disabled/pending_approval are excluded. Missing pins
   * are skipped and reported via the optional warnings array.
   *
   * Name uniqueness is per-owner, so duplicates can reach resolution (an
   * inherited pin, or a global created after a conversation tool of the same
   * name). Duplicate names are deduped by precedence — own-task >
   * own-conversation > inherited > global > builtin — keeping the first and
   * skipping later ones with a warning.
   */
  resolveFor(
    opts: {
      rootId: string | null;
      taskId: string | null;
      inherited?: Array<{ id: string; version: number }>;
      /** Optional built-in extensions enabled for THIS task/conversation. */
      extensions?: readonly string[];
      /** Optional environment override (e.g. the runner's baseEnv). */
      env?: NodeJS.ProcessEnv;
    },
    warnings: string[] = [],
  ): ResolvedTool[] {
    const resolved: ResolvedTool[] = [];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    const rank = (index: ToolIndex): number => (index.scope === "task" ? 0 : index.scope === "conversation" ? 1 : 3);
    // Builtins are resolved FIRST and can never be shadowed by a pre-existing
    // on-disk manifest that happens to use a now-reserved name (e.g. a tool
    // authored before "approvals" became a builtin). Without this ordering a
    // stored tool shadows builtin:approvals via `seenNames`.
    const builtinNamespaceKeys = new Set([...BUILTIN_NAMES].map(mcpNamespaceKey));
    const isReservedOrBuiltin = (name: string): boolean =>
      RESERVED_TOOL_NAMES.has(name) || BUILTIN_NAMES.has(name) || builtinNamespaceKeys.has(mcpNamespaceKey(name));
    const push = (manifest: ToolManifest): void => {
      if (seenNames.has(manifest.name)) {
        warnings.push(`duplicate tool name "${manifest.name}": ${manifest.id} skipped in favour of a higher-precedence tool`);
        return;
      }
      seenNames.add(manifest.name);
      resolved.push({ manifest, cachePath: null });
    };
    const enabledExtensions = new Set(
      (opts.extensions ?? []).filter((name) => typeof name === "string" && OPTIONAL_EXTENSION_NAMES.has(name)),
    );
    const effectiveEnv = opts.env ? { ...this.env, ...opts.env } : this.env;
    for (const manifest of builtinManifests(effectiveEnv, this.port, { enabledExtensions })) {
      push(manifest);
    }
    const active = this.list().filter(
      (index) =>
        index.status === "active" &&
        (index.scope === "global" ||
          (index.scope === "conversation" && opts.rootId !== null && index.owner_root_id === opts.rootId) ||
          (index.scope === "task" && opts.taskId !== null && index.owner_task_id === opts.taskId)),
    );
    // Stable sort: list() order (name, id) is kept within each precedence rank.
    active.sort((a, b) => rank(a) - rank(b));
    for (const index of active) {
      const manifest = this.get(index.id);
      if (!manifest) {
        warnings.push(`tool ${index.id} has no readable manifest`);
        continue;
      }
      if (isReservedOrBuiltin(manifest.name)) {
        warnings.push(`stored tool ${manifest.id} uses reserved/builtin name "${manifest.name}" and was skipped`);
        continue;
      }
      // Overlay the LIVE scope/status: the immutable manifest may carry a
      // stale authoring-time status (e.g. "pending_approval" for an approved
      // global, or "disabled" for a version written while rejected). The
      // worker's registration guards key off manifest.status, so without
      // this overlay approved tools would be composed but never registered.
      push(withLiveState(manifest, index));
      seenIds.add(index.id);
    }
    for (const pin of opts.inherited ?? []) {
      if (seenIds.has(pin.id)) continue;
      const index = this.indexes.get(pin.id);
      if (!index) {
        warnings.push(`pinned tool ${pin.id} no longer exists`);
        continue;
      }
      if (index.status !== "active") {
        warnings.push(`pinned tool ${pin.id} is ${index.status}`);
        continue;
      }
      const manifest = this.get(pin.id, pin.version);
      if (!manifest) {
        warnings.push(`pinned tool ${pin.id} version ${pin.version} is missing`);
        continue;
      }
      if (isReservedOrBuiltin(manifest.name)) {
        warnings.push(`pinned tool ${pin.id} uses reserved/builtin name "${manifest.name}" and was skipped`);
        continue;
      }
      push(withLiveState(manifest, index));
      seenIds.add(pin.id);
    }
    return resolved;
  }

  /** Current versions of a conversation's active tools, for pinning at spawn. */
  snapshotConversation(rootId: string): Array<{ id: string; version: number }> {
    return this.list({ owner_root_id: rootId, scope: "conversation", status: "active" }).map((index) => ({
      id: index.id,
      version: index.current_version,
    }));
  }
}
