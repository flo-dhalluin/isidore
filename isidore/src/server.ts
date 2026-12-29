import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createReadStream, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { artifactPath, contentDisposition, removeConversationArtifacts } from "./artifacts.ts";
import { deny, resolveAuth } from "./auth.ts";
import { artifactsDir, categoriesOverridePath, generateAdminToken, tasksDir, toolCacheDir, toolsDir, uploadsDir, workspacesDir, writeAdminToken, type Settings } from "./config.ts";
import { ApprovalStore } from "./approvals.ts";
import { findCategory, type CategoriesConfig, type CategoryDef, type CategorySource } from "./categories.ts";
import { CategoriesStore } from "./categories-store.ts";
import { registerCategoriesApi } from "./categories-api.ts";
import { registerApprovalsApi } from "./approvals-api.ts";
import { registerApprovalsMcp } from "./approvals-mcp.ts";
import { BrowserHandoffManager, registerBrowserHandoffRoutes } from "./browser-handoff.ts";
import { LiveViewTokenRegistry } from "./live-view-tokens.ts";
import { CollectionRegistry } from "./collections.ts";
import { CredentialStore } from "./credentials.ts";
import { MAX_FILE_BYTES, MAX_FILES_PER_TURN, MAX_UPLOAD_BYTES, MAX_UPLOADS_PER_TURN } from "./limits.ts";
import { ModelCapabilities } from "./model-capabilities.ts";
import { Runner, type ClassifierFn } from "./runner.ts";
import { SchedulerClient } from "./scheduler.ts";
import { TelegramBot } from "./telegram.ts";
import { TaskStore, isDone, newId, publicTask, rootId, type Task, type Upload } from "./store.ts";
import { readTemplateAsset, renderTemplate } from "./templates.ts";
import { TokenRegistry } from "./tokens.ts";
import { ToolRegistry } from "./tools.ts";
import { findConversationTranscript } from "./transcript.ts";
import { emptyConversationUsage, readConversationUsage } from "./usage.ts";
import {
  OPTIONAL_EXTENSIONS,
  isOptionalExtensionName,
  normalizeOptionalExtensions,
  optionalExtensionStates,
  parseOptionalExtensions,
} from "./optional-extensions.ts";
import { removeToolCacheCopies } from "./tool-cache.ts";
import { registerToolsApi } from "./tools-api.ts";
import { registerToolsMcp } from "./tools-mcp.ts";
import { registerCredentialsApi } from "./credentials-api.ts";
import { registerFilesMcp } from "./files-mcp.ts";
import { registerMcpProxy } from "./mcp-proxy.ts";
import { registerVncProxy, type VncProxyController } from "./vnc-proxy.ts";
import {
  ALLOWED_IMAGE_MIMES,
  UploadError,
  adoptUploadBatches,
  isValidUploadId,
  removeConversationUploads,
  stageFileUpload,
  stageUpload,
  sweepUploadStaging,
  uploadPath,
} from "./uploads.ts";

const MAX_PROMPT = 100_000;

function notFound(reply: FastifyReply): void {
  reply.code(404).send({ error: "not found" });
}

function parseUploadIds(raw: unknown, maxCount = MAX_UPLOADS_PER_TURN, label = "images"): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UploadError(400, "uploads must be an array of upload ids");
  if (raw.length > maxCount) {
    throw new UploadError(400, `too many ${label} (max ${maxCount} per turn)`);
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !isValidUploadId(item)) {
      throw new UploadError(400, `invalid upload id: ${String(item)}`);
    }
    ids.push(item);
  }
  if (new Set(ids).size !== ids.length) {
    throw new UploadError(400, "duplicate upload id");
  }
  return ids;
}

export interface CreateAppOptions {
  capabilities?: ModelCapabilities;
  classifier?: ClassifierFn;
}

type CategorySummary = Pick<CategoryDef, "id" | "description" | "model" | "thinking_level"> & {
  tools: CategoryDef["tools"];
};

function categorySummary(category: CategoryDef): CategorySummary {
  const tools: CategoryDef["tools"] =
    category.tools.allow === "*"
      ? { allow: "*", ...(category.tools.deny ? { deny: [...category.tools.deny] } : {}) }
      : { allow: [...category.tools.allow], ...(category.tools.deny ? { deny: [...category.tools.deny] } : {}) };
  return {
    id: category.id,
    description: category.description,
    model: category.model,
    thinking_level: category.thinking_level,
    tools,
  };
}

function validateRequestedCategory(
  config: CategoriesConfig | null,
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "category must be a string" };
  if (!config) return { ok: false, error: "categories are disabled" };
  if (!findCategory(config, raw)) return { ok: false, error: `unknown category: ${raw}` };
  return { ok: true, value: raw };
}

export async function createApp(
  settings: Settings,
  options: CreateAppOptions = {},
): Promise<{ app: FastifyInstance; tokens: TokenRegistry; capabilities: ModelCapabilities }> {
  const tokens = new TokenRegistry();
  // Defense in depth: loadSettings always sets a token, but a programmatic/test
  // caller may pass null. Never run unauthenticated.
  let adminToken = settings.token;
  if (!adminToken) {
    adminToken = generateAdminToken();
    writeAdminToken(settings.stateDir, adminToken);
  }

  const store = new TaskStore(tasksDir(settings), settings.maxOutput);
  const conversationExtensions = (root: string): string[] => {
    const rootTask = store.get(root);
    return rootTask ? normalizeOptionalExtensions(rootTask.extensions) : [];
  };
  const setConversationExtension = (root: string, name: string, enabled: boolean): string[] => {
    const rootTask = store.get(root);
    if (!rootTask) return [];
    const current = new Set(normalizeOptionalExtensions(rootTask.extensions));
    if (enabled) current.add(name);
    else current.delete(name);
    rootTask.extensions = OPTIONAL_EXTENSIONS.map((extension) => extension.name).filter((entry) => current.has(entry));
    store.update(rootTask);
    return rootTask.extensions;
  };
  // Model whitelist (built-in MODEL_WHITELIST): empty means no restriction.
  // The default model is always part of the whitelist.
  const allowedModels = new Set(settings.models);
  const modelAllowed = (model: string): boolean => allowedModels.size === 0 || allowedModels.has(model);
  // Browser backend configuration (extension vs legacy Selenium). Settings may
  // be built programmatically in tests; fall back to the process env, and feed
  // the same effective env to the tool registry and the runner.
  const browserBackend =
    settings.browserBackend ??
    (process.env.PI_SANDBOX_BROWSER_BACKEND === "extension" ? "extension" : "selenium");
  const browserExtUrl =
    settings.browserExtUrl !== undefined
      ? settings.browserExtUrl
      : process.env.PI_SANDBOX_BROWSER_EXT_URL ||
        (browserBackend === "extension" ? process.env.PI_SANDBOX_BROWSER_URL || null : null);
  const browserControlSecret =
    settings.browserControlSecret ?? process.env.ISIDORE_BROWSER_CONTROL_SECRET ?? process.env.BROWSER_CONTROL_SECRET ?? "";
  const browserControlSecretFile =
    settings.browserControlSecretFile !== undefined
      ? settings.browserControlSecretFile
      : process.env.ISIDORE_BROWSER_CONTROL_SECRET_FILE ||
        (browserExtUrl ? "/state/browser-shared/control-secret" : null);
  if (browserExtUrl && !browserControlSecret && !browserControlSecretFile) {
    console.error(
      "isidore: WARNING: browser extension backend is configured but neither ISIDORE_BROWSER_CONTROL_SECRET nor ISIDORE_BROWSER_CONTROL_SECRET_FILE is set; browser control/VNC requests will not authenticate.",
    );
  }
  const serviceEnv: NodeJS.ProcessEnv = { ...process.env };
  serviceEnv.PI_SANDBOX_BROWSER_BACKEND = browserBackend;
  if (browserExtUrl) serviceEnv.PI_SANDBOX_BROWSER_EXT_URL = browserExtUrl;
  else delete serviceEnv.PI_SANDBOX_BROWSER_EXT_URL;
  const browserUpstreamUrl = (): string | null =>
    browserExtUrl ?? (browserBackend === "extension" ? process.env.PI_SANDBOX_BROWSER_URL ?? null : null);
  // Tool registry (Phase 2): the runner composes each task's tools at spawn
  // and copies command sources into the read-only per-conversation tool-cache.
  // env + port feed builtinManifests (builtin:tools URL fallback, Phase 3).
  const registry = new ToolRegistry(toolsDir(settings), serviceEnv, settings.port);
  const toolCacheRoot = toolCacheDir(settings);
  // Credential/config store (Phase 1): 0600 files under the state dir, outside
  // the Landlock sandbox rules. Secrets are write-only via /api/credentials;
  // bindings are human-owned and pinned to a reviewed tool version.
  const credentials = new CredentialStore(settings.stateDir);
  // Tool collections: one human approval + one credential binding per group
  // of related tools. Service-only 0600 records under <stateDir>/collections.
  const collections = new CollectionRegistry(join(settings.stateDir, "collections"));
  // Task-category profile editor: the bundled/env config is the reset target;
  // a web-UI override at <stateDir>/categories.json wins when present. All
  // consumers read through the live provider, so edits apply without restart.
  const categoriesStore = new CategoriesStore({
    file: categoriesOverridePath(settings),
    initial: settings.categories ?? null,
  });
  const currentCategories = (): CategoriesConfig | null => categoriesStore.get();
  // Out-of-band approval store (Phase 2): pending decisions live in memory +
  // <stateDir>/approvals.json (0600); every transition lands in the shared
  // append-only audit.jsonl through the credential store's sink.
  const approvals = new ApprovalStore(settings.stateDir, {
    audit: (entry) => credentials.audit(entry),
  });
  const uploadsRoot = uploadsDir(settings);
  sweepUploadStaging(uploadsRoot);
  const capabilities = options.capabilities ?? new ModelCapabilities();
  if (!options.capabilities) {
    void capabilities.refresh();
  }
  const categoriesSummary = (): CategorySummary[] => {
    const config = currentCategories();
    return config ? config.categories.map(categorySummary) : [];
  };
  const categoryDef = (id: string | null | undefined): CategoryDef | undefined => {
    const config = currentCategories();
    if (!config || !id) return undefined;
    return findCategory(config, id);
  };
  const conversationCategory = (root: string): string | null => {
    const turns = store.thread(root);
    for (let index = turns.length - 1; index >= 0; index--) {
      if (turns[index].category) return turns[index].category;
    }
    return null;
  };
  const scheduler = new SchedulerClient(settings.schedulerUrl, settings.schedulerToken, undefined, settings.schedulerTokenFile);
  let bot: TelegramBot | null = null;

  const runnerOptions = {
    store,
    baseEnv: serviceEnv,
    workspaceRoot: workspacesDir(settings),
    workerScript: settings.workerScript,
    workerBin: settings.workerBin,
    maxWorkers: settings.maxWorkers,
    timeout: settings.timeout,
    model: settings.model,
    mode: settings.piMode,
    onChange: (task: Task) => bot?.notify(task),
    tokens,
    sandboxBin: settings.sandboxBin,
    unsafeNoSandbox: settings.unsafeNoSandbox,
    registry,
    toolCacheRoot,
    toolsUrl: settings.toolsUrl,
    uploadsRoot,
    credentials,
    collections,
    // Category definitions (live provider; null when disabled) and dynamic vision capabilities.
    categories: () => categoriesStore.get(),
    capabilities,
    // Loopback base for the MCP credential proxy (Phase 1b) and the worker's
    // declarative approval gate: bound MCP tools' urls are rewritten to this
    // app so the worker never holds the real upstream URL or credential
    // headers, and approval requests never leave the box.
    mcpProxyBaseUrl: `http://127.0.0.1:${settings.port}`,
    approvals,
    ...(options.classifier ? { classifier: options.classifier } : {}),
  };
  const runner = new Runner(runnerOptions);

  if (settings.telegramToken) {
    bot = new TelegramBot(settings.telegramToken, runner, store, settings.telegramChats, {
      webhookUrl: settings.telegramWebhookUrl,
      webhookSecret: settings.telegramWebhookSecret,
      registry,
      collections,
      approvals,
      uploadsRoot,
      capabilities,
      defaultModel: settings.model,
      categories: () => categoriesStore.get(),
    });
    void bot.run();
  }

  const app = Fastify({ logger: true, routerOptions: { maxParamLength: 2048 } });

  // The web UI's fetch helper always sends Content-Type: application/json,
  // even for bodyless requests (tool delete/reject/disable/enable, task
  // cancel, credential delete...). Fastify's stock JSON parser answers an
  // empty body with 400 (FST_ERR_CTP_EMPTY_JSON_BODY), which broke those UI
  // actions (issue #38). Treat an empty JSON body as "no body" instead —
  // every route already validates whether it needs one. Non-empty bodies
  // keep the stock secure parse, prototype-poisoning guards included.
  const defaultJsonParser = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser<string>("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    defaultJsonParser(request, body, done);
  });

  for (const mime of [...ALLOWED_IMAGE_MIMES, "application/octet-stream"]) {
    app.addContentTypeParser(mime, { parseAs: "buffer" }, (_request, body, done) => {
      done(null, body);
    });
  }

  // Browser extension backend (Phase 2): reverse-proxy /mcp/browser to the
  // headed Firefox extension container, intercept browser_handoff /
  // browser_evaluate through the approvals channel, and expose the noVNC
  // live-view / control tunnel behind signed task-scoped tokens.
  let browserHandoff!: BrowserHandoffManager;
  const liveViewTokens = new LiveViewTokenRegistry({
    secret: settings.liveViewSecret ?? undefined,
    isHandoffActive: (taskId) => browserHandoff.isHandoffActive(taskId),
  });
  let vncProxyController: VncProxyController | null = null;
  browserHandoff = new BrowserHandoffManager({
    approvals,
    liveViewTokens,
    store,
    tokens,
    adminToken,
    audit: (entry) => credentials.audit({ kind: "browser_handoff", actor: "system", ...entry }),
    onApprovalCreated: (approval) => {
      void bot?.notifyApproval(approval);
    },
    controlSecret: browserControlSecret,
    controlSecretFile: browserControlSecretFile,
    isExtensionEnabledForTask: (taskId, root) =>
      settings.browserBackend === "extension" ||
      browserBackend === "extension" ||
      Boolean(store.get(root)?.extensions?.includes("browser_extension")) ||
      Boolean(store.get(taskId)?.extensions?.includes("browser_extension")),
    getUpstreamUrl: browserUpstreamUrl,
    onCloseControlSockets: (taskId) => vncProxyController?.closeControlSockets(taskId),
  });
  vncProxyController = registerVncProxy(app, {
    liveViewTokens,
    tokens,
    adminToken,
    getUpstreamUrl: browserUpstreamUrl,
    controlSecret: browserControlSecret,
    controlSecretFile: browserControlSecretFile,
    isHandoffActive: (taskId) => browserHandoff.isHandoffActive(taskId),
  });
  registerBrowserHandoffRoutes(app, {
    manager: browserHandoff,
    approvals,
    tokens,
    adminToken,
    store,
    liveViewTokens,
  });

  // Tools authoring MCP (Phase 3): stateless streamable-HTTP JSON-RPC, scoped
  // to the caller's conversation via the same resolveAuth as the REST API.
  registerToolsMcp(app, { registry, tokens, adminToken, toolCacheRoot, credentials, collections });

  // Files MCP: send_file copies a workspace file into the service-only
  // artifact store and attaches a download link to the calling task.
  registerFilesMcp(app, {
    store,
    tokens,
    adminToken,
    workspaceRoot: workspacesDir(settings),
    artifactsRoot: artifactsDir(settings),
  });

  // MCP credential proxy (Phase 1b): task-token-authenticated loopback route
  // that injects human-bound headers upstream and strips them from responses.
  registerMcpProxy(app, { registry, credentials, tokens, adminToken, collections });

  // Human admin surface (Phase 4): /api/tools is ADMIN-ONLY (task tokens get
  // 401). Approval here is the only path that makes a tool active+global.
  registerToolsApi(app, { registry, tokens, adminToken, toolCacheRoot, credentials, collections });

  // Credential/config admin surface (Phase 1): also ADMIN-ONLY. Binding a
  // secret to a tool version is a human review action; the agent MCP has no
  // binding operation at any scope.
  registerCredentialsApi(app, { credentials, registry, tokens, adminToken, collections });

  // Task-category profile editor (admin-only): full-config read/save/reset
  // plus the selectable tool options (builtins, dynamic tools, collections).
  registerCategoriesApi(app, {
    store: categoriesStore,
    registry,
    collections,
    tokens,
    adminToken,
    credentials,
  });

  // Out-of-band user approval (Phase 2): task-scoped create + long-poll wait,
  // ADMIN-ONLY approve/deny. The builtin `approvals` MCP is the programmatic
  // path; the declarative `requires_approval` gate in the worker registry
  // extension posts to the same REST routes. Telegram/Web-UI notification
  // (Phase 3) plugs into the stores' onCreated hooks.
  registerApprovalsApi(app, {
    approvals,
    tokens,
    adminToken,
    // Verify (never trust) a task caller's "service" summary claim: only a
    // registry-resolved, active, caller-visible manifest with requires_approval
    // may set summary_source: "service".
    registry,
    // New approvals are pushed to Telegram with inline Approve/Deny buttons
    // (Phase 3). A null bot (Telegram disabled) is a no-op.
    onCreated: (approval) => {
      void bot?.notifyApproval(approval);
    },
  });
  registerApprovalsMcp(app, { approvals, tokens, adminToken });

  // Logo/favicon: public static assets (no secrets), so the browser can fetch
  // them without the admin token. Served from templates/ next to the pages.
  const logos = [
    ["loutre-tete.svg", "image/svg+xml"],
    ["loutre-tete.png", "image/png"],
    ["loutre-tete.jpg", "image/jpeg"],
  ] as const;
  for (const [name, type] of logos) {
    app.get(`/${name}`, async (_request, reply) => {
      return reply.type(type).header("cache-control", "public, max-age=86400").send(readTemplateAsset(name));
    });
  }

  // UI routes are admin-only; the token is never injected into the HTML (workers
  // share isidore's network namespace and could harvest it from loopback).
  app.get("/", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return reply.code(401).type("text/plain").send("unauthorised");
    return reply.type("text/html").send(renderTemplate("index.html"));
  });

  app.get("/tasks/:taskId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return reply.code(401).type("text/plain").send("unauthorised");
    return reply.type("text/html").send(renderTemplate("task.html"));
  });

  app.get("/tools", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return reply.code(401).type("text/plain").send("unauthorised");
    return reply.type("text/html").send(renderTemplate("tools.html"));
  });

  app.get("/categories", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return reply.code(401).type("text/plain").send("unauthorised");
    return reply.type("text/html").send(renderTemplate("categories.html"));
  });

  // Telegram webhook: authenticated by the secret token Telegram echoes back,
  // not by ISIDORE_TOKEN, so a reverse proxy can expose just this path.
  app.post("/telegram/webhook", async (request, reply) => {
    if (!bot?.webhookUrl) return reply.code(404).send({ error: "not found" });
    const ok = bot.handleWebhook(request.headers["x-telegram-bot-api-secret-token"], request.body);
    if (!ok) return reply.code(401).send({ error: "unauthorised" });
    return reply.code(200).send({ ok: true });
  });

  app.get("/healthz", async () => ({ ok: true, tasks: store.count() }));

  app.get("/api/auth/whoami", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    if (auth.kind === "admin") return { admin: true };
    return { task_id: auth.scope.taskId, root_id: auth.scope.rootId, origin: auth.scope.origin };
  });

  app.get("/api/info", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    void capabilities.ensureFresh();
    return {
      scheduler: scheduler.enabled,
      model: settings.model,
      default_model: settings.model,
      models: settings.models,
      vision_models: capabilities.visionModels(settings.models),
      max_workers: settings.maxWorkers,
      telegram: Boolean(settings.telegramToken),
      telegram_mode: bot?.mode ?? null,
      optional_extensions: OPTIONAL_EXTENSIONS,
      browser_handoff_enabled: Boolean(browserUpstreamUrl()),
      categories: categoriesSummary(),
      categories_enabled: currentCategories() !== null,
      default_category: currentCategories()?.default_category ?? null,
    };
  });

  app.get("/api/categories", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const config = currentCategories();
    return {
      enabled: config !== null,
      default_category: config?.default_category ?? null,
      categories: categoriesSummary(),
    };
  });

  // Binary image upload (admin-only); sniffs magic bytes and stages into
  // <uploadsRoot>/_staging/<uploadId> before a turn references it.
  app.post(
    "/api/uploads",
    {
      bodyLimit: MAX_UPLOAD_BYTES,
      onRequest: async (request, reply) => {
        const auth = resolveAuth(request, adminToken, tokens);
        if (auth?.kind !== "admin") {
          deny(reply);
          return reply;
        }
      },
    },
    async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        return reply.code(400).send({ error: "expected a binary image body" });
      }
      const query = request.query as { name?: string };
      try {
        const upload = stageUpload(uploadsRoot, request.body, query.name);
        return reply.code(201).send(upload);
      } catch (error) {
        if (error instanceof UploadError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  // Binary file attachment upload (admin-only): ANY non-empty content up to
  // MAX_FILE_BYTES, staged like images but adopted with kind "file" and copied
  // into the task's workspace at spawn. Encapsulated so the catch-all buffer
  // parser (curl users send text/csv, application/vnd..., or no type at all)
  // applies to this route only; the rest of the API keeps its strict parsers.
  await app.register(async (scope) => {
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
      done(null, body);
    });
    scope.post(
      "/api/files",
      {
        bodyLimit: MAX_FILE_BYTES,
        onRequest: async (request, reply) => {
          const auth = resolveAuth(request, adminToken, tokens);
          if (auth?.kind !== "admin") {
            deny(reply);
            return reply;
          }
        },
      },
      async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) {
          return reply.code(400).send({ error: "expected a binary file body" });
        }
        const query = request.query as { name?: string; type?: string };
        try {
          const upload = stageFileUpload(uploadsRoot, request.body, query.name, query.type);
          return reply.code(201).send(upload);
        } catch (error) {
          if (error instanceof UploadError) {
            return reply.code(error.status).send({ error: error.message });
          }
          throw error;
        }
      },
    );
  });

  app.get("/api/tasks", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const query = request.query as { limit?: string; status?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? "100", 10) || 100, 1), 500);
    let tasks = store.list(limit, query.status);
    if (auth.kind === "task") tasks = tasks.filter((task) => rootId(task) === auth.scope.rootId);
    return tasks.map(publicTask);
  });

  app.post("/api/tasks", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") return reply.code(400).send({ error: "expected a JSON object" });
    const prompt = String(body.prompt ?? "").trim();
    if (!prompt) return reply.code(400).send({ error: "prompt is required" });
    if (prompt.length > MAX_PROMPT) {
      return reply.code(413).send({ error: `prompt is longer than ${MAX_PROMPT} characters` });
    }
    const model = body.model ? String(body.model) : null;
    if (model && !modelAllowed(model)) {
      return reply.code(400).send({ error: `model not allowed: ${model}` });
    }
    let requestedExtensions: string[] | null = null;
    if (body.extensions !== undefined && body.extensions !== null) {
      const parsed = parseOptionalExtensions(body.extensions);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      requestedExtensions = parsed.value;
    }
    let uploadIds: string[];
    let fileIds: string[];
    try {
      uploadIds = parseUploadIds(body.uploads);
      fileIds = parseUploadIds(body.files, MAX_FILES_PER_TURN, "files");
      if (fileIds.some((id) => uploadIds.includes(id))) {
        throw new UploadError(400, "duplicate upload id");
      }
    } catch (error) {
      if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    const parsedCategory = validateRequestedCategory(currentCategories(), body.category);
    if (!parsedCategory.ok) return reply.code(400).send({ error: parsedCategory.error });
    const requestedCategory = parsedCategory.value;
    if (auth.kind === "task") {
      // A task can only spawn a follow-up turn of its own conversation; body
      // origin/schedule_id/parent fields are ignored. Body category_source is
      // never accepted: category provenance is assigned by the server. A
      // same-thread followup with no explicit category is left null so the
      // runner's reclassify policy (first-turn/every-turn/every-n-turns) runs
      // against the thread; parent category is only an early vision hint.
      const category = requestedCategory;
      const categorySource: CategorySource | null = requestedCategory ? "user" : null;
      let uploads: Upload[] = [];
      if (uploadIds.length > 0) {
        await capabilities.ensureFresh();
        const visionHint = category ?? conversationCategory(auth.scope.rootId);
        const effectiveModel = model ?? categoryDef(visionHint)?.model ?? settings.model;
        const vision = capabilities.supportsVision(effectiveModel);
        if (vision === false) {
          return reply.code(400).send({ error: `model does not support image inputs: ${effectiveModel}` });
        }
        if (vision === null) {
          return reply.code(503).send({ error: "model vision capabilities unavailable; cannot verify vision support" });
        }
      }
      if (uploadIds.length > 0 || fileIds.length > 0) {
        const existing = store.thread(auth.scope.rootId).flatMap((t) => (Array.isArray(t.uploads) ? t.uploads : []));
        try {
          uploads = adoptUploadBatches(
            uploadsRoot,
            auth.scope.rootId,
            [
              { ids: uploadIds, maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
              { ids: fileIds, maxCount: MAX_FILES_PER_TURN, kind: "file" },
            ],
            existing,
          );
        } catch (error) {
          if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
          throw error;
        }
      }
      const task = runner.create(prompt, {
        parent_id: auth.scope.taskId,
        thread_id: auth.scope.rootId,
        origin: auth.scope.origin,
        model,
        uploads,
        category,
        category_source: categorySource,
        // Body extensions are ignored for task-token follow-ups; the
        // conversation's human-controlled setting is inherited.
        extensions: conversationExtensions(auth.scope.rootId),
      });
      return reply.code(202).send(publicTask(task));
    }
    // Lineage (Phase 3, admin/scheduler path ONLY): conversation_id spawns a
    // child that inherits the parent conversation's tools pinned at spawn.
    // The child is a NEW root with its OWN workspace (parent_id/thread_id
    // stay null); the task-token branch above never reads body.conversation_id.
    let conversationId: string | null = null;
    if (body.conversation_id !== undefined && body.conversation_id !== null && body.conversation_id !== "") {
      conversationId = String(body.conversation_id);
      if (store.thread(conversationId).length === 0) {
        return reply.code(404).send({ error: `unknown conversation: ${conversationId}` });
      }
    }
    let category = requestedCategory;
    let categorySource: CategorySource | null = requestedCategory ? "user" : null;
    if (!category && conversationId !== null) {
      const inherited = conversationCategory(conversationId);
      if (inherited) {
        category = inherited;
        categorySource = "inherited";
      }
    }
    if (uploadIds.length > 0) {
      await capabilities.ensureFresh();
      const effectiveModel = model ?? categoryDef(category)?.model ?? settings.model;
      const vision = capabilities.supportsVision(effectiveModel);
      if (vision === false) {
        return reply.code(400).send({ error: `model does not support image inputs: ${effectiveModel}` });
      }
      if (vision === null) {
        return reply.code(503).send({ error: "model vision capabilities unavailable; cannot verify vision support" });
      }
    }
    const taskId = newId();
    let uploads: Upload[] = [];
    if (uploadIds.length > 0 || fileIds.length > 0) {
      try {
        uploads = adoptUploadBatches(uploadsRoot, taskId, [
          { ids: uploadIds, maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
          { ids: fileIds, maxCount: MAX_FILES_PER_TURN, kind: "file" },
        ]);
      } catch (error) {
        if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
        throw error;
      }
    }
    const task = runner.create(prompt, {
      id: taskId,
      model,
      origin: String(body.origin ?? "web"),
      schedule_id: body.schedule_id ? String(body.schedule_id) : null,
      uploads,
      category,
      category_source: categorySource,
      extensions: requestedExtensions ?? (conversationId !== null ? conversationExtensions(conversationId) : []),
      ...(conversationId !== null
        ? { inherited_from: conversationId, inherited_tools: registry.snapshotConversation(conversationId) }
        : {}),
    });
    return reply.code(202).send(publicTask(task));
  });

  app.get("/api/tasks/:taskId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const task = store.get((request.params as { taskId: string }).taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    return publicTask(task);
  });

  // Raw Pi JSONL, including untruncated tool arguments/replies and embedded
  // subagent transcripts. Admin-only because raw tool payloads may contain
  // sensitive data that is not intended for task-token callers.
  app.get("/api/tasks/:taskId/transcript", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return deny(reply);
    const task = store.get((request.params as { taskId: string }).taskId);
    if (!task) return notFound(reply);
    const root = rootId(task);
    const path = findConversationTranscript(workspacesDir(settings), root);
    if (!path) return notFound(reply);
    return reply
      .header("Content-Type", "application/x-ndjson; charset=utf-8")
      .header("Content-Disposition", contentDisposition(`${root}.jsonl`))
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, no-store")
      .send(createReadStream(path));
  });

  // Download one artifact published with send_file. Auth is the same as the
  // rest of the API; the task token scope keeps conversations isolated. The
  // response is always an attachment with nosniff, so agent-authored HTML/SVG
  // can never execute in the UI's origin.
  app.get("/api/tasks/:taskId/artifacts/:artifactId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const { taskId, artifactId } = request.params as { taskId: string; artifactId: string };
    const task = store.get(taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const artifact = artifacts.find((entry) => entry.id === artifactId);
    if (!artifact) return notFound(reply);
    const path = artifactPath(artifactsDir(settings), rootId(task), artifact.id);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return notFound(reply);
    }
    return reply
      .header("Content-Type", artifact.content_type || "application/octet-stream")
      .header("Content-Length", String(size))
      .header("Content-Disposition", contentDisposition(artifact.name))
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, max-age=3600")
      .send(createReadStream(path));
  });

  // Serve one user-uploaded image or file attachment for a task turn. Auth and
  // headers mirror the artifact route (conversation-scoped, nosniff,
  // attachment, private cache).
  app.get("/api/tasks/:taskId/uploads/:uploadId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const { taskId, uploadId } = request.params as { taskId: string; uploadId: string };
    const task = store.get(taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    const uploads = Array.isArray(task.uploads) ? task.uploads : [];
    const upload = uploads.find((entry) => entry.id === uploadId);
    if (!upload) return notFound(reply);
    const path = uploadPath(uploadsRoot, rootId(task), upload.id);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return notFound(reply);
    }
    return reply
      .header("Content-Type", upload.content_type || "application/octet-stream")
      .header("Content-Length", String(size))
      .header("Content-Disposition", contentDisposition(upload.name))
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, max-age=3600")
      .send(createReadStream(path));
  });

  app.delete("/api/tasks/:taskId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const task = store.get((request.params as { taskId: string }).taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    const turns = store.thread(rootId(task));
    if (turns.some((turn) => !isDone(turn))) {
      return reply.code(409).send({ error: "cannot delete a conversation while a turn is running" });
    }
    const root = rootId(task);
    for (const turn of turns) store.remove(turn.id);
    rmSync(join(workspacesDir(settings), root), { recursive: true, force: true });
    try {
      removeConversationArtifacts(artifactsDir(settings), root);
    } catch (error) {
      console.error(`isidore: artifact cleanup for ${root} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      removeConversationUploads(uploadsRoot, root);
    } catch (error) {
      console.error(`isidore: upload cleanup for ${root} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Cascade the conversation's tools: registry records (indexes + version
    // dirs) and its read-only tool-cache copies. Children may hold PINNED
    // cache copies of this conversation's tools under their own roots, so
    // sweep every removed tool across ALL roots (same as tools-mcp
    // tool_remove). Cleanup failures are logged but must never fail the
    // delete itself.
    try {
      const removed = registry.removeConversation(root);
      for (const id of removed) {
        removeToolCacheCopies(toolCacheRoot, id);
        // Garbage-collect orphaned credential bindings alongside the removed
        // tool records (tool-plan §1.2.2). A binding for a deleted tool keeps
        // its credential pinned for no one; the human grant is dead.
        const binding = credentials.getBinding(id);
        if (binding) {
          credentials.deleteBinding(id);
          credentials.audit({
            kind: "binding_delete",
            actor: "system",
            tool_id: id,
            tool_version: binding.version,
            source_sha256: binding.source_sha256,
            credential_keys: Object.values(binding.env),
            note: "conversation delete garbage collection",
          });
        }
      }
    } catch (error) {
      console.error(`isidore: tool registry cleanup for ${root} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Cascade the conversation's collections and garbage-collect their
    // credential bindings: a grant to a deleted collection is dead.
    try {
      const removedCollections = collections.removeConversation(root);
      for (const collectionId of removedCollections) {
        const binding = credentials.getCollectionBinding(collectionId);
        if (binding) {
          credentials.deleteCollectionBinding(collectionId);
          credentials.audit({
            kind: "binding_delete",
            actor: "system",
            collection_id: collectionId,
            collection_revision: binding.revision,
            credential_keys: Object.values(binding.env),
            note: "conversation delete garbage collection",
          });
        }
      }
    } catch (error) {
      console.error(`isidore: collection registry cleanup for ${root} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      rmSync(join(toolCacheRoot, root), { recursive: true, force: true });
    } catch (error) {
      console.error(`isidore: tool-cache cleanup for ${root} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return reply.code(204).send();
  });

  app.get("/api/tasks/:taskId/thread", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const task = store.get((request.params as { taskId: string }).taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    const root = rootId(task);
    const turns = store.thread(root);
    const transcript = findConversationTranscript(workspacesDir(settings), root);
    const usage = transcript ? readConversationUsage(transcript) : emptyConversationUsage();
    return {
      id: root,
      running: turns.some((turn) => !isDone(turn)),
      turns: turns.map(publicTask),
      usage,
    };
  });

  // Optional built-in extensions are scoped to ONE task/conversation, never
  // process-global. The root task's `extensions` list is the conversation
  // setting inherited by future turns; reads allow the conversation's own task
  // token, mutations are admin-only (the human web UI).
  app.get("/api/tasks/:taskId/extensions", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const task = store.get((request.params as { taskId: string }).taskId);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    return { extensions: optionalExtensionStates(conversationExtensions(rootId(task))) };
  });

  const toggleTaskExtension = (request: FastifyRequest, reply: FastifyReply, enabled: boolean) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (auth?.kind !== "admin") return deny(reply);
    const { taskId, name } = request.params as { taskId: string; name: string };
    const task = store.get(taskId);
    if (!task) return notFound(reply);
    if (!isOptionalExtensionName(name)) return reply.code(404).send({ error: `unknown optional extension: ${name}` });
    const root = rootId(task);
    const rootTask = store.get(root);
    if (!rootTask) return notFound(reply);
    const current = conversationExtensions(root);
    if (current.includes(name) === enabled) {
      return reply.code(409).send({ error: `extension ${name} is already ${enabled ? "enabled" : "disabled"} for this conversation` });
    }
    const extensions = setConversationExtension(root, name, enabled);
    const extension = optionalExtensionStates(extensions).find((entry) => entry.name === name);
    return { extension, extensions: optionalExtensionStates(extensions) };
  };

  app.post("/api/tasks/:taskId/extensions/:name/enable", async (request, reply) =>
    toggleTaskExtension(request, reply, true),
  );
  app.post("/api/tasks/:taskId/extensions/:name/disable", async (request, reply) =>
    toggleTaskExtension(request, reply, false),
  );

  app.post("/api/tasks/:taskId/followup", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const parent = store.get((request.params as { taskId: string }).taskId);
    if (!parent) return notFound(reply);
    if (auth.kind === "task" && rootId(parent) !== auth.scope.rootId) return notFound(reply);
    if (!isDone(parent)) return reply.code(409).send({ error: "the previous turn is still running" });
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") return reply.code(400).send({ error: "expected a JSON object" });
    const prompt = String(body.prompt ?? "").trim();
    if (!prompt) return reply.code(400).send({ error: "prompt is required" });
    if (prompt.length > MAX_PROMPT) {
      return reply.code(413).send({ error: `prompt is longer than ${MAX_PROMPT} characters` });
    }
    let model = body.model ?? parent.model;
    if (model && !modelAllowed(String(model))) {
      if (body.model) return reply.code(400).send({ error: `model not allowed: ${String(model)}` });
      // An inherited model that is no longer whitelisted falls back to the default.
      model = null;
    }
    const chosenModel = model ? String(model) : null;
    let requestedExtensions: string[] | null = null;
    if (body.extensions !== undefined && body.extensions !== null) {
      const parsed = parseOptionalExtensions(body.extensions);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      requestedExtensions = parsed.value;
    }
    const parsedCategory = validateRequestedCategory(currentCategories(), body.category);
    if (!parsedCategory.ok) return reply.code(400).send({ error: parsedCategory.error });
    const root = rootId(parent);
    // Same-thread followup: no explicit category stays null so the runner's
    // reclassify policy runs; parent/root category is only an early vision hint.
    const category: string | null = parsedCategory.value;
    const categorySource: CategorySource | null = category ? "user" : null;
    let uploadIds: string[];
    let fileIds: string[];
    try {
      uploadIds = parseUploadIds(body.uploads);
      fileIds = parseUploadIds(body.files, MAX_FILES_PER_TURN, "files");
      if (fileIds.some((id) => uploadIds.includes(id))) {
        throw new UploadError(400, "duplicate upload id");
      }
    } catch (error) {
      if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    let uploads: Upload[] = [];
    if (uploadIds.length > 0 || fileIds.length > 0) {
      if (uploadIds.length > 0) {
        await capabilities.ensureFresh();
        const visionHint = category ?? parent.category ?? store.get(root)?.category ?? null;
        const effectiveModel = chosenModel ?? categoryDef(visionHint)?.model ?? settings.model;
        const vision = capabilities.supportsVision(effectiveModel);
        if (vision === false) {
          return reply.code(400).send({ error: `model does not support image inputs: ${effectiveModel}` });
        }
        if (vision === null) {
          return reply.code(503).send({ error: "model vision capabilities unavailable; cannot verify vision support" });
        }
      }
      const existing = store.thread(rootId(parent)).flatMap((t) => (Array.isArray(t.uploads) ? t.uploads : []));
      try {
        uploads = adoptUploadBatches(
          uploadsRoot,
          rootId(parent),
          [
            { ids: uploadIds, maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
            { ids: fileIds, maxCount: MAX_FILES_PER_TURN, kind: "file" },
          ],
          existing,
        );
      } catch (error) {
        if (error instanceof UploadError) return reply.code(error.status).send({ error: error.message });
        throw error;
      }
    }
    const task = runner.create(prompt, {
      parent_id: parent.id,
      thread_id: root,
      model: chosenModel,
      origin: parent.origin,
      uploads,
      category,
      category_source: categorySource,
      // Task tokens ignore body extensions; admins may override per turn,
      // otherwise the conversation's root setting is inherited.
      extensions:
        auth.kind === "admin" && requestedExtensions !== null ? requestedExtensions : conversationExtensions(root),
    });
    return reply.code(202).send(publicTask(task));
  });

  app.post("/api/tasks/:taskId/cancel", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const id = (request.params as { taskId: string }).taskId;
    const task = store.get(id);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    if (runner.cancel(id)) return { cancelled: id };
    return reply.code(409).send({ error: `task is already ${task.status}` });
  });

  // Graceful stop (issue #36): abort the agent loop, keep partial output and
  // the session, end the turn cancelled. Hard kill stays available as cancel.
  app.post("/api/tasks/:taskId/interrupt", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    const id = (request.params as { taskId: string }).taskId;
    const task = store.get(id);
    if (!task) return notFound(reply);
    if (auth.kind === "task" && rootId(task) !== auth.scope.rootId) return notFound(reply);
    if (runner.interrupt(id)) return { interrupted: id };
    return reply.code(409).send({ error: `task is not running (${task.status})` });
  });

  app.get("/api/schedules", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    if (!scheduler.enabled) return reply.code(503).send({ error: "scheduler is not configured" });
    const conversationId = auth.kind === "task" ? auth.scope.rootId : null;
    try {
      return { schedules: await scheduler.list(conversationId) };
    } catch (error) {
      return reply.code(502).send({ error: String(error) });
    }
  });

  app.post("/api/schedules", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    if (!scheduler.enabled) return reply.code(503).send({ error: "scheduler is not configured" });
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") return reply.code(400).send({ error: "expected a JSON object" });
    const prompt = String(body.prompt ?? "").trim();
    if (!prompt) return reply.code(400).send({ error: "prompt is required" });
    const model = body.model ? String(body.model) : null;
    if (model && !modelAllowed(model)) {
      return reply.code(400).send({ error: `model not allowed: ${model}` });
    }
    const parsedCategory = validateRequestedCategory(currentCategories(), body.category);
    if (!parsedCategory.ok) return reply.code(400).send({ error: parsedCategory.error });
    const conversationId = auth.kind === "task" ? auth.scope.rootId : null;
    // A task-created schedule reports its results back to the task's origin
    // (e.g. a Telegram chat), just like the MCP schedule_task path. The origin
    // comes from the validated task scope, never the request body; the
    // scheduler only honors telegram: values.
    const replyTo = auth.kind === "task" ? auth.scope.origin : null;
    try {
      const schedule = await scheduler.create(
        prompt,
        {
          at: body.at ? String(body.at) : null,
          every: (body.every as string | number | undefined) ?? null,
          model,
          reply_to: replyTo,
          category: parsedCategory.value,
        },
        conversationId,
      );
      return reply.code(201).send(schedule);
    } catch (error) {
      return reply.code(502).send({ error: String(error) });
    }
  });

  app.delete("/api/schedules/:scheduleId", async (request, reply) => {
    const auth = resolveAuth(request, adminToken, tokens);
    if (!auth) return deny(reply);
    if (!scheduler.enabled) return reply.code(503).send({ error: "scheduler is not configured" });
    const conversationId = auth.kind === "task" ? auth.scope.rootId : null;
    try {
      await scheduler.cancel((request.params as { scheduleId: string }).scheduleId, conversationId);
      return reply.code(204).send();
    } catch (error) {
      return reply.code(502).send({ error: String(error) });
    }
  });

  app.addHook("onClose", async () => {
    if (!options.capabilities) capabilities.close();
    await bot?.stop();
    await runner.close();
    await scheduler.close();
  });

  return { app, tokens, capabilities };
}
