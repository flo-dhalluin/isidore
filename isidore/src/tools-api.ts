/**
 * Human admin surface for the tool registry (Phase 4): /api/tools REST routes
 * plus the shared approvePromotion() used by both the API and Telegram.
 *
 * EVERY route is ADMIN-ONLY: a task token (even the creator's own) gets 401,
 * never 404 — this surface is not part of the conversation-scoped API. Human
 * approval is the ONLY path that makes an agent-authored tool active+global:
 *
 *  - create:   ADMIN-ONLY human authoring (POST /api/tools). Accepts command,
 *    mcp AND extension tools (extension is human-only). Origin "human",
 *    scope global, status active immediately — no approval needed because a
 *    human is the author. Command/extension sources are staged into the
 *    tool-cache; per-conversation copies are staged at spawn.
 *  - approve:  pending_approval -> active AND scope global. Re-checks name
 *    collisions (incl. mcpNamespaceKey -/_ normalization) against ACTIVE
 *    globals + builtins (409 on collision), then activates + globalizes +
 *    clears creator ownership in ONE atomic index write (registry.approve).
 *    An optional expected_version guards review-time TOCTOU: if the creator
 *    updated the tool since the human reviewed it, approve returns 409.
 *  - reject:   pending_approval -> disabled. Scope and creator ownership are
 *    KEPT: the creator still sees/manages the tool and can update it and
 *    request promotion again; nothing becomes global without approval.
 *  - disable:  any status -> disabled (new spawns no longer resolve it).
 *  - enable:   disabled -> active, but a GLOBAL tool that still has creator
 *    ownership was never human-approved (approval clears ownership), so it
 *    cannot be enabled around the approval gate — it must be re-promoted
 *    (tool_request_promotion) and approved. Conversation/task-scoped tools
 *    enable normally.
 *  - rollback: current_version -> any recorded immutable version.
 *  - delete:   registry records + every tool-cache copy across ALL roots.
 *
 * Live state (scope/status/ownership) lives on the index; version manifests
 * are immutable. Responses overlay the live index state onto the CURRENT
 * manifest so clients see the effective scope/status; an explicit ?version=N
 * returns the immutable record verbatim (the index alongside carries live
 * state). Composition (registry.resolveFor) applies the same overlay, so the
 * worker registers approved tools whose manifests were born pending.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deny, resolveAuth } from "./auth.ts";
import type { CollectionRegistry, ToolCollection } from "./collections.ts";
import { collectionBindingStatus } from "./credentials-api.ts";
import type { CredentialStore } from "./credentials.ts";
import { removeToolCacheCopies, stageToolCache } from "./tool-cache.ts";
import type { TokenRegistry } from "./tokens.ts";
import { mcpNamespaceKey, withLiveState, type ResolvedTool, type ToolIndex, type ToolInput, type ToolKind, type ToolManifest, type ToolRegistry, type ToolScope, type ToolStatus } from "./tools.ts";

export interface ToolsApiOptions {
  registry: ToolRegistry;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  toolCacheRoot: string;
  /**
   * Optional credential store: when present, DELETE /api/tools/:id
   * garbage-collects the removed tool's orphaned binding (tool-plan §1.2.2).
   */
  credentials?: CredentialStore;
  /**
   * Optional collection registry: when present, the /api/collections routes
   * (single approval / bulk lifecycle) are registered.
   */
  collections?: CollectionRegistry;
}

const SCOPES: ReadonlySet<string> = new Set(["task", "conversation", "global"]);
const STATUSES: ReadonlySet<string> = new Set(["active", "disabled", "pending_approval"]);

export type ApproveOutcome =
  | { ok: true; index: ToolIndex; manifest: ToolManifest | null }
  | { ok: false; status: number; error: string };

export type ApproveCollectionOutcome =
  | { ok: true; collection: ToolCollection; members: ToolIndex[] }
  | { ok: false; status: number; error: string };

/**
 * The single human-gated promotion path, shared by POST /api/tools/:id/approve
 * and Telegram /approve. pending_approval -> active + global, ownership
 * cleared, name collisions re-checked against active globals + builtins.
 * expectedVersion (optional) pins the review: if the creator tool_update'd
 * the tool between human review and approval, current_version moved and the
 * approval is refused with 409 instead of activating unreviewed sources.
 */
export function approvePromotion(registry: ToolRegistry, id: string, expectedVersion?: number): ApproveOutcome {
  const index = registry.getIndex(id);
  if (!index) return { ok: false, status: 404, error: `unknown tool: ${id}` };
  if (index.status !== "pending_approval") {
    return { ok: false, status: 409, error: `tool ${id} is ${index.status}, not pending_approval` };
  }
  if (expectedVersion !== undefined && expectedVersion !== index.current_version) {
    return {
      ok: false,
      status: 409,
      error: `tool ${id} is now at version ${index.current_version}, not the reviewed version ${expectedVersion}; re-review before approving`,
    };
  }
  try {
    // Authoring allowed same-name pending globals in different conversations;
    // activation must not introduce a clash (exact or MCP-namespace -/_).
    registry.assertGlobalNameAvailable(index.name, id);
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
  }
  // ONE atomic index write: active + global + unowned + reason cleared. A
  // crash can never leave an active global still owned by its creator.
  registry.approve(id);
  const updated = registry.getIndex(id)!;
  const manifest = registry.get(id);
  return { ok: true, index: updated, manifest: manifest ? withLiveState(manifest, updated) : null };
}

/**
 * The single human-gated promotion path for a WHOLE collection, shared by the
 * admin API and Telegram. Every member and the collection itself must be
 * pending_approval and pass the same collision checks a single tool would; all
 * checks run BEFORE any record is mutated, so a failure leaves every member
 * and the collection exactly as they were (rollback-free pre-flight).
 *
 * expectedRevision pins human review: if a member was added/removed/updated
 * since the review (collection.revision moved), approval is refused with 409.
 */
export function approveCollectionPromotion(
  registry: ToolRegistry,
  collections: CollectionRegistry,
  id: string,
  expectedRevision?: number,
): ApproveCollectionOutcome {
  const collection = collections.get(id);
  if (!collection) return { ok: false, status: 404, error: `unknown collection: ${id}` };
  if (collection.status !== "pending_approval") {
    return { ok: false, status: 409, error: `collection ${id} is ${collection.status}, not pending_approval` };
  }
  if (expectedRevision !== undefined && expectedRevision !== collection.revision) {
    return {
      ok: false,
      status: 409,
      error: `collection ${id} is now at revision ${collection.revision}, not the reviewed revision ${expectedRevision}; re-review before approving`,
    };
  }
  // PRE-FLIGHT every member before mutating ANY record: a failure below must
  // leave the whole collection pending (rollback-free rejection).
  const members: ToolIndex[] = [];
  const normalizedNames = new Map<string, string>();
  for (const toolId of collection.tool_ids) {
    const index = registry.getIndex(toolId);
    if (!index) return { ok: false, status: 409, error: `collection member tool ${toolId} no longer exists` };
    if (index.collection_id !== id) {
      return { ok: false, status: 409, error: `tool ${toolId} is not a member of collection ${id}` };
    }
    if (index.status !== "pending_approval") {
      return { ok: false, status: 409, error: `member tool ${toolId} is ${index.status}, not pending_approval` };
    }
    try {
      // Assert against ACTIVE globals + builtins (exact and MCP-namespace).
      registry.assertGlobalNameAvailable(index.name, toolId);
    } catch (error) {
      return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
    }
    // assertGlobalNameAvailable skips pending members, so intra-collection
    // `-`/`_` collisions must be checked here or activation would introduce a
    // namespace clash that only surfaces at spawn time.
    const normalized = mcpNamespaceKey(index.name);
    const clash = normalizedNames.get(normalized);
    if (clash !== undefined) {
      return {
        ok: false,
        status: 409,
        error: `tool name "${index.name}" collides with collection member "${clash}" after MCP namespace normalization (- and _ are equivalent)`,
      };
    }
    normalizedNames.set(normalized, index.name);
    members.push(index);
  }
  // All checks passed: promote every member then the collection.
  for (const index of members) registry.approve(index.id);
  collections.approve(id);
  return {
    ok: true,
    collection: collections.get(id)!,
    members: collection.tool_ids.map((toolId) => registry.getIndex(toolId)!),
  };
}

/** Admin gate: task tokens and missing/invalid tokens alike get 401. */
function adminOnly(request: FastifyRequest, reply: FastifyReply, opts: ToolsApiOptions): boolean {
  const auth = resolveAuth(request, opts.adminToken, opts.tokens);
  if (auth?.kind !== "admin") {
    deny(reply);
    return false;
  }
  return true;
}

function parseVersion(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const version = Number.parseInt(raw, 10);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

/** Flat authoring fields accepted by POST /api/tools (whitelist). */
const CREATE_ARGS: ReadonlySet<string> = new Set([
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
  "entry",
  "required_credentials",
  "requires_approval",
  "approval_timeout_seconds",
]);

export function registerToolsApi(app: FastifyInstance, opts: ToolsApiOptions): void {
  const { registry, toolCacheRoot } = opts;

  // Admin-only human authoring. This is the ONLY place extension tools can
  // be created (the agent MCP rejects them for every caller); humans also
  // author command/mcp globals here, active immediately (origin "human").
  app.post("/api/tools", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const args = body as Record<string, unknown>;
    for (const key of Object.keys(args)) {
      if (!CREATE_ARGS.has(key)) return reply.code(400).send({ error: `unknown field: ${key}` });
    }
    const scope = args.scope ?? "global";
    if (scope !== "global") {
      return reply.code(400).send({ error: "admin creates global tools; conversation/task scope requires a task token" });
    }
    const kind = args.kind;
    if (kind !== "mcp" && kind !== "command" && kind !== "extension") {
      return reply.code(400).send({ error: "kind must be mcp, command or extension" });
    }
    const input: ToolInput = { name: args.name as string, kind: kind as ToolKind, description: args.description as string };
    if (args.input_schema !== undefined) input.input_schema = args.input_schema as object;
    if (args.required_credentials !== undefined) input.required_credentials = args.required_credentials as string[];
    if (args.requires_approval !== undefined) input.requires_approval = args.requires_approval as boolean;
    if (args.approval_timeout_seconds !== undefined) {
      input.approval_timeout_seconds = args.approval_timeout_seconds as number;
    }
    if (kind === "command") {
      input.command = {
        argv: args.argv as string[],
        files: (args.files ?? {}) as Record<string, string>,
        ...(args.timeout_seconds !== undefined ? { timeout_seconds: args.timeout_seconds as number } : {}),
      };
    } else if (kind === "mcp") {
      input.mcp = {
        url: args.url as string,
        ...(args.headers !== undefined ? { headers: args.headers as Record<string, string> } : {}),
        ...(args.exposure !== undefined ? { exposure: args.exposure as "direct" | "codemode" | "deferred" } : {}),
        ...(args.timeout_seconds !== undefined ? { timeout: args.timeout_seconds as number } : {}),
      };
    } else {
      if (args.files === undefined) {
        return reply.code(400).send({ error: "extension tools require files (source modules) and entry" });
      }
      input.extension = { entry: args.entry as string };
      input.files = args.files as Record<string, string>;
    }
    let manifest: ToolManifest;
    try {
      // validateToolInput(allowExtension:true) runs inside create; provenance
      // and ownership come from the authenticated admin, never the body.
      manifest = registry.create(input, { scope: "global", rootId: null, taskId: null, origin: "human" }, { allowExtension: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /already exists|reserved|collides/.test(message) ? 409 : 400;
      return reply.code(status).send({ error: message });
    }
    // Stage a service-side cache copy for command/extension sources (under a
    // pseudo "admin" root); every conversation gets its own read-only copy at
    // spawn via the runner. Workers never read the admin copy.
    let cachePath: string | null = null;
    if (manifest.kind === "command" || manifest.kind === "extension") {
      const resolved: ResolvedTool[] = [{ manifest, cachePath: null }];
      stageToolCache(registry, toolCacheRoot, "admin", resolved);
      cachePath = resolved[0].cachePath;
    }
    const index = registry.getIndex(manifest.id)!;
    return reply.code(201).send({ index, manifest: withLiveState(manifest, index), cachePath });
  });

  app.get("/api/tools", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const query = request.query as { scope?: string; status?: string };
    if (query.scope !== undefined && !SCOPES.has(query.scope)) {
      return reply.code(400).send({ error: "scope must be task, conversation or global" });
    }
    if (query.status !== undefined && !STATUSES.has(query.status)) {
      return reply.code(400).send({ error: "status must be active, disabled or pending_approval" });
    }
    const filter: { scope?: ToolScope; status?: ToolStatus } = {};
    if (query.scope !== undefined) filter.scope = query.scope as ToolScope;
    if (query.status !== undefined) filter.status = query.status as ToolStatus;
    const tools = registry.list(filter).map((index) => {
      const manifest = registry.get(index.id);
      return { index, manifest: manifest ? withLiveState(manifest, index) : null };
    });
    return { tools };
  });

  app.get("/api/tools/:id", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    const rawVersion = (request.query as { version?: string }).version;
    let version: number | undefined;
    if (rawVersion !== undefined) {
      const parsed = parseVersion(rawVersion);
      if (parsed === null) return reply.code(400).send({ error: "version must be a positive integer" });
      version = parsed;
    }
    const manifest = registry.get(id, version);
    if (!manifest) return reply.code(404).send({ error: `unknown tool version: ${id}@${version}` });
    // An explicit ?version=N is returned verbatim (the immutable record, even
    // when N is the current version); the response's index carries the live
    // state. Without the parameter the current manifest overlays live state.
    const historical = version !== undefined;
    return { index, manifest: historical ? manifest : withLiveState(manifest, index) };
  });

  app.post("/api/tools/:id/approve", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const body = (request.body ?? {}) as { expected_version?: unknown };
    let expectedVersion: number | undefined;
    if (body.expected_version !== undefined) {
      const raw = body.expected_version;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
        return reply.code(400).send({ error: "expected_version must be a positive integer" });
      }
      expectedVersion = raw;
    }
    const outcome = approvePromotion(registry, (request.params as { id: string }).id, expectedVersion);
    if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error });
    return { index: outcome.index, manifest: outcome.manifest };
  });

  app.post("/api/tools/:id/reject", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    if (index.status !== "pending_approval") {
      return reply.code(409).send({ error: `tool ${id} is ${index.status}, not pending_approval` });
    }
    // Keep scope + creator ownership: the creator can revise and re-request
    // promotion; a rejected tool never becomes global on its own.
    registry.setStatus(id, "disabled");
    return { index: registry.getIndex(id) };
  });

  app.post("/api/tools/:id/disable", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    if (index.status === "disabled") return reply.code(409).send({ error: `tool ${id} is already disabled` });
    registry.setStatus(id, "disabled");
    return { index: registry.getIndex(id) };
  });

  app.post("/api/tools/:id/enable", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    if (index.status !== "disabled") {
      return reply.code(409).send({ error: `tool ${id} is ${index.status}, not disabled` });
    }
    // Approval gate: an active global is ALWAYS unowned (create/approve clear
    // ownership). A disabled global that still has an owner was never
    // human-approved (e.g. a rejected promotion) — enabling it would bypass
    // approval, so it must go through tool_request_promotion + approve.
    if (index.scope === "global" && (index.owner_root_id !== null || index.owner_task_id !== null)) {
      return reply.code(409).send({
        error: `tool ${id} is a global tool that was never approved; request promotion again and use approve`,
      });
    }
    registry.setStatus(id, "active");
    return { index: registry.getIndex(id) };
  });

  app.post("/api/tools/:id/rollback", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    const body = request.body as { version?: unknown } | undefined;
    const version = body?.version;
    if (typeof version !== "number" || !Number.isInteger(version) || version <= 0) {
      return reply.code(400).send({ error: "version must be a positive integer" });
    }
    if (!index.versions.includes(version)) {
      return reply.code(400).send({ error: `version ${version} not recorded for ${id}` });
    }
    registry.setCurrentVersion(id, version);
    const updated = registry.getIndex(id)!;
    const manifest = registry.get(id);
    return { index: updated, manifest: manifest ? withLiveState(manifest, updated) : null };
  });

  app.delete("/api/tools/:id", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    if (!registry.getIndex(id)) return reply.code(404).send({ error: `unknown tool: ${id}` });
    registry.remove(id);
    // Garbage-collect an orphaned credential binding: the tool is gone, so the
    // human grant no longer refers to anything and must not keep the
    // credential pinned (tool-plan §1.2.2).
    const binding = opts.credentials?.getBinding(id);
    if (binding && opts.credentials) {
      opts.credentials.deleteBinding(id);
      opts.credentials.audit({
        kind: "binding_delete",
        actor: "admin",
        tool_id: id,
        tool_version: binding.version,
        source_sha256: binding.source_sha256,
        credential_keys: Object.values(binding.env),
        note: "tool delete garbage collection",
      });
    }
    // Sweep EVERY conversation's cache copies (children may hold pinned ones).
    removeToolCacheCopies(toolCacheRoot, id);
    return reply.code(204).send();
  });

  // Collection lifecycle + single approval / bulk operations. Registered only
  // when the app wired a CollectionRegistry; every route stays admin-only.
  if (opts.collections) {
    const collections = opts.collections;
    const memberIndexes = (toolIds: string[]): ToolIndex[] =>
      toolIds.map((toolId) => registry.getIndex(toolId)).filter((index): index is ToolIndex => index !== undefined);

    app.get("/api/collections", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const query = request.query as { scope?: string; status?: string };
      if (query.scope !== undefined && !SCOPES.has(query.scope)) {
        return reply.code(400).send({ error: "scope must be task, conversation or global" });
      }
      if (query.status !== undefined && !STATUSES.has(query.status)) {
        return reply.code(400).send({ error: "status must be active, disabled or pending_approval" });
      }
      const filter: { scope?: ToolScope; status?: ToolStatus } = {};
      if (query.scope !== undefined) filter.scope = query.scope as ToolScope;
      if (query.status !== undefined) filter.status = query.status as ToolStatus;
      return { collections: collections.list(filter) };
    });

    app.get("/api/collections/:id", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      const tools = collection.tool_ids.flatMap((toolId) => {
        const index = registry.getIndex(toolId);
        if (!index) return [];
        const manifest = registry.get(toolId);
        return [{ index, manifest: manifest ? withLiveState(manifest, index) : null }];
      });
      const credentials = opts.credentials;
      const binding = credentials?.getCollectionBinding(id) ?? null;
      const status = credentials
        ? collectionBindingStatus(credentials, registry, collection, binding)
        : { binding: null, stale: false, stale_members: [], current_revision: collection.revision };
      return { collection, tools, ...status };
    });

    // Human self-service repair (issue #42): correct an under-declared
    // required_credentials list (and/or description). Pinned to
    // expected_revision (TOCTOU guard, mirrors approve); the revision bump
    // marks any existing binding STALE — its env is never rewritten, a human
    // must re-review and re-bind. scope/status/membership stay untouched.
    app.put("/api/collections/:id", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply.code(400).send({ error: "body must be a JSON object" });
      }
      const { expected_revision, required_credentials, credential_defaults, description } = body as {
        expected_revision?: unknown;
        required_credentials?: unknown;
        credential_defaults?: unknown;
        description?: unknown;
      };
      if (typeof expected_revision !== "number" || !Number.isInteger(expected_revision) || expected_revision <= 0) {
        return reply.code(400).send({ error: "expected_revision must be present and a positive integer" });
      }
      if (expected_revision !== collection.revision) {
        return reply.code(409).send({
          error: `collection ${id} is now at revision ${collection.revision}, not the reviewed revision ${expected_revision}; re-review before editing`,
        });
      }
      if (required_credentials === undefined && credential_defaults === undefined && description === undefined) {
        return reply.code(400).send({ error: "nothing to update: pass required_credentials, credential_defaults and/or description" });
      }
      let updated: ToolCollection;
      try {
        updated = collections.update(id, {
          ...(required_credentials !== undefined ? { required_credentials: required_credentials as string[] } : {}),
          ...(credential_defaults !== undefined ? { credential_defaults: credential_defaults as Record<string, string> } : {}),
          ...(description !== undefined ? { description: description as string } : {}),
        });
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
      const tools = updated.tool_ids.flatMap((toolId) => {
        const index = registry.getIndex(toolId);
        if (!index) return [];
        const manifest = registry.get(toolId);
        return [{ index, manifest: manifest ? withLiveState(manifest, index) : null }];
      });
      const credentials = opts.credentials;
      const binding = credentials?.getCollectionBinding(id) ?? null;
      const status = credentials
        ? collectionBindingStatus(credentials, registry, updated, binding)
        : { binding: null, stale: false, stale_members: [], current_revision: updated.revision };
      return { collection: updated, tools, ...status };
    });

    app.post("/api/collections/:id/approve", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      // REST callers MUST pin the reviewed revision, unlike the per-tool
      // expected_version: an omitted expected_revision is refused so a
      // scripted approval cannot opt out of the review-time TOCTOU guard.
      // (Telegram calls approveCollectionPromotion directly and always pins.)
      const body = (request.body ?? {}) as { expected_revision?: unknown };
      const raw = body.expected_revision;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
        return reply.code(400).send({ error: "expected_revision must be present and a positive integer" });
      }
      const outcome = approveCollectionPromotion(registry, collections, (request.params as { id: string }).id, raw);
      if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error });
      return { collection: outcome.collection, members: outcome.members };
    });

    app.post("/api/collections/:id/reject", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      if (collection.status !== "pending_approval") {
        return reply.code(409).send({ error: `collection ${id} is ${collection.status}, not pending_approval` });
      }
      // Keep scope + creator ownership: the creator can revise and re-submit;
      // a rejected collection never becomes global on its own.
      collections.setStatus(id, "disabled");
      for (const toolId of collection.tool_ids) {
        if (registry.getIndex(toolId)?.status === "pending_approval") registry.setStatus(toolId, "disabled");
      }
      return { collection: collections.get(id), tools: memberIndexes(collection.tool_ids) };
    });

    app.post("/api/collections/:id/disable", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      if (collection.status === "disabled") return reply.code(409).send({ error: `collection ${id} is already disabled` });
      collections.setStatus(id, "disabled");
      for (const toolId of collection.tool_ids) registry.setStatus(toolId, "disabled");
      return { collection: collections.get(id), tools: memberIndexes(collection.tool_ids) };
    });

    app.post("/api/collections/:id/enable", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      if (collection.status !== "disabled") {
        return reply.code(409).send({ error: `collection ${id} is ${collection.status}, not disabled` });
      }
      // Approval gate (mirrors the per-tool enable route): an approved global
      // is unowned, so a global collection/member that still has an owner was
      // never human-approved — enabling it would bypass approval.
      if (collection.scope === "global" && (collection.owner_root_id !== null || collection.owner_task_id !== null)) {
        return reply.code(409).send({
          error: `collection ${id} is a global collection that was never approved; request promotion again and use approve`,
        });
      }
      for (const toolId of collection.tool_ids) {
        const index = registry.getIndex(toolId);
        if (index && index.scope === "global" && (index.owner_root_id !== null || index.owner_task_id !== null)) {
          return reply.code(409).send({
            error: `tool ${toolId} is a global tool that was never approved; request promotion again and use approve`,
          });
        }
      }
      collections.setStatus(id, "active");
      for (const toolId of collection.tool_ids) registry.setStatus(toolId, "active");
      return { collection: collections.get(id), tools: memberIndexes(collection.tool_ids) };
    });

    app.delete("/api/collections/:id", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      // Remove every member tool, sweep its cache copies and garbage-collect
      // its per-tool binding exactly like DELETE /api/tools/:id.
      for (const toolId of collection.tool_ids) {
        registry.remove(toolId);
        const binding = opts.credentials?.getBinding(toolId);
        if (binding && opts.credentials) {
          opts.credentials.deleteBinding(toolId);
          opts.credentials.audit({
            kind: "binding_delete",
            actor: "admin",
            tool_id: toolId,
            tool_version: binding.version,
            source_sha256: binding.source_sha256,
            credential_keys: Object.values(binding.env),
            note: "collection delete garbage collection",
          });
        }
        removeToolCacheCopies(toolCacheRoot, toolId);
      }
      // Then the collection's own binding (the grant refers to nothing now).
      const binding = opts.credentials?.getCollectionBinding(id);
      if (binding && opts.credentials) {
        opts.credentials.deleteCollectionBinding(id);
        opts.credentials.audit({
          kind: "binding_delete",
          actor: "admin",
          collection_id: id,
          collection_revision: binding.revision,
          credential_keys: Object.values(binding.env),
          note: "collection delete garbage collection",
        });
      }
      collections.remove(id);
      return reply.code(204).send();
    });
  }
}
