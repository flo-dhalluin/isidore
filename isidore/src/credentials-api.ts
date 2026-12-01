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
import { CredentialStore, validateCredentialEnvName, type CredentialBinding, type CredentialKind } from "./credentials.ts";
import { utcnow } from "./store.ts";
import type { TokenRegistry } from "./tokens.ts";
import type { ToolIndex, ToolManifest, ToolRegistry } from "./tools.ts";

export interface CredentialsApiOptions {
  credentials: CredentialStore;
  registry: ToolRegistry;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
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

/** A binding is stale when the tool moved past the reviewed version, was removed, or its source changed. */
function bindingStale(binding: CredentialBinding, index: ToolIndex | undefined, registry: ToolRegistry): boolean {
  if (!index || index.current_version !== binding.version) return true;
  const manifest: ToolManifest | undefined = registry.get(binding.tool_id, binding.version);
  return !manifest || manifest.provenance.sha256 !== binding.source_sha256;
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
    return {
      credentials: credentials.list().map((summary) => ({ ...summary, bound_to: byKey.get(summary.key) ?? [] })),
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
    return { credential: { ...summary, bound_to } };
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
    const referenced = credentials.bindingsForCredential(key);
    if (referenced.length > 0 && !force) {
      return reply.code(409).send({
        error: `credential "${key}" is referenced by ${referenced.length} binding(s); pass ?force=1 to orphan them`,
        bound_to: referenced.map((binding) => binding.tool_id),
      });
    }
    credentials.delete(key);
    credentials.audit({
      kind: "credential_delete",
      actor: "admin",
      credential_keys: [key],
      ...(referenced.length > 0 ? { note: `forced; orphaned ${referenced.length} binding(s)` } : {}),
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
    const binding: CredentialBinding = {
      tool_id: id,
      version: expectedVersion,
      source_sha256: manifest.provenance.sha256,
      env: env as Record<string, string>,
      bound_by: "human",
      bound_at: utcnow(),
      ...(note !== undefined ? { note } : {}),
    };
    try {
      // Validate env names first: this is the UX-layer check that names the
      // offending key; the worker re-checks at injection time (the invariant).
      for (const name of Object.keys(env as Record<string, unknown>)) validateCredentialEnvName(name);
      for (const [name, key] of Object.entries(env as Record<string, unknown>)) {
        if (typeof key !== "string" || key === "") throw new Error(`env "${name}" must name a credential key`);
      }
      const stored = credentials.putBinding(binding);
      credentials.audit({
        kind: "binding_put",
        actor: "admin",
        tool_id: id,
        tool_version: expectedVersion,
        source_sha256: manifest.provenance.sha256,
        credential_keys: Object.values(stored.env),
        ...(note !== undefined ? { note } : {}),
      });
      return { binding: stored, stale: false };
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
