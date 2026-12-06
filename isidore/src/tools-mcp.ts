/**
 * Tools authoring MCP (Phase 3): a minimal STATELESS streamable-HTTP JSON-RPC
 * endpoint at POST /mcp/tools, hosted on the isidore Fastify app. No new npm
 * dependencies — just Fastify + node builtins.
 *
 * Spec choices (verified against the pinned @earendil-works/pi-mcp client):
 *  - initialize replies protocolVersion "2025-03-26" (in the client's
 *    SUPPORTED_PROTOCOL_VERSIONS), capabilities {tools:{}}, serverInfo.
 *  - Notifications (no "id") are acknowledged with 202 and an empty body;
 *    requests get application/json responses (the client accepts JSON or SSE).
 *  - No Mcp-Session-Id is issued; an incoming one is tolerated and ignored
 *    (every request is authenticated and self-contained). GET/DELETE -> 405,
 *    which the client treats as "no server-to-client stream" / no-op close.
 *  - Batch arrays are supported; an all-notification batch gets 202.
 *  - Tool execution errors are MCP results with isError:true (not JSON-RPC
 *    errors); protocol problems use JSON-RPC error codes.
 *
 * Auth: resolveAuth (admin Bearer or per-task Bearer). Every operation is
 * scoped to the caller's conversation; provenance comes from the token scope,
 * NEVER from arguments. Mutations return structuredContent so the worker's
 * same-turn tool_result hook can register/disable tools live.
 *
 * Tool collections (collections.ts): collection_create (one-shot or empty),
 * collection_list, collection_get, collection_update and
 * collection_request_promotion, plus a create-only collection_id on
 * tool_create. Membership is live index state; additions/updates/removals bump
 * the collection revision so a human's approval/binding pin breaks.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { deny, resolveAuth, type Auth } from "./auth.ts";
import type { CollectionOwner, CollectionRegistry, ToolCollection } from "./collections.ts";
import type { CredentialStore } from "./credentials.ts";
import { removeToolCacheCopies, stageToolCache } from "./tool-cache.ts";
import type { TaskScope, TokenRegistry } from "./tokens.ts";
import type { ResolvedTool, ToolIndex, ToolInput, ToolKind, ToolManifest, ToolRegistry, ToolScope } from "./tools.ts";
import { withLiveState } from "./tools.ts";

export interface ToolsMcpOptions {
  registry: ToolRegistry;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  toolCacheRoot: string;
  /**
   * Optional credential store: when present, tool_remove garbage-collects the
   * removed tool's orphaned binding (docs/briefs/tool-plan.md §1.2.2).
   */
  credentials?: CredentialStore;
  /**
   * Optional collection registry: when present, the collection_* operations
   * and tool_create's collection_id are available (tool-collections plan).
   */
  collections?: CollectionRegistry;
}

type Caller = NonNullable<Auth>;

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "isidore-tools", version: "0.1.0" };

/** Flat authoring args accepted by tool_create/tool_update (whitelist). */
const AUTHOR_ARGS: ReadonlySet<string> = new Set([
  "name",
  "kind",
  "description",
  "input_schema",
  "files",
  "url",
  "headers",
  "argv",
  "timeout_seconds",
  "scope",
  "exposure",
  "required_credentials",
  "requires_approval",
  "approval_timeout_seconds",
  "collection_id",
]);
const TOOL_SCOPES: ReadonlySet<string> = new Set(["task", "conversation", "global"]);

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function rpcResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function assertArgs(args: unknown, allowed: ReadonlySet<string>, required: string[] = []): Record<string, unknown> {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be an object");
  const record = args as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    // Unknown keys are rejected outright: provenance/ownership fields can
    // never be smuggled in through arguments.
    if (!allowed.has(key)) throw new Error(`unknown argument: ${key}`);
  }
  for (const key of required) {
    if (record[key] === undefined) throw new Error(`missing required argument: ${key}`);
  }
  return record;
}

/** Map flat authoring args onto a ToolInput; update falls back to the current manifest. */
function buildInput(args: Record<string, unknown>, current?: ToolManifest): ToolInput {
  const kind = (args.kind ?? current?.kind) as ToolKind;
  // Extension tools are inert through this MCP (sources are human-managed and
  // never staged), so they are rejected for ALL callers — including admin.
  // Humans author them through the admin API (POST /api/tools); the registry
  // itself keeps extension support.
  if (kind === "extension") {
    throw new Error("extension tools are human-authored via the admin API (POST /api/tools); the tools MCP only authors command and mcp tools");
  }
  const input: ToolInput = {
    name: (args.name ?? current?.name) as string,
    kind,
    description: (args.description ?? current?.description) as string,
  };
  const schema = args.input_schema ?? current?.input_schema;
  if (schema !== undefined) input.input_schema = schema as object;
  const requiredCredentials = args.required_credentials ?? current?.required_credentials;
  if (requiredCredentials !== undefined) input.required_credentials = requiredCredentials as string[];
  const requiresApproval = args.requires_approval ?? current?.requires_approval;
  if (requiresApproval !== undefined) input.requires_approval = requiresApproval as boolean;
  const approvalTimeout = args.approval_timeout_seconds ?? current?.approval_timeout_seconds;
  if (approvalTimeout !== undefined) input.approval_timeout_seconds = approvalTimeout as number;
  if (kind === "command") {
    const timeout = args.timeout_seconds ?? current?.command?.timeout_seconds;
    input.command = {
      argv: (args.argv ?? current?.command?.argv) as string[],
      files: (args.files ?? current?.command?.files ?? {}) as Record<string, string>,
      ...(timeout !== undefined ? { timeout_seconds: timeout as number } : {}),
    };
  } else if (kind === "mcp") {
    const headers = args.headers ?? current?.mcp?.headers;
    const exposure = args.exposure ?? current?.mcp?.exposure;
    const timeout = args.timeout_seconds ?? current?.mcp?.timeout;
    input.mcp = {
      url: (args.url ?? current?.mcp?.url) as string,
      ...(headers !== undefined ? { headers: headers as Record<string, string> } : {}),
      ...(exposure !== undefined ? { exposure: exposure as "direct" | "codemode" | "deferred" } : {}),
      ...(timeout !== undefined ? { timeout: timeout as number } : {}),
    };
  }
  return input;
}

/**
 * Visibility: a task sees its OWN tools (owner_root_id/owner_task_id match,
 * ANY status — including its pending globals) plus globals ONLY when active.
 * Pending globals of other conversations are invisible (no manifest/source
 * leak, no existence leak). Admin sees everything.
 */
function canSee(index: ToolIndex, caller: Caller): boolean {
  if (caller.kind === "admin") return true;
  const scope: TaskScope = caller.scope;
  if (index.owner_root_id === scope.rootId || index.owner_task_id === scope.taskId) return true;
  return index.scope === "global" && index.status === "active";
}

/**
 * Mutations need ownership (admin bypasses). The creator may manage its own
 * tools in ANY status — including its pending globals (withdraw/update/
 * disable/remove). Active globals are unowned, hence admin-only.
 */
function canMutate(index: ToolIndex, caller: Caller): boolean {
  if (caller.kind === "admin") return true;
  const scope: TaskScope = caller.scope;
  return index.owner_root_id === scope.rootId || index.owner_task_id === scope.taskId;
}

function ownedIndex(registry: ToolRegistry, id: unknown, caller: Caller, mutate: boolean): ToolIndex {
  if (typeof id !== "string" || id === "") throw new Error("id is required");
  const index = registry.getIndex(id);
  // Same message for missing and invisible: no existence leak across conversations.
  if (!index || !canSee(index, caller)) throw new Error(`unknown tool: ${id}`);
  if (mutate && !canMutate(index, caller)) throw new Error(`tool ${id} is global; only a human admin may modify it`);
  return index;
}

/**
 * Collection visibility mirrors canSee: a task sees its OWN collections
 * (owner_root_id/owner_task_id match, ANY status — including its pending
 * globals) plus globals ONLY when active. Admin sees everything.
 */
function canSeeCollection(collection: ToolCollection, caller: Caller): boolean {
  if (caller.kind === "admin") return true;
  const scope: TaskScope = caller.scope;
  if (collection.owner_root_id === scope.rootId || collection.owner_task_id === scope.taskId) return true;
  return collection.scope === "global" && collection.status === "active";
}

/** Mutations need ownership (admin bypasses); active globals are admin-only. */
function canMutateCollection(collection: ToolCollection, caller: Caller): boolean {
  if (caller.kind === "admin") return true;
  const scope: TaskScope = caller.scope;
  return collection.owner_root_id === scope.rootId || collection.owner_task_id === scope.taskId;
}

function ownedCollection(collections: CollectionRegistry, id: unknown, caller: Caller, mutate: boolean): ToolCollection {
  if (typeof id !== "string" || id === "") throw new Error("id is required");
  const collection = collections.get(id);
  // Same message for missing and invisible: no existence leak across conversations.
  if (!collection || !canSeeCollection(collection, caller)) throw new Error(`unknown collection: ${id}`);
  if (mutate && !canMutateCollection(collection, caller)) {
    throw new Error(`collection ${id} is global; only a human admin may modify it`);
  }
  return collection;
}

/** Live status/scope lives on the index; manifests are immutable per version. */
function withLiveStatus(manifest: ToolManifest, index: ToolIndex): ToolManifest {
  return withLiveState(manifest, index);
}

/** Stage the caller's cache copy for a freshly authored command/extension version. */
function stageForCaller(
  registry: ToolRegistry,
  toolCacheRoot: string,
  manifest: ToolManifest,
  caller: Caller,
): string | null {
  if (caller.kind !== "task") return null; // admin globals are staged per-conversation at spawn
  // Only active tools are staged: disabled/pending_approval tools must not
  // get a fresh executable cache copy (pending globals are not runnable yet).
  if (manifest.status !== "active") return null;
  if (manifest.kind !== "command" && manifest.kind !== "extension") return null;
  const resolved: ResolvedTool[] = [{ manifest, cachePath: null }];
  stageToolCache(registry, toolCacheRoot, caller.scope.rootId, resolved);
  return resolved[0].cachePath;
}

// --- tools/call operations -------------------------------------------------

function toolCreate(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { registry, toolCacheRoot, collections } = opts;
  // An optional parent collection pins the tool's scope to the collection's.
  let collection: ToolCollection | undefined;
  const collectionId = args.collection_id;
  if (typeof collectionId === "string" && collectionId !== "") {
    if (!collections) throw new Error("collections are not available");
    collection = ownedCollection(collections, collectionId, caller, true);
    // Tool collections are shared by SCOPE + OWNERSHIP (brief §1.1): members
    // share the collection's scope and ownership. canMutateCollection matches
    // rootId OR taskId, so a sibling task in the same conversation would pass
    // ownership but author a member whose owner_task_id differs — invisible to
    // the owning task because resolveFor's task scope matches owner_task_id
    // only. Conversation-scoped collections stay shareable across the whole
    // conversation (matches per-tool canMutate semantics); admin callers never
    // reach here for non-global scope (the scope check below rejects them).
    if (
      collection.scope === "task" &&
      caller.kind === "task" &&
      (collection.owner_root_id !== caller.scope.rootId || collection.owner_task_id !== caller.scope.taskId)
    ) {
      throw new Error(`collection ${collection.id} belongs to another task; only its owning task may add members`);
    }
  }
  const scopeArg = (args.scope ?? collection?.scope ?? (caller.kind === "admin" ? "global" : "conversation")) as string;
  if (!TOOL_SCOPES.has(scopeArg)) throw new Error("scope must be task, conversation or global");
  const scope = scopeArg as ToolScope;
  if (collection && args.scope !== undefined && scope !== collection.scope) {
    throw new Error("tool scope must match collection scope");
  }
  if (caller.kind === "admin" && scope !== "global") {
    throw new Error("conversation/task scope requires a task token (admin authors global tools)");
  }
  const input = buildInput(args);
  // Inherit the collection's shared credential request when the tool omits
  // its own: one eventual binding covers every member.
  if (collection && args.required_credentials === undefined && collection.required_credentials.length > 0) {
    input.required_credentials = [...collection.required_credentials];
  }
  // Provenance and ownership come ONLY from the authenticated caller.
  const owner =
    caller.kind === "task"
      ? { scope, rootId: caller.scope.rootId, taskId: caller.scope.taskId, origin: caller.scope.origin }
      : { scope: "global" as ToolScope, rootId: null, taskId: null, origin: "human" };
  // A task token asking for global scope ALWAYS awaits human approval, even
  // if the task's origin string happens to be "human". forcePendingApproval
  // makes the registry write the FINAL status into the version manifest once
  // (no active-then-pending flip). Pending globals keep creator ownership;
  // Phase 4 approval clears it (registry.clearOwnership).
  const manifest = registry.create(input, owner, { forcePendingApproval: caller.kind === "task" && scope === "global" });
  let updated: ToolCollection | undefined;
  if (collection && collections) {
    updated = collections.addMember(collection.id, manifest.id);
    registry.setCollection(manifest.id, collection.id);
  }
  const cachePath = stageForCaller(registry, toolCacheRoot, manifest, caller);
  return collection ? { manifest, cachePath, collection: updated } : { manifest, cachePath };
}

function toolList(registry: ToolRegistry, caller: Caller): unknown {
  const tools: ToolManifest[] = [];
  for (const index of registry.list()) {
    if (!canSee(index, caller)) continue;
    const manifest = registry.get(index.id);
    if (manifest) tools.push(withLiveStatus(manifest, index));
  }
  return { tools };
}

function toolGet(registry: ToolRegistry, args: Record<string, unknown>, caller: Caller): unknown {
  const index = ownedIndex(registry, args.id, caller, false);
  let version: number | undefined;
  if (args.version !== undefined) {
    if (typeof args.version !== "number" || !Number.isInteger(args.version)) throw new Error("version must be an integer");
    version = args.version;
  }
  const manifest = registry.get(index.id, version);
  if (!manifest) throw new Error(`unknown tool version: ${index.id}@${args.version}`);
  return { manifest: withLiveStatus(manifest, index) };
}

function toolUpdate(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { registry, toolCacheRoot, collections } = opts;
  // Scope and collection are create-only: silently ignoring them would
  // mislead the caller.
  if (args.scope !== undefined) throw new Error("scope is create-only; tool_update cannot change a tool's scope");
  if (args.collection_id !== undefined) {
    throw new Error("collection_id is create-only; tool_update cannot change a tool's collection");
  }
  const index = ownedIndex(registry, args.id, caller, true);
  const current = registry.get(index.id);
  if (!current) throw new Error(`missing manifest for ${index.id}`);
  // A collection member's revision bump keeps the human approval/binding pin
  // honest. Without a collection registry an embedder could update the member
  // and silently leave the pin pointing at the old version, so fail closed
  // instead of mutating.
  if (index.collection_id && !collections) {
    throw new Error(`tool ${index.id} belongs to collection ${index.collection_id} but no collection registry is available`);
  }
  const input = buildInput(args, current);
  const manifest = registry.update(index.id, input);
  // A member tool published a new version: bump the collection revision so a
  // human's approval/binding pin (expected_revision) breaks.
  if (index.collection_id && collections) collections.bumpRevision(index.collection_id);
  const cachePath = stageForCaller(registry, toolCacheRoot, manifest, caller);
  return { manifest, cachePath };
}

function toolDisable(registry: ToolRegistry, args: Record<string, unknown>, caller: Caller): unknown {
  const index = ownedIndex(registry, args.id, caller, true);
  const manifest = registry.get(index.id);
  registry.setStatus(index.id, "disabled");
  return { id: index.id, name: index.name, kind: manifest?.kind ?? "command", status: "disabled" };
}

function toolRemove(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { registry, toolCacheRoot, credentials, collections } = opts;
  const index = ownedIndex(registry, args.id, caller, true);
  const manifest = registry.get(index.id);
  const kind = manifest?.kind ?? "command";
  const collectionId = index.collection_id;
  // Mirror tool_update: without a collection registry the membership can never
  // be dropped, so refuse before anything is mutated (no half-removed member).
  if (collectionId && !collections) {
    throw new Error(`tool ${index.id} belongs to collection ${collectionId} but no collection registry is available`);
  }
  registry.remove(index.id);
  // Dropping a member bumps the collection revision so an approval/binding
  // pin can no longer follow the changed membership.
  if (collectionId && collections) collections.removeMember(collectionId, index.id);
  // Garbage-collect an orphaned credential binding: the tool is gone, so the
  // human grant no longer refers to anything. Without this, the stale binding
  // keeps the credential pinned (blocking DELETE /api/credentials/:key without
  // ?force=1) for a tool that can never run again.
  const binding = credentials?.getBinding(index.id);
  if (binding && credentials) {
    credentials.deleteBinding(index.id);
    credentials.audit({
      kind: "binding_delete",
      actor: "system",
      tool_id: index.id,
      tool_version: binding.version,
      source_sha256: binding.source_sha256,
      credential_keys: Object.values(binding.env),
      note: "tool_remove garbage collection",
    });
  }
  // Sweep cache copies in EVERY conversation: a removed tool must not stay
  // executable anywhere (children may hold pinned copies).
  removeToolCacheCopies(toolCacheRoot, index.id);
  return { id: index.id, name: index.name, kind, removed: true };
}

function toolRequestPromotion(registry: ToolRegistry, args: Record<string, unknown>, caller: Caller): unknown {
  const index = ownedIndex(registry, args.id, caller, true);
  const manifest = registry.get(index.id);
  if (typeof args.reason !== "string" || args.reason.trim() === "") throw new Error("reason must be a non-empty string");
  registry.requestPromotion(index.id, args.reason);
  return { id: index.id, name: index.name, kind: manifest?.kind ?? "command", status: "pending_approval", reason: args.reason };
}

// --- collection operations ---------------------------------------------------

/**
 * Create a collection, optionally with its member tools in ONE shot. Members
 * are created FIRST and attached to the collection record LAST, so a failure
 * anywhere rolls every already-created tool back (registry + cache copies) AND
 * removes the collection record: there is no such thing as a half-authored
 * collection.
 */
function collectionCreate(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { registry, toolCacheRoot, collections } = opts;
  if (!collections) throw new Error("collections are not available");
  const scopeArg = (args.scope ?? (caller.kind === "admin" ? "global" : "conversation")) as string;
  if (!TOOL_SCOPES.has(scopeArg)) throw new Error("scope must be task, conversation or global");
  const scope = scopeArg as ToolScope;
  if (caller.kind === "admin" && scope !== "global") {
    throw new Error("conversation/task scope requires a task token (admin authors global tools)");
  }
  const forcePendingApproval = caller.kind === "task" && scope === "global";
  const owner: CollectionOwner =
    caller.kind === "task"
      ? { scope, rootId: caller.scope.rootId, taskId: caller.scope.taskId, origin: caller.scope.origin }
      : { scope: "global" as ToolScope, rootId: null, taskId: null, origin: "human" };
  const requiredCredentials = args.required_credentials;
  if (requiredCredentials !== undefined && !Array.isArray(requiredCredentials)) {
    throw new Error("required_credentials must be an array of env var names");
  }
  const inheritedCredentials = (requiredCredentials as string[] | undefined) ?? [];
  const rawTools = args.tools;
  if (rawTools !== undefined && !Array.isArray(rawTools)) throw new Error("tools must be an array of tool objects");
  const members = (rawTools ?? []) as unknown[];
  const created: ToolManifest[] = [];
  let collection!: ToolCollection;
  try {
    for (const raw of members) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("each collection tool must be an object");
      const tool = raw as ToolInput;
      // Extension tools are inert through this MCP (sources are human-managed).
      if (tool.kind === "extension") {
        throw new Error(
          "extension tools are human-authored via the admin API (POST /api/tools); the tools MCP only authors command and mcp tools",
        );
      }
      const input: ToolInput = { ...tool };
      // A member that omits its own credentials inherits the collection's
      // shared request (the eventual single binding covers every member).
      if (tool.required_credentials === undefined && inheritedCredentials.length > 0) {
        input.required_credentials = [...inheritedCredentials];
      }
      created.push(registry.create(input, owner, { forcePendingApproval }));
    }
    collection = collections.create(
      {
        name: args.name as string,
        description: args.description as string,
        required_credentials: requiredCredentials as string[] | undefined,
        ...(args.credential_defaults !== undefined
          ? { credential_defaults: args.credential_defaults as Record<string, string> }
          : {}),
      },
      owner,
      { toolIds: created.map((manifest) => manifest.id), forcePendingApproval },
    );
    // Index wiring + cache staging can fail (e.g. an fs error), so they run
    // INSIDE the try: the collection record must not survive a failed call.
    for (const manifest of created) registry.setCollection(manifest.id, collection.id);
    for (const manifest of created) stageForCaller(registry, toolCacheRoot, manifest, caller);
  } catch (error) {
    if (collection) collections.remove(collection.id);
    for (const manifest of created) {
      registry.remove(manifest.id);
      removeToolCacheCopies(toolCacheRoot, manifest.id);
    }
    throw error;
  }
  return { collection, tools: created };
}

function collectionList(collections: CollectionRegistry | undefined, caller: Caller): unknown {
  if (!collections) throw new Error("collections are not available");
  return { collections: collections.list().filter((collection) => canSeeCollection(collection, caller)) };
}

function collectionGet(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { collections, registry } = opts;
  if (!collections) throw new Error("collections are not available");
  const collection = ownedCollection(collections, args.id, caller, false);
  const tools: Array<{ index: ToolIndex; manifest: ToolManifest }> = [];
  for (const toolId of collection.tool_ids) {
    const index = registry.getIndex(toolId);
    if (!index) continue;
    const manifest = registry.get(toolId);
    if (!manifest) continue;
    tools.push({ index, manifest: withLiveStatus(manifest, index) });
  }
  return { collection, tools };
}

function collectionUpdate(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { collections } = opts;
  if (!collections) throw new Error("collections are not available");
  const collection = ownedCollection(collections, args.id, caller, true);
  if (args.expected_revision !== undefined) {
    if (typeof args.expected_revision !== "number" || !Number.isInteger(args.expected_revision) || args.expected_revision <= 0) {
      throw new Error("expected_revision must be a positive integer");
    }
    if (args.expected_revision !== collection.revision) {
      throw new Error(
        `collection ${collection.id} is now at revision ${collection.revision}, not the expected revision ${args.expected_revision}`,
      );
    }
  }
  if (args.required_credentials === undefined && args.credential_defaults === undefined && args.description === undefined) {
    throw new Error("nothing to update: pass required_credentials, credential_defaults and/or description");
  }
  const updated = collections.update(collection.id, {
    ...(args.required_credentials !== undefined ? { required_credentials: args.required_credentials as string[] } : {}),
    ...(args.credential_defaults !== undefined ? { credential_defaults: args.credential_defaults as Record<string, string> } : {}),
    ...(args.description !== undefined ? { description: args.description as string } : {}),
  });
  return { collection: updated };
}

function collectionRequestPromotion(opts: ToolsMcpOptions, args: Record<string, unknown>, caller: Caller): unknown {
  const { collections, registry } = opts;
  if (!collections) throw new Error("collections are not available");
  const collection = ownedCollection(collections, args.id, caller, true);
  if (typeof args.reason !== "string" || args.reason.trim() === "") throw new Error("reason must be a non-empty string");
  // Rollback-free pre-flight (mirrors approveCollectionPromotion in
  // tools-api.ts): a member may have been individually promoted since it was
  // added — an active global is unowned and a human-disabled global is not the
  // collection owner's to touch, yet its id still sits in tool_ids. Validate
  // EVERY member before mutating so the collection owner can never demote a
  // live global back to pending_approval or resurrect a disabled one. Skip
  // missing indexes exactly as the response loop does.
  const members: ToolIndex[] = [];
  for (const toolId of collection.tool_ids) {
    const index = registry.getIndex(toolId);
    if (!index) continue;
    if (!canMutate(index, caller)) {
      throw new Error(`collection member tool ${toolId} is global; only a human admin may modify it`);
    }
    members.push(index);
  }
  collections.requestPromotion(collection.id, args.reason);
  const tools: Array<{ id: string; name: string; status: "pending_approval" }> = [];
  for (const index of members) {
    registry.requestPromotion(index.id, args.reason);
    tools.push({ id: index.id, name: index.name, status: "pending_approval" });
  }
  return { collection, tools };
}

// --- tools/list definitions --------------------------------------------------

const STRING_MAP = { type: "object", additionalProperties: { type: "string" } } as const;

function authorProperties(withScope: boolean): Record<string, unknown> {
  return {
    name: { type: "string", description: "Tool name: ^[a-z][a-z0-9_-]{0,63}$, unique in your conversation; - and _ are equivalent (MCP namespace)" },
    kind: { type: "string", enum: ["mcp", "command"], description: "extension tools are human-authored via the admin API (POST /api/tools), not here" },
    description: { type: "string", description: "What the tool does (shown to the model)" },
    input_schema: { type: "object", description: 'command tools: JSON Schema with type:"object"; no $ref' },
    required_credentials: {
      type: "array",
      items: { type: "string" },
      description:
        "Env vars this tool expects the service to inject (a request, not a grant); a human binds them to stored credentials via the admin API",
    },
    requires_approval: {
      type: "boolean",
      description:
        "command tools: ask a human to approve EVERY execution before it runs (enforced in the worker, cannot be bypassed)",
    },
    approval_timeout_seconds: {
      type: "integer",
      description: "how long the approval gate waits for a human (default 120, max 600)",
    },
    files: { ...STRING_MAP, description: "command sources: relative path -> text (copied to the read-only tool cache)" },
    argv: { type: "array", items: { type: "string" }, description: 'command argv; "{{param}}" whole-token templates; argv[0] a bare program or cached file' },
    url: { type: "string", description: "mcp tools: http(s) endpoint URL" },
    headers: { ...STRING_MAP, description: "mcp headers; ${VAR} templates expand from the worker env" },
    exposure: { type: "string", enum: ["direct", "codemode", "deferred"], description: "mcp exposure (default direct)" },
    timeout_seconds: { type: "integer", description: `command/mcp timeout in seconds (max 120)` },
    ...(withScope
      ? {
          scope: { type: "string", enum: ["task", "conversation", "global"], description: "default conversation; global from an agent awaits human approval" },
          collection_id: {
            type: "string",
            description: "optional parent collection; the tool inherits its scope and required_credentials",
          },
        }
      : {}),
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "tool_create",
    description:
      "Create a command or mcp tool owned by your conversation. It is live in the SAME turn. Global scope awaits human approval.",
    inputSchema: { type: "object", properties: authorProperties(true), required: ["name", "kind", "description"] },
  },
  {
    name: "tool_list",
    description: "List your conversation's tools (all statuses) plus ACTIVE global tools.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tool_get",
    description: "Read one of your conversation's tools (or an active global tool), optionally at a specific immutable version.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, version: { type: "integer" } },
      required: ["id"],
    },
  },
  {
    name: "tool_update",
    description: "Update one of your conversation's tools: writes a NEW immutable version and re-copies the cache. Live in the same turn.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, ...authorProperties(false) },
      required: ["id"],
    },
  },
  {
    name: "tool_disable",
    description:
      "Disable one of your tools: the calling session gets an error stub and new spawns no longer include it. Other live sessions keep the tool until their next spawn.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "tool_remove",
    description: "Remove one of your conversation's tools: registry records and every cache copy.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "tool_request_promotion",
    description: "Ask a human to promote one of your tools to global scope: sets pending_approval and records your reason.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, reason: { type: "string" } },
      required: ["id", "reason"],
    },
  },
  {
    name: "collection_create",
    description:
      "Create a tool collection owned by your conversation, optionally with its member tools in one shot. Global scope awaits human approval.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Collection name: ^[a-z][a-z0-9_-]{0,63}$" },
        description: { type: "string", description: "What the collection does (shown to the human reviewer)" },
        required_credentials: {
          type: "array",
          items: { type: "string" },
          description: "shared env vars every member expects; a member that omits its own inherits these",
        },
        credential_defaults: {
          ...STRING_MAP,
          description: "optional default values for credential env vars (env var name -> default string); vars with defaults are optional to bind",
        },
        scope: {
          type: "string",
          enum: ["task", "conversation", "global"],
          description: "default conversation; global from an agent awaits human approval",
        },
        tools: {
          type: "array",
          description: "optional member tools created with the collection; one failure rolls back the whole batch",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              kind: { type: "string", enum: ["mcp", "command"] },
              description: { type: "string" },
              input_schema: { type: "object" },
              command: { type: "object" },
              mcp: { type: "object" },
              required_credentials: { type: "array", items: { type: "string" } },
              requires_approval: { type: "boolean" },
              approval_timeout_seconds: { type: "integer" },
            },
            required: ["name", "kind", "description"],
          },
        },
      },
      required: ["name", "description"],
    },
  },
  {
    name: "collection_list",
    description: "List your conversation's collections (all statuses) plus ACTIVE global collections.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "collection_get",
    description: "Read one of your conversation's collections (or an active global collection) with its member tools.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "collection_update",
    description:
      "Update a collection's description, required_credentials, and/or credential_defaults. Bumps the collection revision (marks any existing credential binding stale).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        description: { type: "string", description: "Updated collection description" },
        required_credentials: {
          type: "array",
          items: { type: "string" },
          description: "Updated shared env vars every member expects",
        },
        credential_defaults: {
          ...STRING_MAP,
          description: "Optional default values for credential env vars (env var name -> default string); vars with defaults are optional to bind",
        },
        expected_revision: {
          type: "integer",
          description: "Optional optimistic concurrency guard: fail if the collection's current revision differs",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "collection_request_promotion",
    description:
      "Ask a human to promote a collection and all its member tools to global scope: sets pending_approval and records your reason.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, reason: { type: "string" } },
      required: ["id", "reason"],
    },
  },
];

// --- JSON-RPC dispatch -------------------------------------------------------

function callTool(
  opts: ToolsMcpOptions,
  name: unknown,
  rawArgs: unknown,
  caller: Caller,
): Record<string, unknown> {
  const { registry, toolCacheRoot } = opts;
  let payload: unknown;
  switch (name) {
    case "tool_create":
      payload = toolCreate(opts, assertArgs(rawArgs, AUTHOR_ARGS, ["name", "kind", "description"]), caller);
      break;
    case "tool_list":
      payload = toolList(registry, caller);
      break;
    case "tool_get":
      payload = toolGet(registry, assertArgs(rawArgs, new Set(["id", "version"]), ["id"]), caller);
      break;
    case "tool_update":
      payload = toolUpdate(opts, assertArgs(rawArgs, new Set(["id", ...AUTHOR_ARGS]), ["id"]), caller);
      break;
    case "tool_disable":
      payload = toolDisable(registry, assertArgs(rawArgs, new Set(["id"]), ["id"]), caller);
      break;
    case "tool_remove":
      payload = toolRemove(opts, assertArgs(rawArgs, new Set(["id"]), ["id"]), caller);
      break;
    case "tool_request_promotion":
      payload = toolRequestPromotion(registry, assertArgs(rawArgs, new Set(["id", "reason"]), ["id", "reason"]), caller);
      break;
    case "collection_create":
      payload = collectionCreate(
        opts,
        assertArgs(rawArgs, new Set(["name", "description", "required_credentials", "credential_defaults", "scope", "tools"]), ["name", "description"]),
        caller,
      );
      break;
    case "collection_list":
      payload = collectionList(opts.collections, caller);
      break;
    case "collection_get":
      payload = collectionGet(opts, assertArgs(rawArgs, new Set(["id"]), ["id"]), caller);
      break;
    case "collection_update":
      payload = collectionUpdate(
        opts,
        assertArgs(rawArgs, new Set(["id", "description", "required_credentials", "credential_defaults", "expected_revision"]), ["id"]),
        caller,
      );
      break;
    case "collection_request_promotion":
      payload = collectionRequestPromotion(opts, assertArgs(rawArgs, new Set(["id", "reason"]), ["id", "reason"]), caller);
      break;
    default:
      // Unknown tool name is a protocol error per the MCP spec.
      return rpcError(null, -32602, `unknown tool: ${String(name)}`);
  }
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/** Handle one JSON-RPC message; null means "notification, acknowledge with 202". */
function handleMessage(opts: ToolsMcpOptions, message: unknown, caller: Caller): Record<string, unknown> | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "invalid request");
  }
  const msg = message as JsonRpcMessage;
  const isRequest = "id" in msg;
  const id = (msg.id ?? null) as string | number | null;
  if (typeof msg.method !== "string") {
    return isRequest ? rpcError(id, -32600, "invalid request") : null;
  }
  if (!isRequest) return null; // notifications/initialized, notifications/cancelled, ...
  switch (msg.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOL_DEFINITIONS });
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params !== "object" || params === null) return rpcError(id, -32602, "invalid params");
      try {
        const result = callTool(opts, params.name, params.arguments, caller);
        // callTool returns a JSON-RPC error object for unknown names.
        if ("error" in result) return { ...result, id };
        return rpcResult(id, result);
      } catch (error) {
        // Execution errors are MCP results with isError, not protocol errors.
        return rpcResult(id, {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${msg.method}`);
  }
}

/**
 * Register the stateless tools MCP on the isidore app. Called by createApp
 * after the registry/token plumbing exists; workers reach it through the
 * builtin:tools manifest with their ISIDORE_TASK_TOKEN as the Bearer.
 */
export function registerToolsMcp(app: FastifyInstance, opts: ToolsMcpOptions): void {
  const methodNotAllowed = (_request: unknown, reply: FastifyReply): void => {
    reply.code(405).header("Allow", "POST").send({ error: "method not allowed; use POST (stateless streamable HTTP)" });
  };
  app.get("/mcp/tools", methodNotAllowed);
  app.delete("/mcp/tools", methodNotAllowed);

  app.post("/mcp/tools", async (request, reply) => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);
    // Mcp-Session-Id (if any) is deliberately ignored: the endpoint is stateless.
    const body = request.body;
    reply.type("application/json");
    if (Array.isArray(body)) {
      if (body.length === 0) return rpcError(null, -32600, "invalid request: empty batch");
      const responses: Record<string, unknown>[] = [];
      for (const message of body) {
        const response = handleMessage(opts, message, auth);
        if (response) responses.push(response);
      }
      if (responses.length === 0) return reply.code(202).send();
      return responses;
    }
    const response = handleMessage(opts, body, auth);
    if (!response) return reply.code(202).send();
    return response;
  });
}
