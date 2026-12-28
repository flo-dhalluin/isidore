/**
 * Service-side credential & config store (Phase 1).
 *
 * Two separate 0600 files under the state dir keep the concerns apart:
 *
 *   <stateDir>/credentials.json          kind: "secret" | "config" records
 *   <stateDir>/credential-bindings.json  { bindings, collectionBindings }:
 *                                        per-tool env mappings pinned to a
 *                                        reviewed version + source hash, and
 *                                        per-collection grants pinned to a
 *                                        reviewed revision + member snapshot
 *   <stateDir>/audit.jsonl               append-only audit trail (0600)
 *
 * Neither file is ever added to the Landlock sandbox `--ro`/`--rx` rules, so a
 * task worker can never read them directly. Secrets are write-only from the
 * admin API: `list()`/`summary()` return metadata and never the plaintext,
 * while `config` values remain readable.
 *
 * Bindings are LIVE, human-owned state and deliberately do NOT live on the
 * immutable tool manifest: a version is agent-writable, so keeping the binding
 * elsewhere means the agent can never enumerate (or move) the secrets it was
 * granted by rewriting its own tool. Bindings pin `version` +
 * `source_sha256`; any mismatch at resolve time must drop the credentials.
 *
 * Nothing here is a containment boundary for a hostile tool body — see
 * docs/briefs/tool-plan.md. It is the store + review surface, not the sandbox.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCRUB_PREFIXES } from "./env-scrub.ts";
import { utcnow } from "./store.ts";

export type CredentialKind = "secret" | "config";

/** A stored credential/config value. `value` is NEVER returned for `secret`. */
export interface CredentialRecord {
  key: string;
  kind: CredentialKind;
  value: string;
  description: string;
  updated_at: string;
}

/** Read model: secrets only expose `hasValue`. Config exposes `value`. */
export interface CredentialSummary {
  key: string;
  kind: CredentialKind;
  description: string;
  updated_at: string;
  hasValue: boolean;
  /** Present for kind "config" only; secrets never carry a plaintext value. */
  value?: string;
}

/**
 * Human-owned grant of stored credentials to one exact tool version. Never
 * follows `current_version`: an agent `tool_update` orphans the binding rather
 * than inheriting the human's grant.
 */
export interface CredentialBinding {
  tool_id: string;
  /** The EXACT version the human reviewed. */
  version: number;
  /** provenance.sha256 of that version, re-checked at resolve time. */
  source_sha256: string;
  /** env var name -> credential key. Names validated per §1.2.4. */
  env: Record<string, string>;
  bound_by: "human";
  bound_at: string;
  /** Free-text note from the approving human, shown in the audit log. */
  note?: string;
  /**
   * Non-blocking coverage warnings recorded at bind time (issue #42): env
   * names the tool's required_credentials declares but the grant omits. The
   * grant still resolves fail-closed at runtime; this makes the omission
   * visible on the binding card at the moment a human approves it.
   */
  warnings?: string[];
}

/**
 * Human-owned grant of stored credentials to ONE reviewed collection
 * snapshot (docs/briefs/tool-collections-plan.md). Pins the collection
 * revision PLUS the exact (version, source_sha256) of every member tool the
 * human reviewed. Never follows live membership or current_version: a later
 * member add/update fails closed for ONLY that tool (no pin / pin mismatch)
 * while untouched members keep working, until a human re-binds.
 */
export interface CollectionCredentialBinding {
  collection_id: string;
  /** Collection revision at the time of human review. */
  revision: number;
  /** Exact (version, source_sha256) of every member tool the human reviewed. */
  members: Record<string, { version: number; source_sha256: string }>;
  /** env var name -> credential key. Names validated per §1.2.4. */
  env: Record<string, string>;
  bound_by: "human";
  bound_at: string;
  note?: string;
  /**
   * Non-blocking coverage warnings recorded at bind time (issue #42): env
   * names the collection or its member tools require but the grant omits.
   */
  warnings?: string[];
}

/**
 * One env var the service injects into a bound command tool's child process.
 * `kind` lets the worker redact only `secret` values — redacting a `config`
 * value like "main" or "v2" would mangle legitimate output.
 */
export interface ToolCredentialValue {
  value: string;
  kind: CredentialKind;
}

/**
 * Per-tool env the service injects into a command child, keyed by tool id.
 * Delivered to the worker over the stdin WorkerRequest (same channel as
 * `apiKey`), never through the exec env, so /proc/self/environ never shows it
 * and `bash` children can never inherit it.
 *
 * Pinned to the exact reviewed version + source hash: the worker re-checks
 * these before injecting, so a same-turn `tool_update` that re-registers a
 * newer command version cannot inherit the previous version's credentials.
 */
export interface PinnedToolCredentials {
  version: number;
  source_sha256: string;
  env: Record<string, ToolCredentialValue>;
}
export type ToolCredentials = Record<string, PinnedToolCredentials>;

export type AuditKind =
  | "credential_put"
  | "credential_delete"
  | "binding_put"
  | "binding_delete"
  | "binding_stale_drop"
  | "binding_incomplete_drop"
  | "credential_leaked_to_workspace"
  | "approval_created"
  | "approval_resolved"
  | "browser_handoff"
  | "categories_update"
  | "categories_reset";

export interface AuditEntry {
  at: string;
  kind: AuditKind;
  actor: "admin" | `telegram:${string}` | "system";
  tool_id?: string;
  tool_version?: number;
  source_sha256?: string;
  /** Collection grant: the collection id + reviewed revision (never values). */
  collection_id?: string;
  collection_revision?: number;
  /** KEYS only, never values. */
  credential_keys?: string[];
  approval_id?: string;
  decision?: "approved" | "denied" | "expired" | "cancelled";
  note?: string;
  /** Browser handoff audit details (action is kept for compatibility). */
  action?: string;
  task_id?: string;
  status?: string;
  reason?: string;
  duration_ms?: number;
  url?: string | null;
  title?: string | null;
  before_screenshot_bytes?: number;
  after_screenshot_bytes?: number;
}

export const MIN_SECRET_LENGTH = 8;
const CREDENTIAL_KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,62}$/;

/**
 * Names a binding must never target: runtime hijacking (loader/interpreter
 * hooks, PATH/HOME/TMPDIR, shell + git config) and credential-bearing names
 * the service already owns. `GIT_ASKPASS` is denied as a binding target even
 * though §1.3.1 sets it internally — the service controls it; a human must not
 * point it at an arbitrary stored value.
 */
export const ENV_NAME_DENYLIST: ReadonlySet<string> = new Set([
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "IFS",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_ASKPASS",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "XDG_CONFIG_HOME",
  "HOME",
  "TMPDIR",
  "OPENROUTER_API_KEY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

/**
 * Validate a bound env var name. Throws with a message naming the offending
 * key. Called at binding-write time (credentials-api) as UX and again at
 * injection time in the worker (the invariant).
 */
export function validateCredentialEnvName(name: unknown): string {
  if (typeof name !== "string" || name === "") {
    throw new Error("env name must be a non-empty string");
  }
  if (ENV_NAME_DENYLIST.has(name)) {
    throw new Error(`env name "${name}" is not allowed as a credential binding target (runtime-hijacking or credential-bearing)`);
  }
  if (SCRUB_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new Error(`env name "${name}" must not start with a reserved prefix (${SCRUB_PREFIXES.join(", ")})`);
  }
  if (!ENV_NAME_RE.test(name)) {
    throw new Error(`env name "${name}" must match ${ENV_NAME_RE}`);
  }
  return name;
}

/** Append-only JSONL audit log kinds grouped by the `kind=credential|approval` query. */
const CREDENTIAL_AUDIT_KINDS: ReadonlySet<AuditKind> = new Set([
  "credential_put",
  "credential_delete",
  "binding_put",
  "binding_delete",
  "binding_stale_drop",
  "binding_incomplete_drop",
  "credential_leaked_to_workspace",
]);
const APPROVAL_AUDIT_KINDS: ReadonlySet<AuditKind> = new Set(["approval_created", "approval_resolved"]);

/** Write `data` to `path` with 0600, atomically (tmp + rename). */
function writePrivate(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export class CredentialStore {
  private readonly credentialsPath: string;
  private readonly bindingsPath: string;
  private readonly auditPath: string;
  private readonly credentials = new Map<string, CredentialRecord>();
  private readonly bindings = new Map<string, CredentialBinding>();
  private readonly collectionBindings = new Map<string, CollectionCredentialBinding>();

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    this.credentialsPath = join(stateDir, "credentials.json");
    this.bindingsPath = join(stateDir, "credential-bindings.json");
    this.auditPath = join(stateDir, "audit.jsonl");
    this.load();
    // Defensive: a pre-existing world-readable file is tightened on startup.
    for (const path of [this.credentialsPath, this.bindingsPath, this.auditPath]) {
      try {
        if (existsSync(path)) chmodSync(path, 0o600);
      } catch {
        // best effort; the next write re-applies 0600
      }
    }
  }

  private load(): void {
    try {
      if (existsSync(this.credentialsPath)) {
        const parsed = JSON.parse(readFileSync(this.credentialsPath, "utf8")) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          for (const value of Object.values(parsed)) {
            const record = value as Partial<CredentialRecord>;
            if (record && typeof record.key === "string" && (record.kind === "secret" || record.kind === "config")) {
              this.credentials.set(record.key, record as CredentialRecord);
            }
          }
        }
      }
    } catch (error) {
      // Corrupt store: refuse to silently drop secrets. Log and start empty;
      // a subsequent write would overwrite, so make the failure loud.
      console.error(`isidore: credentials: failed to load ${this.credentialsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (existsSync(this.bindingsPath)) {
        const parsed = JSON.parse(readFileSync(this.bindingsPath, "utf8")) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          // Current format: { bindings: {...}, collectionBindings: {...} }.
          // Legacy format: a flat Record<tool_id, CredentialBinding> — migrate
          // it on load (the next write persists the new shape).
          const wrapped = Object.prototype.hasOwnProperty.call(parsed, "bindings") || Object.prototype.hasOwnProperty.call(parsed, "collectionBindings");
          const rawBindings = wrapped ? (parsed.bindings as Record<string, unknown> | undefined) ?? {} : parsed;
          for (const value of Object.values(rawBindings)) {
            const binding = value as Partial<CredentialBinding>;
            if (binding && typeof binding.tool_id === "string" && Number.isInteger(binding.version)) {
              this.bindings.set(binding.tool_id, binding as CredentialBinding);
            }
          }
          if (wrapped) {
            const rawCollections = (parsed.collectionBindings as Record<string, unknown> | undefined) ?? {};
            for (const value of Object.values(rawCollections)) {
              const binding = value as Partial<CollectionCredentialBinding>;
              if (binding && typeof binding.collection_id === "string" && Number.isInteger(binding.revision) && binding.members && typeof binding.members === "object") {
                this.collectionBindings.set(binding.collection_id, binding as CollectionCredentialBinding);
              }
            }
          }
        }
      }
    } catch (error) {
      console.error(`isidore: credentials: failed to load ${this.bindingsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private writeCredentials(): void {
    const sorted = Object.fromEntries([...this.credentials.entries()].sort(([a], [b]) => a.localeCompare(b)));
    writePrivate(this.credentialsPath, `${JSON.stringify(sorted, null, 2)}\n`);
  }

  private writeBindings(): void {
    const sorted = Object.fromEntries([...this.bindings.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const sortedCollections = Object.fromEntries([...this.collectionBindings.entries()].sort(([a], [b]) => a.localeCompare(b)));
    writePrivate(this.bindingsPath, `${JSON.stringify({ bindings: sorted, collectionBindings: sortedCollections }, null, 2)}\n`);
  }

  // --- credential/config CRUD ------------------------------------------------

  /** Create or replace a credential. Secrets shorter than MIN_SECRET_LENGTH are refused. */
  put(input: { key: string; value: string; kind: CredentialKind; description?: string }): CredentialRecord {
    const { key, value, kind } = input;
    if (typeof key !== "string" || !CREDENTIAL_KEY_RE.test(key)) {
      throw new Error(`credential key must match ${CREDENTIAL_KEY_RE}`);
    }
    if (kind !== "secret" && kind !== "config") {
      throw new Error('credential kind must be "secret" or "config"');
    }
    if (typeof value !== "string" || value === "") {
      throw new Error("credential value must be a non-empty string");
    }
    if (kind === "secret" && value.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `secret value must be at least ${MIN_SECRET_LENGTH} characters: shorter values cannot be redacted from tool output safely`,
      );
    }
    const description = typeof input.description === "string" ? input.description : "";
    const record: CredentialRecord = { key, kind, value, description, updated_at: utcnow() };
    this.credentials.set(key, record);
    this.writeCredentials();
    return record;
  }

  /** Internal read of raw value (injection path). Never expose to the admin API for secrets. */
  get(key: string): CredentialRecord | undefined {
    return this.credentials.get(key);
  }

  has(key: string): boolean {
    return this.credentials.has(key);
  }

  keys(): string[] {
    return [...this.credentials.keys()].sort();
  }

  private summarize(record: CredentialRecord): CredentialSummary {
    const base: CredentialSummary = {
      key: record.key,
      kind: record.kind,
      description: record.description,
      updated_at: record.updated_at,
      hasValue: typeof record.value === "string" && record.value.length > 0,
    };
    // Config is readable; secret plaintext never leaves the store.
    return record.kind === "config" ? { ...base, value: record.value } : base;
  }

  list(): CredentialSummary[] {
    return [...this.credentials.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((record) => this.summarize(record));
  }

  summary(key: string): CredentialSummary | null {
    const record = this.credentials.get(key);
    return record ? this.summarize(record) : null;
  }

  delete(key: string): boolean {
    if (!this.credentials.delete(key)) return false;
    this.writeCredentials();
    return true;
  }

  // --- bindings --------------------------------------------------------------

  /** Create or replace the binding for a tool. Validates every env name and key. */
  putBinding(binding: CredentialBinding): CredentialBinding {
    if (!binding || typeof binding.tool_id !== "string" || binding.tool_id === "") {
      throw new Error("binding.tool_id is required");
    }
    if (!Number.isInteger(binding.version) || binding.version <= 0) {
      throw new Error("binding.version must be a positive integer");
    }
    if (typeof binding.source_sha256 !== "string" || binding.source_sha256 === "") {
      throw new Error("binding.source_sha256 is required");
    }
    if (!binding.env || typeof binding.env !== "object" || Array.isArray(binding.env)) {
      throw new Error("binding.env must be an object mapping env names to credential keys");
    }
    const env = binding.env as Record<string, unknown>;
    if (Object.keys(env).length === 0) {
      throw new Error("binding.env must map at least one env name (use DELETE to unbind)");
    }
    for (const [name, value] of Object.entries(env)) {
      validateCredentialEnvName(name);
      if (typeof value !== "string" || value === "") {
        throw new Error(`binding.env["${name}"] must name a credential key`);
      }
      if (!this.credentials.has(value)) {
        throw new Error(`binding.env["${name}"] references unknown credential "${value}"`);
      }
    }
    const stored: CredentialBinding = {
      ...binding,
      env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value as string])),
      bound_by: "human",
    };
    this.bindings.set(stored.tool_id, stored);
    this.writeBindings();
    return stored;
  }

  getBinding(toolId: string): CredentialBinding | undefined {
    return this.bindings.get(toolId);
  }

  listBindings(): CredentialBinding[] {
    return [...this.bindings.values()].sort((a, b) => a.tool_id.localeCompare(b.tool_id));
  }

  deleteBinding(toolId: string): boolean {
    if (!this.bindings.delete(toolId)) return false;
    this.writeBindings();
    return true;
  }

  /** Bindings referencing a credential key (used by DELETE ...?force=1 guard). */
  bindingsForCredential(key: string): CredentialBinding[] {
    return this.listBindings().filter((binding) => Object.values(binding.env).includes(key));
  }

  // --- collection bindings -----------------------------------------------------

  /**
   * Create or replace the binding for a collection snapshot. Validates the
   * revision, every member pin and every env name/key (same rules as
   * per-tool bindings). The member snapshot is taken by the API layer from
   * the registry at review time; the store only validates its shape.
   */
  putCollectionBinding(binding: CollectionCredentialBinding): CollectionCredentialBinding {
    if (!binding || typeof binding.collection_id !== "string" || binding.collection_id === "") {
      throw new Error("binding.collection_id is required");
    }
    if (!Number.isInteger(binding.revision) || binding.revision <= 0) {
      throw new Error("binding.revision must be a positive integer");
    }
    if (!binding.members || typeof binding.members !== "object" || Array.isArray(binding.members)) {
      throw new Error("binding.members must be an object mapping tool ids to {version, source_sha256}");
    }
    for (const [toolId, pin] of Object.entries(binding.members)) {
      if (!pin || typeof pin !== "object" || !Number.isInteger(pin.version) || pin.version <= 0) {
        throw new Error(`binding.members["${toolId}"].version must be a positive integer`);
      }
      if (typeof pin.source_sha256 !== "string" || pin.source_sha256 === "") {
        throw new Error(`binding.members["${toolId}"].source_sha256 is required`);
      }
    }
    if (!binding.env || typeof binding.env !== "object" || Array.isArray(binding.env)) {
      throw new Error("binding.env must be an object mapping env names to credential keys");
    }
    const env = binding.env as Record<string, unknown>;
    if (Object.keys(env).length === 0) {
      throw new Error("binding.env must map at least one env name (use DELETE to unbind)");
    }
    for (const [name, value] of Object.entries(env)) {
      validateCredentialEnvName(name);
      if (typeof value !== "string" || value === "") {
        throw new Error(`binding.env["${name}"] must name a credential key`);
      }
      if (!this.credentials.has(value)) {
        throw new Error(`binding.env["${name}"] references unknown credential "${value}"`);
      }
    }
    const warnings = Array.isArray(binding.warnings) ? binding.warnings.filter((warning) => typeof warning === "string") : [];
    const stored: CollectionCredentialBinding = {
      collection_id: binding.collection_id,
      revision: binding.revision,
      members: Object.fromEntries(
        Object.entries(binding.members).map(([toolId, pin]) => [toolId, { version: pin.version, source_sha256: pin.source_sha256 }]),
      ),
      env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value as string])),
      bound_by: "human",
      bound_at: typeof binding.bound_at === "string" && binding.bound_at !== "" ? binding.bound_at : utcnow(),
      ...(typeof binding.note === "string" ? { note: binding.note } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    this.collectionBindings.set(stored.collection_id, stored);
    this.writeBindings();
    return stored;
  }

  getCollectionBinding(collectionId: string): CollectionCredentialBinding | undefined {
    return this.collectionBindings.get(collectionId);
  }

  listCollectionBindings(): CollectionCredentialBinding[] {
    return [...this.collectionBindings.values()].sort((a, b) => a.collection_id.localeCompare(b.collection_id));
  }

  deleteCollectionBinding(collectionId: string): boolean {
    if (!this.collectionBindings.delete(collectionId)) return false;
    this.writeBindings();
    return true;
  }

  /** Collection bindings referencing a credential key. */
  collectionBindingsForCredential(key: string): CollectionCredentialBinding[] {
    return this.listCollectionBindings().filter((binding) => Object.values(binding.env).includes(key));
  }

  /**
   * Every binding (per-tool AND collection) referencing a credential key.
   * Used by DELETE /api/credentials/:key: a collection grant pins the secret
   * just as hard as a per-tool one.
   */
  referencesCredential(key: string): { tools: CredentialBinding[]; collections: CollectionCredentialBinding[] } {
    return { tools: this.bindingsForCredential(key), collections: this.collectionBindingsForCredential(key) };
  }

  // --- audit -----------------------------------------------------------------

  /** Append one entry to audit.jsonl (0600). Never pass credential values. */
  audit(entry: Omit<AuditEntry, "at"> & { at?: string }): AuditEntry {
    const { at, ...rest } = entry;
    const full: AuditEntry = { at: at ?? utcnow(), ...rest };
    appendFileSync(this.auditPath, `${JSON.stringify(full)}\n`, { mode: 0o600 });
    chmodSync(this.auditPath, 0o600);
    return full;
  }

  readAudit(opts: { kind?: "credential" | "approval"; limit?: number } = {}): AuditEntry[] {
    if (!existsSync(this.auditPath)) return [];
    let entries: AuditEntry[] = [];
    for (const line of readFileSync(this.auditPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        // Skip a torn/corrupt line rather than fail the whole read.
      }
    }
    if (opts.kind === "credential") entries = entries.filter((entry) => CREDENTIAL_AUDIT_KINDS.has(entry.kind));
    if (opts.kind === "approval") entries = entries.filter((entry) => APPROVAL_AUDIT_KINDS.has(entry.kind));
    if (opts.limit !== undefined && opts.limit > 0) entries = entries.slice(-opts.limit);
    return entries;
  }
}
