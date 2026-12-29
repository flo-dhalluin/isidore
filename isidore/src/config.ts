import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadCategories, type CategoriesConfig } from "./categories.ts";
import { DEFAULT_MODEL, MODEL_WHITELIST } from "./models.ts";

export interface Settings {
  stateDir: string;
  host: string;
  port: number;
  /** Always set by loadSettings (generated when ISIDORE_TOKEN is unset); null only for programmatic/test callers, which createApp backs up with a generated token. */
  token: string | null;
  /** Default model passed to the worker when a task does not choose one. */
  model: string | null;
  /** Built-in allowed models (MODEL_WHITELIST); empty means no whitelist. */
  models: string[];
  workerScript: string;
  workerBin: string;
  piMode: "print" | "json";
  maxWorkers: number;
  timeout: number | null;
  maxOutput: number;
  schedulerUrl: string | null;
  schedulerToken: string | null;
  /** File holding the scheduler admin token, read per-request when schedulerToken is unset (compose: scheduler-auth volume). */
  schedulerTokenFile: string | null;
  telegramToken: string | null;
  telegramChats: Set<string>;
  telegramWebhookUrl: string | null;
  telegramWebhookSecret: string | null;
  /** Landlock launcher binary; null/missing => fail closed (unless unsafeNoSandbox). */
  sandboxBin: string | null;
  /** ISIDORE_UNSAFE_NO_SANDBOX=1: run workers without the launcher (logged loudly). */
  unsafeNoSandbox: boolean;
  /** ISIDORE_TOOLS_URL: the tools authoring MCP endpoint workers connect to (builtin:tools). */
  toolsUrl: string | null;
  /** Path to the bundled/env categories config (the profile editor's reset target); null => no bundled config. */
  categoriesFile?: string | null;
  /** Parsed/validated category definitions; null => categories feature off. */
  categories?: CategoriesConfig | null;
  /** Browser MCP backend: legacy headless Selenium or headed Firefox extension. */
  browserBackend?: "selenium" | "extension";
  /** Upstream URL for the extension browser MCP (its /mcp endpoint). */
  browserExtUrl?: string | null;
  /** Shared secret between isidore and the browser-extension control/VNC endpoints. */
  browserControlSecret?: string | null;
  /** File holding the shared control secret (read dynamically per request; compose shared volume). */
  browserControlSecretFile?: string | null;
  /** HMAC secret for short-lived browser live-view tokens; generated when unset. */
  liveViewSecret?: string | null;
}

function envInt(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(name: string, fallback: number | null): number | null {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** A secret from `NAME`, or else from the file named by `NAME_FILE` (compose secret). */
function envSecret(name: string): string | null {
  const value = process.env[name];
  if (value) return value;
  const file = process.env[`${name}_FILE`];
  if (!file) return null;
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** A fresh admin token: 64-char lowercase hex. */
export function generateAdminToken(): string {
  return randomBytes(32).toString("hex");
}

export const adminTokenPath = (stateDir: string): string => join(stateDir, "shared", "admin-token");

/**
 * Persist the effective admin token to `<stateDir>/shared/admin-token` (0600).
 * The scheduler reads this file (SCHEDULER_ISIDORE_TOKEN_FILE) to authenticate
 * to isidore when no token is shared via the environment. Kept separate from
 * loadSettings so pure/test paths that build Settings directly do no disk I/O.
 */
export function writeAdminToken(stateDir: string, token: string): string {
  const path = adminTokenPath(stateDir);
  mkdirSync(join(stateDir, "shared"), { recursive: true });
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * Default categories.json, resolved from src/ or dist/ to isidore/config/ (also
 * /opt/isidore/config/ in Docker), with a fallback to the repo root config/.
 */
function defaultCategoriesFile(): string | null {
  const candidates = [
    resolve(import.meta.dirname, "..", "config", "categories.json"),
    resolve(import.meta.dirname, "..", "..", "config", "categories.json"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function loadSettings(): Settings {
  const stateDir = process.env.ISIDORE_STATE ?? "/state";
  // In dev the service runs from TypeScript sources (Node type stripping), so
  // the default worker is the .ts file; the compiled build uses .js.
  const workerFile = import.meta.url.endsWith(".ts") ? "worker.ts" : "worker.js";
  const envToken = process.env.ISIDORE_TOKEN || null;
  const token = envToken ?? generateAdminToken();
  // The whitelist is built in (src/models.ts), never read from the environment.
  const models = [...MODEL_WHITELIST];
  // ISIDORE_MODEL may pick the default, but only from the built-in whitelist.
  const requestedModel = process.env.ISIDORE_MODEL || null;
  const model = requestedModel && models.includes(requestedModel) ? requestedModel : DEFAULT_MODEL;
  if (requestedModel && !models.includes(requestedModel)) {
    console.error(
      `isidore: ISIDORE_MODEL=${requestedModel} is not in the built-in model whitelist; using ${DEFAULT_MODEL}`,
    );
  }
  // Categories are opt-in via config. An explicit ISIDORE_CATEGORIES_FILE must
  // exist and validate (fail fast); otherwise use the repo default if present.
  // The web-UI override (<stateDir>/categories.json) is layered on top by
  // CategoriesStore in createApp, so this stays the bundled reset target.
  const envCategoriesFile = process.env.ISIDORE_CATEGORIES_FILE || null;
  let categoriesFile: string | null = null;
  let categories: CategoriesConfig | null = null;
  if (envCategoriesFile) {
    categoriesFile = envCategoriesFile;
    categories = loadCategories(envCategoriesFile);
  } else {
    const fallback = defaultCategoriesFile();
    if (fallback) {
      categoriesFile = fallback;
      categories = loadCategories(fallback);
    }
  }
  if (categories && categoriesFile) {
    console.error(
      `isidore: categories loaded from ${categoriesFile} (${categories.categories.length} categories, default ${categories.default_category})`,
    );
  } else {
    console.error(
      "isidore: categories disabled (no categories config found; set ISIDORE_CATEGORIES_FILE to enable)",
    );
  }
  const browserBackend = process.env.PI_SANDBOX_BROWSER_BACKEND === "extension" ? "extension" : "selenium";
  const browserExtUrl =
    process.env.PI_SANDBOX_BROWSER_EXT_URL ||
    (browserBackend === "extension" ? process.env.PI_SANDBOX_BROWSER_URL || null : null);
  const browserControlSecret =
    process.env.ISIDORE_BROWSER_CONTROL_SECRET || process.env.BROWSER_CONTROL_SECRET || null;
  const browserControlSecretFile = process.env.ISIDORE_BROWSER_CONTROL_SECRET_FILE || null;
  const settings: Settings = {
    stateDir,
    host: process.env.ISIDORE_HOST ?? "0.0.0.0",
    port: envInt("ISIDORE_PORT", 8920),
    token,
    model,
    models,
    workerScript: process.env.ISIDORE_WORKER_SCRIPT ?? join(import.meta.dirname, workerFile),
    workerBin: process.env.ISIDORE_WORKER_BIN ?? process.execPath,
    piMode: process.env.ISIDORE_PI_MODE === "json" ? "json" : "print",
    maxWorkers: Math.max(1, envInt("ISIDORE_MAX_WORKERS", 2)),
    timeout: envFloat("ISIDORE_TASK_TIMEOUT", null),
    maxOutput: envInt("ISIDORE_MAX_OUTPUT", 200_000),
    schedulerUrl: process.env.ISIDORE_SCHEDULER_URL || null,
    schedulerToken: process.env.ISIDORE_SCHEDULER_TOKEN || null,
    schedulerTokenFile: process.env.ISIDORE_SCHEDULER_TOKEN_FILE ?? "/state/scheduler-shared/scheduler-token",
    telegramToken: envSecret("ISIDORE_TELEGRAM_TOKEN"),
    telegramChats: new Set(
      (process.env.ISIDORE_TELEGRAM_CHATS ?? "")
        .split(",")
        .map((chat) => chat.trim())
        .filter(Boolean),
    ),
    telegramWebhookUrl: process.env.ISIDORE_TELEGRAM_WEBHOOK_URL || null,
    telegramWebhookSecret: envSecret("ISIDORE_TELEGRAM_WEBHOOK_SECRET"),
    sandboxBin: process.env.ISIDORE_SANDBOX_BIN ?? "/usr/local/bin/isidore-sandbox",
    unsafeNoSandbox: process.env.ISIDORE_UNSAFE_NO_SANDBOX === "1",
    toolsUrl: process.env.ISIDORE_TOOLS_URL || null,
    categoriesFile,
    categories,
    browserBackend,
    browserExtUrl,
    browserControlSecret,
    browserControlSecretFile,
    liveViewSecret: envSecret("ISIDORE_LIVE_VIEW_SECRET") || null,
  };
  // Always publish the effective token (env-provided or generated) so the
  // scheduler can read it from the shared volume.
  const path = writeAdminToken(stateDir, token);
  if (!envToken) {
    // Loud, out-of-band retrieval: the token is NOT injected into the loopback
    // UI (workers share isidore's network namespace and could harvest it).
    console.error("======================================================================");
    console.error("isidore: ISIDORE_TOKEN was unset — generated a new admin token.");
    console.error(`isidore: admin token: ${token}`);
    console.error(`isidore: also written to ${path} (mode 0600).`);
    console.error(`isidore: open the UI at http://127.0.0.1:${settings.port}/?token=${token}`);
    console.error("======================================================================");
  }
  return settings;
}

export const tasksDir = (settings: Settings): string => join(settings.stateDir, "tasks");
/** Writable web-UI override for the categories config (profile editor). */
export const categoriesOverridePath = (settings: Pick<Settings, "stateDir">): string =>
  join(settings.stateDir, "categories.json");
export const workspacesDir = (settings: Settings): string => join(settings.stateDir, "workspaces");
export const toolsDir = (settings: Settings): string => join(settings.stateDir, "tools");
export const toolCacheDir = (settings: Settings): string => join(settings.stateDir, "tool-cache");
export const artifactsDir = (settings: Settings): string => join(settings.stateDir, "artifacts");
export const uploadsDir = (settings: Settings): string => join(settings.stateDir, "uploads");
