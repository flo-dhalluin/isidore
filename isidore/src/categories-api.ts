/**
 * Human admin surface for the task-category profile editor: /api/categories/config.
 *
 * EVERY route is ADMIN-ONLY (task tokens get 401): categories drive model
 * choice, prompt addenda and tool filtering for every conversation, so editing
 * them is a human action, never an agent one. The config is validated with the
 * same parseCategoriesConfig used at load time and persisted through
 * CategoriesStore (atomic 0600 override under the state dir); the runner,
 * Telegram bot and the read-only /api/categories route pick changes up live.
 *
 *  - GET  /api/categories/config        full config + editor metadata: model
 *    whitelists, thinking levels and the selectable tool options (builtins,
 *    dynamic tools authored through the tool-authoring MCP, collections as
 *    `collection:<name>` group selectors, optional extensions).
 *  - PUT  /api/categories/config        full replacement {config, expected_revision?}.
 *    Validation runs before any write; an optional expected_revision (the
 *    sha256 returned by GET) guards concurrent editors with 409.
 *  - POST /api/categories/config/reset  drop the web-UI override and revert to
 *    the bundled/env config.
 *
 * Every mutation lands in the shared append-only audit log.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deny, resolveAuth } from "./auth.ts";
import { THINKING_LEVELS } from "./categories.ts";
import type { CategoriesStore } from "./categories-store.ts";
import type { CollectionRegistry } from "./collections.ts";
import type { CredentialStore } from "./credentials.ts";
import { DECISION_MODEL_WHITELIST, MODEL_WHITELIST } from "./models.ts";
import { OPTIONAL_EXTENSIONS } from "./optional-extensions.ts";
import type { TokenRegistry } from "./tokens.ts";
import type { ToolRegistry } from "./tools.ts";

export interface CategoriesApiOptions {
  store: CategoriesStore;
  registry: ToolRegistry;
  collections: CollectionRegistry;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  /** Optional audit sink (the credential store's append-only audit.jsonl). */
  credentials?: CredentialStore;
}

/** One selectable entry for the category tool-set editor. */
export interface CategoryToolOption {
  /** The exact selector to put in tools.allow / tools.deny. */
  selector: string;
  id: string | null;
  name: string;
  kind: string;
  description: string;
  source: "builtin" | "global" | "conversation" | "task" | "collection" | "optional-extension";
  scope?: string;
  status?: string;
  collection_id?: string | null;
  /** Collections only: current member tool names (live membership). */
  members?: string[];
}

function adminOnly(request: FastifyRequest, reply: FastifyReply, opts: CategoriesApiOptions): boolean {
  const auth = resolveAuth(request, opts.adminToken, opts.tokens);
  if (auth?.kind !== "admin") {
    deny(reply);
    return false;
  }
  return true;
}

/**
 * Selectable tool options for the editor. Builtins + active globals come from
 * the same composition the runner uses (resolveFor with no conversation), so
 * availability reflects the live environment (browser/scheduler URLs, ...).
 * Other active stored tools (conversation/task scoped) are listed with their
 * scope: a category may allow-list them by name for the conversations that
 * resolve them. Collections appear as `collection:<name>` group selectors
 * that expand to live membership at spawn. Optional extensions are listed so
 * a category can pre-allow them (they still need per-conversation enablement).
 */
export function categoryToolOptions(registry: ToolRegistry, collections: CollectionRegistry): CategoryToolOption[] {
  const options: CategoryToolOption[] = [];
  const seen = new Set<string>();
  for (const tool of registry.resolveFor({ rootId: null, taskId: null })) {
    const manifest = tool.manifest;
    seen.add(manifest.id);
    const builtin = manifest.id.startsWith("builtin:");
    options.push({
      selector: manifest.name,
      id: manifest.id,
      name: manifest.name,
      kind: manifest.kind,
      description: manifest.description,
      source: builtin ? "builtin" : "global",
      scope: manifest.scope,
      status: manifest.status,
      collection_id: builtin ? null : registry.getIndex(manifest.id)?.collection_id ?? null,
    });
  }
  for (const index of registry.list({ status: "active" })) {
    if (seen.has(index.id)) continue;
    const manifest = registry.get(index.id);
    if (!manifest) continue;
    seen.add(index.id);
    options.push({
      selector: manifest.name,
      id: manifest.id,
      name: manifest.name,
      kind: manifest.kind,
      description: manifest.description,
      source: index.scope === "task" ? "task" : "conversation",
      scope: index.scope,
      status: index.status,
      collection_id: index.collection_id ?? null,
    });
  }
  for (const collection of collections.list()) {
    options.push({
      selector: `collection:${collection.name}`,
      id: collection.id,
      name: collection.name,
      kind: "collection",
      description: collection.description,
      source: "collection",
      scope: collection.scope,
      status: collection.status,
      members: collection.tool_ids.map((id) => registry.getIndex(id)?.name ?? id),
    });
  }
  for (const extension of OPTIONAL_EXTENSIONS) {
    options.push({
      selector: extension.name,
      id: `builtin:${extension.name}`,
      name: extension.name,
      kind: "extension",
      description: extension.description,
      source: "optional-extension",
    });
  }
  return options;
}

export function registerCategoriesApi(app: FastifyInstance, opts: CategoriesApiOptions): void {
  const { store, registry, collections, credentials } = opts;

  const payload = () => {
    const config = store.get();
    return {
      enabled: config !== null,
      file: store.file,
      overridden: store.overridden,
      revision: store.revision(),
      config,
      bundled_config: store.bundled,
      models: [...MODEL_WHITELIST],
      decision_models: [...DECISION_MODEL_WHITELIST],
      thinking_levels: [...THINKING_LEVELS],
      tool_options: categoryToolOptions(registry, collections),
    };
  };

  app.get("/api/categories/config", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    return payload();
  });

  app.put("/api/categories/config", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "expected a JSON object" });
    }
    if (body.config === undefined || body.config === null) {
      return reply.code(400).send({ error: "config is required (full categories config object)" });
    }
    if (body.expected_revision !== undefined && body.expected_revision !== store.revision()) {
      return reply.code(409).send({
        error: "categories config changed since it was loaded; reload before saving",
        revision: store.revision(),
      });
    }
    let config;
    try {
      config = store.save(body.config);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    credentials?.audit({
      kind: "categories_update",
      actor: "admin",
      note: `${config.categories.length} categories, default ${config.default_category}`,
    });
    return payload();
  });

  app.post("/api/categories/config/reset", async (request, reply) => {
    if (!adminOnly(request, reply, opts)) return;
    const config = store.reset();
    credentials?.audit({
      kind: "categories_reset",
      actor: "admin",
      note: config ? `reverted to bundled config (default ${config.default_category})` : "override removed; categories disabled",
    });
    return payload();
  });
}
