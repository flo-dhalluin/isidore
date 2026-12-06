/**
 * Human admin surface for the credential store (Phase 1): /api/credentials,
 * the per-tool binding routes and the audit log reader.
 *
 * EVERY route is ADMIN-ONLY: a task token (even the tool creator's own) gets
 * 401, never 404 — binding is a human action and the agent must not be able to
 * grant itself (or enumerate) secrets. The tools MCP deliberately exposes no
 * binding operation at any scope; `required_credentials` in an authoring
 * payload is a request, not a grant.
 *
 * Binding is pinned to the exact reviewed version: `PUT
 * /api/tools/:id/credentials` always takes an explicit `expected_version` and
 * returns 409 when the tool has moved on, mirroring `POST /api/tools/:id/approve`.
 * A re-bind is therefore a fresh review, never a carried-forward grant.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deny, resolveAuth } from "./auth.ts";
import type { CollectionRegistry, ToolCollection } from "./collections.ts";
import { CredentialStore, validateCredentialEnvName, type CollectionCredentialBinding, type CredentialBinding, type CredentialKind } from "./credentials.ts";
import { utcnow } from "./store.ts";
import type { TokenRegistry } from "./tokens.ts";
import type { ToolIndex, ToolManifest, ToolRegistry } from "./tools.ts";

export interface CredentialsApiOptions {
  credentials: CredentialStore;
  registry: ToolRegistry;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  /**
   * Optional collection registry: when present, the single collection
   * binding routes (/api/collections/:id/credentials) are registered and
   * DELETE /api/credentials/:key also guards collection bindings.
   */
  collections?: CollectionRegistry;
}

/** Admin gate: task tokens and missing/invalid tokens alike get 401. */
function adminOnly(request: FastifyRequest, reply: FastifyReply, opts: CredentialsApiOptions): boolean {
  const auth = resolveAuth(request, opts.adminToken, opts.tokens);
  if (auth?.kind !== "admin") {
    deny(reply);
    return false;
  }
  return true;
}

function positiveInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) return null;
  return raw;
}

/**
 * Coverage gaps (issue #42): env names a manifest/collection declares in
 * required_credentials but the submitted grant omits. Non-blocking — partial
 * grants are legitimate (e.g. read-only members) — but the omission must be
 * visible at bind time, not only as a runtime failure.
 */
function coverageGaps(
  required: string[] | undefined,
  env: Record<string, unknown>,
  defaults?: Record<string, string>,
): string[] {
  return (required ?? []).filter((name) => !(name in env) && !(defaults && name in defaults));
}

/** A binding is stale when the tool moved past the reviewed version, was removed, or its source changed. */
function bindingStale(binding: CredentialBinding, index: ToolIndex | undefined, registry: ToolRegistry): boolean {
  if (!index || index.current_version !== binding.version) return true;
  const manifest: ToolManifest | undefined = registry.get(binding.tool_id, binding.version);
  return !manifest || manifest.provenance.sha256 !== binding.source_sha256;
}

/** Computed staleness for a collection binding (shared with the tools API). */
export interface CollectionBindingStatus {
  binding: CollectionCredentialBinding | null;
  stale: boolean;
  stale_members: Array<{ tool_id: string; reason: string }>;
  current_revision: number;
}

/**
 * Compare a collection's LIVE membership/versions against the human's pinned
 * snapshot. Untouched member tools stay bound; a tool that moved, a tool added
 * after the review, a tool whose reviewed source changed, or a reviewed tool
 * later removed all surface as per-member reasons (fail-closed at resolve
 * time). With no binding there is nothing pinned: not stale, no members.
 */
export function collectionBindingStatus(
  credentials: CredentialStore,
  registry: ToolRegistry,
  collection: ToolCollection,
  binding: CollectionCredentialBinding | null,
): CollectionBindingStatus {
  if (!binding) {
    return { binding: null, stale: false, stale_members: [], current_revision: collection.revision };
  }
  const stale_members: Array<{ tool_id: string; reason: string }> = [];
  const memberIds = new Set(collection.tool_ids);
  for (const toolId of collection.tool_ids) {
    const index = registry.getIndex(toolId);
    if (!index) {
      stale_members.push({ tool_id: toolId, reason: "member tool no longer exists" });
      continue;
    }
    const pinned = binding.members[toolId];
    if (!pinned) {
      stale_members.push({ tool_id: toolId, reason: "not pinned (added after the reviewed revision)" });
      continue;
    }
    if (pinned.version !== index.current_version) {
      stale_members.push({ tool_id: toolId, reason: `updated to v${index.current_version} since review (pinned v${pinned.version})` });
      continue;
    }
    const manifest = registry.get(toolId, pinned.version);
    if (!manifest || manifest.provenance.sha256 !== pinned.source_sha256) {
      stale_members.push({ tool_id: toolId, reason: "source hash no longer matches the reviewed version" });
    }
  }
  for (const toolId of Object.keys(binding.members)) {
    if (!memberIds.has(toolId)) {
      stale_members.push({ tool_id: toolId, reason: "removed from the collection since review" });
    }
  }
  return {
    binding,
    stale: binding.revision !== collection.revision || stale_members.length > 0,
    stale_members,
    current_revision: collection.revision,
  };
}

export function registerCredentialsApi(app: FastifyInstance, opts: CredentialsApiOptions): void {
  const { credentials, registry } = opts;

  // List metadata. Secret plaintext is never included; config values are.
  app.get("/api/credentials", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const byKey = new Map<string, Array<{ tool_id: string; tool_name: string; version: number }>>();
    for (const binding of credentials.listBindings()) {
      for (const key of Object.values(binding.env)) {
        const list = byKey.get(key) ?? [];
        list.push({ tool_id: binding.tool_id, tool_name: registry.getIndex(binding.tool_id)?.name ?? binding.tool_id, version: binding.version });
        byKey.set(key, list);
      }
    }
    const collectionsByKey = new Map<string, Array<{ collection_id: string; collection_name: string; revision: number }>>();
    for (const binding of credentials.listCollectionBindings()) {
      for (const key of Object.values(binding.env)) {
        const list = collectionsByKey.get(key) ?? [];
        list.push({
          collection_id: binding.collection_id,
          collection_name: opts.collections?.get(binding.collection_id)?.name ?? binding.collection_id,
          revision: binding.revision,
        });
        collectionsByKey.set(key, list);
      }
    }
    return {
      credentials: credentials.list().map((summary) => ({
        ...summary,
        bound_to: byKey.get(summary.key) ?? [],
        bound_to_collections: collectionsByKey.get(summary.key) ?? [],
      })),
    };
  });

  app.get("/api/credentials/:key", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const key = (request.params as { key: string }).key;
    const summary = credentials.summary(key);
    if (!summary) return reply.code(404).send({ error: `unknown credential: ${key}` });
    const bound_to = credentials
      .bindingsForCredential(key)
      .map((binding) => ({ tool_id: binding.tool_id, tool_name: registry.getIndex(binding.tool_id)?.name ?? binding.tool_id, version: binding.version }));
    const bound_to_collections = credentials.collectionBindingsForCredential(key).map((binding) => ({
      collection_id: binding.collection_id,
      collection_name: opts.collections?.get(binding.collection_id)?.name ?? binding.collection_id,
      revision: binding.revision,
    }));
    return { credential: { ...summary, bound_to, bound_to_collections } };
  });

  // Create or update. `kind` may be omitted on update to keep the existing kind.
  app.put("/api/credentials/:key", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const key = (request.params as { key: string }).key;
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const { value, kind, description } = body as { value?: unknown; kind?: unknown; description?: unknown };
    if (typeof value !== "string") return reply.code(400).send({ error: "value must be a string" });
    if (description !== undefined && typeof description !== "string") {
      return reply.code(400).send({ error: "description must be a string" });
    }
    const existing = credentials.get(key);
    const effectiveKind = kind ?? existing?.kind;
    if (effectiveKind !== "secret" && effectiveKind !== "config") {
      return reply.code(400).send({ error: 'kind must be "secret" or "config"' });
    }
    try {
      const record = credentials.put({ key, value, kind: effectiveKind as CredentialKind, description: description as string | undefined });
      credentials.audit({ kind: "credential_put", actor: "admin", credential_keys: [key], note: `kind=${effectiveKind}` });
      return { credential: credentials.summary(record.key) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Delete. 409 while bindings reference the key unless force=1, which deletes
  // the value but leaves the binding records in place (orphaned): the tool then
  // fails loudly instead of silently losing an env var and running loosened.
  app.delete("/api/credentials/:key", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const key = (request.params as { key: string }).key;
    if (!credentials.has(key)) return reply.code(404).send({ error: `unknown credential: ${key}` });
    const force = (request.query as { force?: string }).force === "1";
    const referenced = credentials.referencesCredential(key);
    const total = referenced.tools.length + referenced.collections.length;
    if (total > 0 && !force) {
      return reply.code(409).send({
        error: `credential "${key}" is referenced by ${total} binding(s); pass ?force=1 to orphan them`,
        bound_to: [...referenced.tools.map((binding) => binding.tool_id), ...referenced.collections.map((binding) => binding.collection_id)],
      });
    }
    credentials.delete(key);
    credentials.audit({
      kind: "credential_delete",
      actor: "admin",
      credential_keys: [key],
      ...(total > 0 ? { note: `forced; orphaned ${total} binding(s)` } : {}),
    });
    return reply.code(204).send();
  });

  // Current binding for a tool plus a computed stale flag.
  app.get("/api/tools/:id/credentials", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    const binding = credentials.getBinding(id) ?? null;
    return { binding, stale: binding ? bindingStale(binding, index, registry) : false, current_version: index.current_version };
  });

  // Bind, pinned to expected_version (must equal current_version) + source hash.
  app.put("/api/tools/:id/credentials", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const index = registry.getIndex(id);
    if (!index) return reply.code(404).send({ error: `unknown tool: ${id}` });
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "body must be a JSON object" });
    }
    const { expected_version, env, note } = body as { expected_version?: unknown; env?: unknown; note?: unknown };
    const expectedVersion = positiveInt(expected_version);
    if (expectedVersion === null) {
      return reply.code(400).send({ error: "expected_version must be present and a positive integer" });
    }
    if (expectedVersion !== index.current_version) {
      return reply.code(409).send({
        error: `tool ${id} is now at version ${index.current_version}, not the reviewed version ${expectedVersion}; re-review before binding`,
      });
    }
    if (!env || typeof env !== "object" || Array.isArray(env)) {
      return reply.code(400).send({ error: "env must be an object mapping env names to credential keys" });
    }
    if (note !== undefined && typeof note !== "string") return reply.code(400).send({ error: "note must be a string" });
    const manifest = registry.get(id, expectedVersion);
    if (!manifest) return reply.code(409).send({ error: `tool ${id} has no readable version ${expectedVersion}` });
    // Non-blocking coverage warnings (issue #42): stored alongside the binding
    // and rendered on the card so the omission is visible at approval time.
    const gaps = coverageGaps(manifest.required_credentials, env as Record<string, unknown>);
    const warnings = gaps.length > 0 ? [`grant does not cover required env: ${gaps.join(", ")}`] : [];
    const binding: CredentialBinding = {
      tool_id: id,
      version: expectedVersion,
      source_sha256: manifest.provenance.sha256,
      env: env as Record<string, string>,
      bound_by: "human",
      bound_at: utcnow(),
      ...(note !== undefined ? { note } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    try {
      // Validate env names first: this is the UX-layer check that names the
      // offending key; the worker re-checks at injection time (the invariant).
      for (const name of Object.keys(env as Record<string, unknown>)) validateCredentialEnvName(name);
      for (const [name, key] of Object.entries(env as Record<string, unknown>)) {
        if (typeof key !== "string" || key === "") throw new Error(`env "${name}" must name a credential key`);
      }
      const stored = credentials.putBinding(binding);
      const auditNote = [note, gaps.length > 0 ? `incomplete grant: missing ${gaps.join(", ")}` : undefined].filter(Boolean).join("; ");
      credentials.audit({
        kind: "binding_put",
        actor: "admin",
        tool_id: id,
        tool_version: expectedVersion,
        source_sha256: manifest.provenance.sha256,
        credential_keys: Object.values(stored.env),
        ...(auditNote ? { note: auditNote } : {}),
      });
      return { binding: stored, stale: false, warnings };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete("/api/tools/:id/credentials", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const id = (request.params as { id: string }).id;
    const existing = credentials.getBinding(id);
    if (!existing) return reply.code(404).send({ error: `tool ${id} has no credential binding` });
    credentials.deleteBinding(id);
    credentials.audit({
      kind: "binding_delete",
      actor: "admin",
      tool_id: id,
      tool_version: existing.version,
      source_sha256: existing.source_sha256,
      credential_keys: Object.values(existing.env),
    });
    return reply.code(204).send();
  });

  if (opts.collections) {
    const collections = opts.collections;

    // Collection binding status: the pinned snapshot vs live membership/versions.
    app.get("/api/collections/:id/credentials", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      const binding = credentials.getCollectionBinding(id) ?? null;
      return collectionBindingStatus(credentials, registry, collection, binding);
    });

    // Bind, pinned to expected_revision (must equal the collection's revision)
    // PLUS an explicit {version, source_sha256} snapshot of every member tool.
    app.put("/api/collections/:id/credentials", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const collection = collections.get(id);
      if (!collection) return reply.code(404).send({ error: `unknown collection: ${id}` });
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply.code(400).send({ error: "body must be a JSON object" });
      }
      const { expected_revision, env, note } = body as { expected_revision?: unknown; env?: unknown; note?: unknown };
      const expectedRevision = positiveInt(expected_revision);
      if (expectedRevision === null) {
        return reply.code(400).send({ error: "expected_revision must be present and a positive integer" });
      }
      if (expectedRevision !== collection.revision) {
        return reply.code(409).send({
          error: `collection ${id} is now at revision ${collection.revision}, not the reviewed revision ${expectedRevision}; re-review before binding`,
        });
      }
      if (collection.tool_ids.length === 0) {
        return reply.code(400).send({ error: "collection has no member tools to bind" });
      }
      // Snapshot every member at its CURRENT version + source hash. A member
      // that moved (or vanished) since the human's review fails closed here.
      const members: Record<string, { version: number; source_sha256: string }> = {};
      const memberManifests: ToolManifest[] = [];
      for (const toolId of collection.tool_ids) {
        const index = registry.getIndex(toolId);
        if (!index) return reply.code(409).send({ error: `collection member tool ${toolId} no longer exists` });
        // Mirrors approveCollectionPromotion's pre-flight: a desynced
        // membership must never be pinned into a binding.
        if (index.collection_id !== id) {
          return reply.code(409).send({ error: `tool ${toolId} is not a member of collection ${id}` });
        }
        const manifest = registry.get(toolId, index.current_version);
        if (!manifest) {
          return reply.code(409).send({ error: `collection member tool ${toolId} has no readable version ${index.current_version}` });
        }
        members[toolId] = { version: index.current_version, source_sha256: manifest.provenance.sha256 };
        memberManifests.push(manifest);
      }
      if (!env || typeof env !== "object" || Array.isArray(env)) {
        return reply.code(400).send({ error: "env must be an object mapping env names to credential keys" });
      }
      if (note !== undefined && typeof note !== "string") return reply.code(400).send({ error: "note must be a string" });
      // Non-blocking coverage warnings (issue #42): diff the grant against the
      // collection's declaration AND every member manifest's declaration, so
      // an under-declared collection cannot hide a member's missing env name.
      const defaults = collection.credential_defaults;
      const warnings: string[] = [];
      const declaredGaps = coverageGaps(collection.required_credentials, env as Record<string, unknown>, defaults);
      if (declaredGaps.length > 0) {
        warnings.push(`collection declares required env not covered by the grant: ${declaredGaps.join(", ")}`);
      }
      const missingNames = new Set<string>(declaredGaps);
      for (const manifest of memberManifests) {
        const gaps = coverageGaps(manifest.required_credentials, env as Record<string, unknown>, defaults);
        if (gaps.length === 0) continue;
        warnings.push(`${manifest.name} (${manifest.id}): grant does not cover required env: ${gaps.join(", ")}`);
        for (const name of gaps) missingNames.add(name);
      }
      const binding: CollectionCredentialBinding = {
        collection_id: id,
        revision: expectedRevision,
        members,
        env: env as Record<string, string>,
        bound_by: "human",
        bound_at: utcnow(),
        ...(note !== undefined ? { note } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
      try {
        // Validate env names first: the UX-layer check that names the offender;
        // the worker re-checks at injection time (the invariant).
        for (const name of Object.keys(env as Record<string, unknown>)) validateCredentialEnvName(name);
        for (const [name, key] of Object.entries(env as Record<string, unknown>)) {
          if (typeof key !== "string" || key === "") throw new Error(`env "${name}" must name a credential key`);
        }
        const stored = credentials.putCollectionBinding(binding);
        const auditNote = [note, missingNames.size > 0 ? `incomplete grant: missing ${[...missingNames].join(", ")}` : undefined]
          .filter(Boolean)
          .join("; ");
        credentials.audit({
          kind: "binding_put",
          actor: "admin",
          collection_id: id,
          collection_revision: expectedRevision,
          credential_keys: Object.values(stored.env),
          ...(auditNote ? { note: auditNote } : {}),
        });
        return { binding: stored, stale: false, stale_members: [], current_revision: collection.revision, warnings };
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
    });

    app.delete("/api/collections/:id/credentials", async (request, reply) => {
      if (!adminOnly(request, reply, opts)) return;
      const id = (request.params as { id: string }).id;
      const existing = credentials.getCollectionBinding(id);
      if (!existing) return reply.code(404).send({ error: `collection ${id} has no credential binding` });
      credentials.deleteCollectionBinding(id);
      credentials.audit({
        kind: "binding_delete",
        actor: "admin",
        collection_id: id,
        collection_revision: existing.revision,
        credential_keys: Object.values(existing.env),
      });
      return reply.code(204).send();
    });
  }

  // Append-only audit log. kind=credential groups the credential/binding events.
  app.get("/api/audit", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const query = request.query as { kind?: string; limit?: string };
    if (query.kind !== undefined && query.kind !== "credential" && query.kind !== "approval") {
      return reply.code(400).send({ error: "kind must be credential or approval" });
    }
    let limit: number | undefined;
    if (query.limit !== undefined) {
      if (!/^\d+$/.test(query.limit)) return reply.code(400).send({ error: "limit must be a positive integer" });
      limit = Number.parseInt(query.limit, 10);
      if (limit <= 0) return reply.code(400).send({ error: "limit must be a positive integer" });
    }
    return { entries: credentials.readAudit({ kind: query.kind as "credential" | "approval" | undefined, limit }) };
  });
}
