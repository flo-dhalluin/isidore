/**
 * Service-side MCP credential proxy (Phase 1b).
 *
 * MCP tools cannot use `mcp.headers` `${VAR}` templates for credentials: Pi
 * expands those from the worker env, so a bound secret would have to live in
 * `worker.ts`'s `process.env` — where codemode/agent code and the worker's own
 * allow-listed `/proc/self` could reach it. Instead the runner rewrites the
 * manifest's `mcp.url` at resolve time to a task-scoped loopback route on this
 * app (`/mcp/proxy/<toolId>`) and the real upstream URL + credential headers
 * stay service-side in the reviewed manifest + human binding.
 *
 * This route:
 *  - authenticates with `resolveAuth` (task token via `ISIDORE_TASK_TOKEN`,
 *    injected by Pi into the rewritten headers; admin tokens also work);
 *  - checks the caller may see the tool (canSee semantics) so one conversation
 *    cannot drive another's bound endpoint — unknown/invisible => 404, with no
 *    existence leak;
 *  - re-applies every fail-closed binding check (§1.2.2): a direct per-tool
 *    binding first, else the parent collection binding's member pin (active,
 *    pinned version, source hash, referenced credentials present);
 *  - expands the manifest's bound `${ENV}` header templates from the
 *    service-side credential store, injects them upstream, and strips them
 *    (plus the task Authorization) from the response.
 *
 * It is defence in depth, not the security boundary: the human binding pins
 * the reviewed version + source hash, and the upstream is agent-authored, so
 * only bind credentials to tool versions a human has read (see
 * docs/briefs/tool-plan.md).
 */
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deny, resolveAuth, type Auth } from "./auth.ts";
import type { CollectionRegistry } from "./collections.ts";
import type { CredentialStore } from "./credentials.ts";
import type { TaskScope, TokenRegistry } from "./tokens.ts";
import type { ToolIndex, ToolRegistry } from "./tools.ts";

export interface McpProxyOptions {
  registry: ToolRegistry;
  credentials: CredentialStore;
  tokens: TokenRegistry;
  /** Effective admin token (createApp's generated fallback included). */
  adminToken: string;
  /** Collection registry; used to resolve collection-level credential_defaults. */
  collections?: CollectionRegistry;
}

/** Hop-by-hop headers (RFC 7230 §6.1) that must not be forwarded. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** `${ENV_NAME}` template in a bound header value (matches binding env names). */
const HEADER_TEMPLATE = /\$\{([A-Z][A-Z0-9_]{0,62})\}/g;

/**
 * Visibility, mirroring tools.ts:resolveFor: a task sees its OWN task-scoped
 * tools, its conversation's tools, plus ACTIVE globals. Admin sees everything.
 * Duplicated (not imported) to keep this module's dependency surface tiny and
 * avoid a tools-mcp cycle.
 *
 * The scope check matters here: an agent can author a `scope:"task"` tool, and
 * ToolRegistry records `owner_root_id` for it too. Granting on root ownership
 * alone would let a follow-up task in the same conversation drive a prior
 * task's bound endpoint (resolveFor limits task scope to owner_task_id).
 */
function canSee(index: ToolIndex, scope: TaskScope): boolean {
  if (index.scope === "task") return index.owner_task_id === scope.taskId;
  if (index.scope === "conversation") {
    return index.owner_root_id === scope.rootId || index.owner_task_id === scope.taskId;
  }
  return index.status === "active";
}

function canAccess(index: ToolIndex, auth: NonNullable<Auth>): boolean {
  if (auth.kind === "admin") return true;
  return canSee(index, auth.scope);
}

function notFound(reply: FastifyReply): void {
  // Same body for unknown and invisible tools: no cross-conversation existence leak.
  reply.code(404).send({ error: "not found" });
}

/** Single value from a possibly-repeated request header. */
function headerValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(", ") : value;
}

export function registerMcpProxy(app: FastifyInstance, opts: McpProxyOptions): void {
  const { registry, credentials } = opts;

  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const auth = resolveAuth(request, opts.adminToken, opts.tokens);
    if (!auth) return deny(reply);

    const toolId = (request.params as { toolId?: string }).toolId ?? "";
    const index = registry.getIndex(toolId);
    if (!index || !canAccess(index, auth)) return notFound(reply);

    // Direct per-tool binding first (backwards compatible); otherwise fall
    // back to the tool's parent collection binding (tool-collections plan).
    // Both yield a reviewed env map plus the exact (version, source_sha256)
    // pin the human approved.
    let boundEnv: Record<string, string>;
    let pinnedVersion: number;
    let pinnedSha256: string;
    const defaults = index.collection_id ? opts.collections?.get(index.collection_id)?.credential_defaults : undefined;
    const direct = credentials.getBinding(toolId);
    if (direct) {
      boundEnv = direct.env;
      pinnedVersion = direct.version;
      pinnedSha256 = direct.source_sha256;
    } else {
      const collection = index.collection_id ? credentials.getCollectionBinding(index.collection_id) : undefined;
      if (collection) {
        const pinned = collection.members[toolId];
        if (!pinned) return notFound(reply);
        boundEnv = collection.env;
        pinnedVersion = pinned.version;
        pinnedSha256 = pinned.source_sha256;
      } else if (defaults && Object.keys(defaults).length > 0) {
        const currentManifest = registry.get(toolId, index.current_version);
        if (!currentManifest) return notFound(reply);
        boundEnv = {};
        pinnedVersion = index.current_version;
        pinnedSha256 = currentManifest.provenance.sha256;
      } else {
        return notFound(reply);
      }
    }

    // Fail closed on every mismatch (§1.2.2). A stale/removed binding is
    // treated as "not proxied" — never forward without the reviewed headers.
    if (index.status !== "active" || pinnedVersion !== index.current_version) return notFound(reply);
    const manifest = registry.get(toolId, pinnedVersion);
    if (!manifest || manifest.kind !== "mcp" || !manifest.mcp) return notFound(reply);
    if (manifest.provenance.sha256 !== pinnedSha256) return notFound(reply);
    // Coverage (issue #42): a grant omitting a declared required env name is
    // incomplete — fail closed here too, never forward with a silently
    // loosened header set (mirrors runner.ts buildValues).
    if ((manifest.required_credentials ?? []).some((name) => !(name in boundEnv) && !(defaults && name in defaults))) {
      return notFound(reply);
    }

    // Expand the reviewed `${ENV}` header templates from the credential store.
    // A bound env whose credential is missing aborts the request (fail closed);
    // unbound templates are left literal (the manifest author's business).
    const injectedNames = new Set<string>();
    const upstreamHeaders: Record<string, string> = {};
    for (const [name, template] of Object.entries(manifest.mcp.headers ?? {})) {
      let referencedBound = false;
      let missing = false;
      const value = template.replace(HEADER_TEMPLATE, (match, env: string) => {
        const key = boundEnv[env];
        if (key) {
          referencedBound = true;
          const record = credentials.get(key);
          if (!record) {
            missing = true;
            return match;
          }
          return record.value;
        }
        if (defaults && env in defaults) {
          referencedBound = true;
          return defaults[env];
        }
        return match;
      });
      if (missing) return notFound(reply);
      if (/[\r\n\0]/.test(value)) return notFound(reply);
      upstreamHeaders[name] = value;
      if (referencedBound) injectedNames.add(name.toLowerCase());
    }

    // Forward client headers minus hop-by-hop, host and the task Authorization
    // (which authenticates the caller to this proxy, not the upstream). Also
    // drop any incoming header whose lowercased name collides with an injected
    // upstream header, so fetch()/Headers cannot concatenate a caller value
    // onto a bound secret (e.g. "x-api-key" vs bound "X-Api-Key").
    const upstreamNames = new Set(Object.keys(upstreamHeaders).map((name) => name.toLowerCase()));
    const forwarded: Record<string, string> = {};
    for (const [name, raw] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      if (lower === "host" || lower === "authorization" || lower === "content-length" || HOP_BY_HOP.has(lower)) continue;
      if (upstreamNames.has(lower)) continue;
      const value = headerValue(raw);
      if (value !== undefined) forwarded[name] = value;
    }
    Object.assign(forwarded, upstreamHeaders);

    // Target = the reviewed upstream URL, plus any proxy subpath and the
    // incoming query string (MCP streamable HTTP is a single POST endpoint,
    // but subpaths/queries are forwarded for completeness).
    let target: URL;
    try {
      target = new URL(manifest.mcp.url);
    } catch {
      return notFound(reply);
    }
    const suffix = (request.params as Record<string, string | undefined>)["*"] ?? "";
    if (suffix) target.pathname = `${target.pathname.replace(/\/$/, "")}/${suffix.replace(/^\//, "")}`;
    const incoming = new URL(request.url, "http://127.0.0.1");
    for (const [key, value] of incoming.searchParams) target.searchParams.append(key, value);

    const method = request.method.toUpperCase();
    let body: string | Uint8Array | undefined;
    if (method !== "GET" && method !== "HEAD" && request.body !== undefined && request.body !== null) {
      body = Buffer.isBuffer(request.body)
        ? new Uint8Array(request.body)
        : typeof request.body === "string"
          ? request.body
          : JSON.stringify(request.body);
    }

    let upstream: Response;
    try {
      upstream = await fetch(target, { method, headers: forwarded, body: body as RequestInit["body"], redirect: "manual" });
    } catch (error) {
      request.log.warn({ err: error, toolId }, "mcp proxy: upstream request failed");
      return reply.code(502).send({ error: "upstream unreachable" });
    }

    reply.code(upstream.status);
    for (const [name, value] of upstream.headers) {
      const lower = name.toLowerCase();
      if (lower === "content-length" || HOP_BY_HOP.has(lower)) continue;
      // Never echo the injected credential headers or the caller's task token.
      if (injectedNames.has(lower) || lower === "authorization") continue;
      reply.header(name, value);
    }
    if (upstream.body) {
      return reply.send(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream));
    }
    return reply.send();
  };

  // The exact base URL and any subpath are both proxied.
  app.all("/mcp/proxy/:toolId", handler);
  app.all("/mcp/proxy/:toolId/*", handler);
}
