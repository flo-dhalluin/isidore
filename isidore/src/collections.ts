/**
 * Tool collection registry: groups of related tools under ONE human approval
 * and ONE credential binding (docs/briefs/tool-collections-plan.md).
 *
 * Layout (service-only; workers never read this tree — Landlock denies it):
 *   <stateDir>/collections/<id>.json   one mutable record per collection, 0600
 *
 * A collection carries a monotonically increasing `revision`, bumped whenever
 * a member tool is added, removed or updated. Human approval pins
 * `expected_revision` (TOCTOU guard) and a collection credential binding pins
 * `revision` PLUS an explicit per-member {version, source_sha256} snapshot, so
 * an agent that later edits one member or adds a new one cannot inherit the
 * human's grant: untouched members keep working, new/modified members fail
 * closed until a human reviews the diff and re-binds (runner.ts / mcp-proxy.ts).
 *
 * Live state (scope/status/ownership/membership) lives ONLY on the collection
 * record; member tools keep their own immutable version manifests in the tool
 * registry and reference their parent via ToolIndex.collection_id. All members
 * share the collection's scope and ownership; human approval
 * (approveCollectionPromotion in tools-api.ts) is the only path that makes an
 * agent-authored collection active+global.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateCredentialEnvName } from "./credentials.ts";
import { MAX_COLLECTIONS_PER_CONVERSATION, MAX_TOOLS_PER_CONVERSATION } from "./limits.ts";
import { newId } from "./store.ts";
import type { ToolScope, ToolStatus } from "./tools.ts";

export interface ToolCollection {
  /** "col_"+12hex. */
  id: string;
  /** ^[a-z][a-z0-9_-]{0,63}$, unique among the owner's collections + active globals. */
  name: string;
  description: string;
  scope: ToolScope;
  status: ToolStatus;
  owner_root_id: string | null;
  owner_task_id: string | null;
  /** Shared env-var REQUEST (never a grant); member tools may inherit it. */
  required_credentials: string[];
  /** Optional default values for credential env vars (env var name -> default string). */
  credential_defaults?: Record<string, string>;
  tool_ids: string[];
  /** 1-based; increments on member add/remove/update. */
  revision: number;
  /** Agent's stated reason when it requested promotion; cleared on other status changes. */
  promotion_reason?: string;
}

/** Authoring input; scope and ownership come from the authenticated caller. */
export interface CollectionInput {
  name: string;
  description: string;
  required_credentials?: string[];
  credential_defaults?: Record<string, string>;
}

export interface CollectionOwner {
  scope: ToolScope;
  rootId: string | null;
  taskId: string | null;
  /** "human" activates a global collection immediately; anything else born pending. */
  origin: string;
}

export interface CollectionFilter {
  scope?: ToolScope;
  status?: ToolStatus;
  owner_root_id?: string | null;
  owner_task_id?: string | null;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const TOOL_SCOPES: ReadonlySet<string> = new Set(["task", "conversation", "global"]);
const TOOL_STATUSES: ReadonlySet<string> = new Set(["active", "disabled", "pending_approval"]);
const MAX_REQUIRED_CREDENTIALS = 32;

/** Shared required_credentials validation for create() and update(). */
function validateRequiredCredentials(input: unknown): string[] {
  const requiredCredentials = input ?? [];
  if (!Array.isArray(requiredCredentials)) throw new Error("required_credentials must be an array of env var names");
  if (requiredCredentials.length > MAX_REQUIRED_CREDENTIALS) {
    throw new Error(`required_credentials may name at most ${MAX_REQUIRED_CREDENTIALS} env vars`);
  }
  const seen = new Set<string>();
  for (const name of requiredCredentials) {
    validateCredentialEnvName(name);
    if (seen.has(name)) throw new Error(`required_credentials must not contain duplicates: ${name}`);
    seen.add(name);
  }
  return requiredCredentials as string[];
}

/** Shared credential_defaults validation for create() and update(). */
function validateCredentialDefaults(input: unknown): Record<string, string> | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("credential_defaults must be an object mapping env var names to default strings");
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_REQUIRED_CREDENTIALS) {
    throw new Error(`credential_defaults may name at most ${MAX_REQUIRED_CREDENTIALS} env vars`);
  }
  const defaults: Record<string, string> = {};
  for (const [name, value] of entries) {
    validateCredentialEnvName(name);
    if (typeof value !== "string") {
      throw new Error(`credential_defaults "${name}" must be a string`);
    }
    defaults[name] = value;
  }
  return Object.keys(defaults).length > 0 ? defaults : undefined;
}

/** Defensive shape check for an on-disk record; corrupt files are skipped, not trusted. */
function isValidCollectionRecord(collection: unknown): collection is ToolCollection {
  if (!collection || typeof collection !== "object") return false;
  const record = collection as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    NAME_RE.test(record.name) &&
    typeof record.description === "string" &&
    typeof record.scope === "string" &&
    TOOL_SCOPES.has(record.scope) &&
    typeof record.status === "string" &&
    TOOL_STATUSES.has(record.status) &&
    (record.owner_root_id === null || typeof record.owner_root_id === "string") &&
    (record.owner_task_id === null || typeof record.owner_task_id === "string") &&
    Array.isArray(record.required_credentials) &&
    (record.credential_defaults === undefined ||
      (typeof record.credential_defaults === "object" &&
        record.credential_defaults !== null &&
        !Array.isArray(record.credential_defaults) &&
        Object.values(record.credential_defaults).every((v) => typeof v === "string"))) &&
    Array.isArray(record.tool_ids) &&
    record.tool_ids.every((toolId) => typeof toolId === "string") &&
    Number.isInteger(record.revision) &&
    (record.revision as number) >= 1
  );
}

/**
 * In-memory index over the on-disk collection records, one 0600 JSON file per
 * collection. Sync fs, single process — same atomic-write pattern as
 * ToolRegistry / CredentialStore.
 */
export class CollectionRegistry {
  private readonly root: string;
  private readonly collections = new Map<string, ToolCollection>();

  constructor(root: string) {
    this.root = root;
    mkdirSync(this.root, { recursive: true });
    this.load();
  }

  private load(): void {
    for (const entry of readdirSync(this.root).sort()) {
      if (!entry.startsWith("col_") || !entry.endsWith(".json")) continue;
      const path = join(this.root, entry);
      try {
        const collection = JSON.parse(readFileSync(path, "utf8")) as ToolCollection;
        if (isValidCollectionRecord(collection)) {
          this.collections.set(collection.id, collection);
        } else {
          console.error(`isidore: collection registry: skipping ${path}: invalid collection shape`);
        }
        // Defensive: tighten a pre-existing world-readable file.
        chmodSync(path, 0o600);
      } catch (error) {
        console.error(`isidore: collection registry: skipping ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private write(collection: ToolCollection): void {
    const path = join(this.root, `${collection.id}.json`);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(collection, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  }

  /** Uniqueness among the owner's collections (any status) + ACTIVE globals. */
  private assertNameAvailable(name: string, owner: CollectionOwner, excludeId: string | null): void {
    for (const collection of this.collections.values()) {
      if (collection.id === excludeId) continue;
      const sameOwner =
        (owner.rootId !== null && collection.owner_root_id === owner.rootId) ||
        (owner.taskId !== null && collection.owner_task_id === owner.taskId);
      const visible = sameOwner || (collection.scope === "global" && collection.status === "active");
      if (visible && collection.name === name) {
        throw new Error(`collection name "${name}" already exists`);
      }
    }
  }

  /**
   * Create a collection. `toolIds` supports one-shot creation together with
   * its member tools (the caller creates the tools first and passes their
   * ids); the revision starts at 1 either way. Agent-authored globals are
   * born pending_approval and KEEP creator ownership until human approval.
   */
  create(input: CollectionInput, owner: CollectionOwner, opts: { toolIds?: string[]; forcePendingApproval?: boolean } = {}): ToolCollection {
    if (!input || typeof input !== "object") throw new Error("collection input must be an object");
    if (typeof input.name !== "string" || !NAME_RE.test(input.name)) {
      throw new Error("collection name must match ^[a-z][a-z0-9_-]{0,63}$");
    }
    if (typeof input.description !== "string" || input.description.trim() === "") {
      throw new Error("collection description must be a non-empty string");
    }
    if (!TOOL_SCOPES.has(owner.scope)) throw new Error("collection scope must be task, conversation or global");
    if (owner.scope === "conversation" && !owner.rootId) throw new Error("conversation scope requires a rootId");
    if (owner.scope === "task" && (!owner.rootId || !owner.taskId)) throw new Error("task scope requires rootId and taskId");
    const bornPending = owner.scope === "global" && (owner.origin !== "human" || opts.forcePendingApproval);
    if (bornPending && (!owner.rootId || !owner.taskId)) {
      throw new Error("a pending global collection requires creator rootId and taskId (ownership is kept until human approval)");
    }
    const requiredCredentials = validateRequiredCredentials(input.required_credentials);
    const credentialDefaults = validateCredentialDefaults(input.credential_defaults);
    const toolIds = opts.toolIds ?? [];
    if (toolIds.length > MAX_TOOLS_PER_CONVERSATION) {
      throw new Error(`a collection may hold at most ${MAX_TOOLS_PER_CONVERSATION} tools`);
    }
    if (new Set(toolIds).size !== toolIds.length) throw new Error("collection tool_ids must not contain duplicates");
    this.assertNameAvailable(input.name, owner, null);
    if (owner.rootId) {
      const count = [...this.collections.values()].filter((collection) => collection.owner_root_id === owner.rootId).length;
      if (count >= MAX_COLLECTIONS_PER_CONVERSATION) {
        throw new Error(`conversation already has ${MAX_COLLECTIONS_PER_CONVERSATION} collections`);
      }
    }
    const status: ToolStatus = bornPending ? "pending_approval" : "active";
    const unowned = owner.scope === "global" && !bornPending;
    const collection: ToolCollection = {
      id: newId("col"),
      name: input.name,
      description: input.description,
      scope: owner.scope,
      status,
      owner_root_id: unowned ? null : owner.rootId,
      owner_task_id: unowned ? null : owner.taskId,
      required_credentials: requiredCredentials,
      ...(credentialDefaults !== undefined ? { credential_defaults: credentialDefaults } : {}),
      tool_ids: [...toolIds],
      revision: 1,
    };
    this.collections.set(collection.id, collection);
    this.write(collection);
    return collection;
  }

  get(id: string): ToolCollection | undefined {
    return this.collections.get(id);
  }

  list(filter: CollectionFilter = {}): ToolCollection[] {
    const collections = [...this.collections.values()].filter((collection) =>
      (Object.keys(filter) as Array<keyof CollectionFilter>).every((key) => filter[key] === undefined || collection[key] === filter[key]),
    );
    collections.sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
    return collections;
  }

  /** Append a member tool and bump the revision (the human's pin must break). */
  addMember(id: string, toolId: string): ToolCollection {
    const collection = this.collections.get(id);
    if (!collection) throw new Error(`unknown collection: ${id}`);
    if (collection.tool_ids.includes(toolId)) throw new Error(`tool ${toolId} is already a member of ${id}`);
    if (collection.tool_ids.length >= MAX_TOOLS_PER_CONVERSATION) {
      throw new Error(`a collection may hold at most ${MAX_TOOLS_PER_CONVERSATION} tools`);
    }
    collection.tool_ids.push(toolId);
    collection.revision += 1;
    this.write(collection);
    return collection;
  }

  /** Drop a member tool and bump the revision. No-op when not a member. */
  removeMember(id: string, toolId: string): ToolCollection {
    const collection = this.collections.get(id);
    if (!collection) throw new Error(`unknown collection: ${id}`);
    const at = collection.tool_ids.indexOf(toolId);
    if (at === -1) return collection;
    collection.tool_ids.splice(at, 1);
    collection.revision += 1;
    this.write(collection);
    return collection;
  }

  /** A member tool published a new version: bump so approval/binding pins break. */
  bumpRevision(id: string): ToolCollection {
    const collection = this.collections.get(id);
    if (!collection) throw new Error(`unknown collection: ${id}`);
    collection.revision += 1;
    this.write(collection);
    return collection;
  }

  /**
   * Human self-service repair (issue #42): correct an under-declared
   * required_credentials list (and/or the description) without touching
   * scope/status/ownership/membership. ALWAYS bumps the revision, so any
   * existing credential binding goes stale: an edit never rewrites a
   * binding's env — a human must re-review and re-bind (fail-closed preserved).
   * Validation runs BEFORE any mutation, so a refused patch changes nothing.
   */
  update(id: string, patch: { required_credentials?: string[]; credential_defaults?: Record<string, string>; description?: string }): ToolCollection {
    const collection = this.collections.get(id);
    if (!collection) throw new Error(`unknown collection: ${id}`);
    if (
      !patch ||
      typeof patch !== "object" ||
      (patch.required_credentials === undefined && patch.credential_defaults === undefined && patch.description === undefined)
    ) {
      throw new Error("update requires required_credentials, credential_defaults and/or description");
    }
    if (patch.description !== undefined && (typeof patch.description !== "string" || patch.description.trim() === "")) {
      throw new Error("collection description must be a non-empty string");
    }
    const requiredCredentials =
      patch.required_credentials !== undefined ? validateRequiredCredentials(patch.required_credentials) : null;
    const hasDefaultsPatch = patch.credential_defaults !== undefined;
    const credentialDefaults = hasDefaultsPatch ? validateCredentialDefaults(patch.credential_defaults) : undefined;
    if (patch.description !== undefined) collection.description = patch.description;
    if (requiredCredentials !== null) collection.required_credentials = [...requiredCredentials];
    if (hasDefaultsPatch) {
      if (credentialDefaults !== undefined) collection.credential_defaults = credentialDefaults;
      else delete collection.credential_defaults;
    }
    collection.revision += 1;
    this.write(collection);
    return collection;
  }

  setStatus(id: string, status: ToolStatus): boolean {
    if (!TOOL_STATUSES.has(status)) throw new Error(`invalid collection status: ${status}`);
    const collection = this.collections.get(id);
    if (!collection) return false;
    collection.status = status;
    if (status !== "pending_approval") delete collection.promotion_reason;
    this.write(collection);
    return true;
  }

  /** Agent-requested promotion: pending_approval + the stated reason. */
  requestPromotion(id: string, reason: string): boolean {
    const collection = this.collections.get(id);
    if (!collection) return false;
    collection.status = "pending_approval";
    collection.promotion_reason = reason;
    this.write(collection);
    return true;
  }

  /**
   * Human approval: active + global + ownership cleared + reason dropped in
   * ONE atomic record write (mirrors ToolRegistry.approve). The caller
   * (approveCollectionPromotion) pre-flights every member first.
   */
  approve(id: string): boolean {
    const collection = this.collections.get(id);
    if (!collection) return false;
    collection.status = "active";
    collection.scope = "global";
    collection.owner_root_id = null;
    collection.owner_task_id = null;
    delete collection.promotion_reason;
    this.write(collection);
    return true;
  }

  remove(id: string): boolean {
    if (!this.collections.delete(id)) return false;
    rmSync(join(this.root, `${id}.json`), { force: true });
    return true;
  }

  /** Conversation deletion cascade: every collection owned by the root. */
  removeConversation(rootId: string): string[] {
    const removed: string[] = [];
    for (const collection of this.list({ owner_root_id: rootId })) {
      if (this.remove(collection.id)) removed.push(collection.id);
    }
    return removed;
  }
}