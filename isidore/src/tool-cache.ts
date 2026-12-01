/**
 * Per-conversation read-only tool cache: <toolCacheRoot>/<rootId>/<id>/<v>/.
 *
 * Shared by the runner (staging at spawn, Phase 2) and the tools authoring
 * MCP (staging at create/update so a freshly authored command tool is live in
 * the SAME turn, Phase 3). Workers never read /state/tools — only these
 * service-written copies, granted read+execute (--rx) by the Landlock launcher.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ResolvedTool, ToolRegistry } from "./tools.ts";

/**
 * Name of the service-written GIT_ASKPASS helper placed in every bound command
 * tool's cache copy. The cache is mounted `--rx`, so the file is executable but
 * tamper-resistant to the task, and git never needs the credential embedded in
 * a URL (which would be persisted into `.git/config`).
 */
export const ASKPASS_HELPER_NAME = "isidore-askpass";

/**
 * Static helper content. Git invokes this with a prompt argument ($1): answer
 * username prompts with a NON-secret placeholder so the token never lands in
 * the HTTP Basic username (or a `Password for 'https://<user>@...'` error),
 * and answer password/passphrase/token prompts with the bound secret the
 * service exported for this command child. Set together with
 * `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1` and
 * `GIT_CONFIG_GLOBAL=/dev/null`, so git neither falls back to a terminal
 * prompt nor loads the agent-writable workspace's `.gitconfig` and never
 * persists the value into the credential store or `.git/config`.
 */
const ASKPASS_HELPER = [
  "#!/bin/sh",
  "# isidore credential-safe GIT_ASKPASS helper (service-written, read-only).",
  "# $1 is the prompt: answer username prompts with a non-secret placeholder,",
  "# everything else (password/passphrase/token) with the bound secret.",
  "# GIT_TERMINAL_PROMPT=0, GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null",
  "# (set by the service alongside GIT_ASKPASS) stop git persisting it into",
  "# .git/config. See docs/briefs/tool-plan.md section 1.3.1.",
  'case "$1" in',
  "  *[Uu]sername*) printf '%s\\n' \"${ISIDORE_ASKPASS_USERNAME:-x-access-token}\" ;;",
  "  *) printf '%s\\n' \"${ISIDORE_ASKPASS_SECRET:-}\" ;;",
  "esac",
  "",
].join("\n");

/**
 * Idempotently write the executable askpass helper into a cache version dir.
 * Enforces the service-owned content + 0o755 even when a file already exists,
 * so a pre-existing/legacy tool-supplied `isidore-askpass` cannot silently
 * suppress or override the helper (authoring also reserves the name).
 */
export function ensureAskpassHelper(cachePath: string): void {
  const dest = join(cachePath, ASKPASS_HELPER_NAME);
  let current: string | null = null;
  try {
    current = readFileSync(dest, "utf8");
  } catch {
    // missing or unreadable: (re)write below
  }
  if (current === ASKPASS_HELPER) {
    chmodSync(dest, 0o755);
    return;
  }
  writeFileSync(dest, ASKPASS_HELPER, { mode: 0o755 });
  chmodSync(dest, 0o755);
}

/**
 * Every on-the-wire form a bound secret can take in tool output. A token in a
 * URL query or an `Authorization` header is percent-encoded or base64-encoded
 * and would not match the raw value, so redaction and the workspace scan both
 * cover all three. Also covers common HTTP Basic forms (`base64("user:secret")`)
 * for the service's default username and the empty/secret usernames; an
 * arbitrary username is handled by decoding in `textCarriesSecret`/
 * `redactBasicAuth`. Order: longest first, so a variant that contains the raw
 * value never leaves a fragment behind.
 */
export function secretVariants(value: string): string[] {
  if (value.length === 0) return [];
  const variants = new Set<string>([value]);
  try {
    variants.add(encodeURIComponent(value));
  } catch {
    // lone surrogate: skip the encoded form
  }
  variants.add(Buffer.from(value, "utf8").toString("base64"));
  for (const user of ["", "x-access-token", value]) {
    variants.add(Buffer.from(`${user}:${value}`, "utf8").toString("base64"));
  }
  return [...variants].filter((variant) => variant.length > 0).sort((a, b) => b.length - a.length);
}

/** Matches an HTTP Basic credential: `Basic <base64(user:password)>`. */
function basicAuthValues(text: string): string[] {
  const values: string[] = [];
  const re = /Basic[ \t]+([A-Za-z0-9+/=]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) values.push(match[1]);
  return values;
}

/** True when a Basic credential's decoded `user:password` carries a secret. */
function basicAuthCarriesSecret(encoded: string, secrets: string[]): boolean {
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return false;
  }
  return secrets.some((secret) => secret.length > 0 && decoded.includes(secret));
}

/**
 * True when `text` carries any secret in raw, percent-encoded, base64 or HTTP
 * Basic form. Basic credentials are decoded (not substring-matched) because
 * Base64 alignment makes `base64("user:secret")` un-matchable for an arbitrary
 * username length.
 */
export function textCarriesSecret(text: string, secrets: string[]): boolean {
  for (const secret of secrets) {
    for (const variant of secretVariants(secret)) {
      if (text.includes(variant)) return true;
    }
  }
  return basicAuthValues(text).some((encoded) => basicAuthCarriesSecret(encoded, secrets));
}

/** Replace every HTTP Basic credential that carries a bound secret. */
export function redactBasicAuth(text: string, secrets: string[]): string {
  return text.replace(/Basic[ \t]+([A-Za-z0-9+/=]+)/gi, (match, encoded: string) =>
    basicAuthCarriesSecret(encoded, secrets) ? "[REDACTED]" : match,
  );
}

/** Bounds for the post-run workspace scan (all overridable for tests). */
export interface WorkspaceScanLimits {
  /** Files larger than this are skipped (default 1 MiB). */
  maxFileBytes?: number;
  /** Stop after scanning this many bytes in total (default 8 MiB). */
  maxTotalBytes?: number;
  /** Stop after scanning this many text files (default 2000). */
  maxFiles?: number;
  /** Stop after skipping this many binary/oversized entries (default 10000). */
  maxSkippedFiles?: number;
}

const SCAN_DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const SCAN_DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const SCAN_DEFAULT_MAX_FILES = 2000;
const SCAN_DEFAULT_MAX_SKIPPED_FILES = 10000;

/**
 * Directories that must not be walked: Pi agent runtime + session JSONL and
 * git object/pack stores. `.git/config` itself IS scanned (that is exactly
 * where a credentialed clone persists the token), but `.git/objects` cannot
 * contain a text leak and would otherwise exhaust the scan budget.
 */
function skipScanDir(entryName: string, entryRel: string): boolean {
  if (entryName === ".pi" || entryName === "sessions") return true;
  return entryRel === ".git/objects" || entryRel.endsWith("/.git/objects");
}

/**
 * Bounded post-run scan of `cwd` for bound secret values (raw, percent-encoded
 * and base64 forms). Returns the relative paths of files that contain a secret.
 * Skips files larger than `maxFileBytes`, binary files (NUL in the first 8 KiB),
 * and stops at `maxTotalBytes` / `maxFiles`. Detection only: this never cleans
 * up, because a leaked secret must be rotated, not silently hidden.
 */
export function scanWorkspaceForSecrets(cwd: string, secrets: string[], limits: WorkspaceScanLimits = {}): string[] {
  const variants = [...new Set(secrets.flatMap((secret) => secretVariants(secret)))];
  if (variants.length === 0) return [];
  const maxFileBytes = limits.maxFileBytes ?? SCAN_DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? SCAN_DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = limits.maxFiles ?? SCAN_DEFAULT_MAX_FILES;
  const maxSkippedFiles = limits.maxSkippedFiles ?? SCAN_DEFAULT_MAX_SKIPPED_FILES;
  const hits: string[] = [];
  let totalBytes = 0;
  let files = 0;
  let skipped = 0;

  const walk = (dir: string, rel: string): void => {
    if (files >= maxFiles || totalBytes >= maxTotalBytes || skipped >= maxSkippedFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable dir: skip
    }
    // Deterministic order with regular files BEFORE subdirectories, so a deep
    // tree (or a huge directory) cannot starve sibling config/leaked files.
    entries.sort((a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      if (aDir !== bDir) return aDir ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (files >= maxFiles || totalBytes >= maxTotalBytes || skipped >= maxSkippedFiles) return;
      const path = join(dir, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // .git IS scanned (`.git/config` persists a credentialed clone); only
        // its object/pack store plus the Pi runtime/session dirs are skipped.
        if (!skipScanDir(entry.name, entryRel)) walk(path, entryRel);
        continue;
      }
      if (!entry.isFile()) continue;
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        continue;
      }
      // Zero/oversized entries are skipped WITHOUT charging the text budget, so
      // a workspace full of binaries cannot exhaust the scan before a leaked
      // text file (or .git/config) is inspected.
      if (size === 0 || size > maxFileBytes) {
        skipped++;
        continue;
      }
      let data: Buffer;
      try {
        data = readFileSync(path);
      } catch {
        continue;
      }
      if (data.subarray(0, 8192).includes(0)) {
        skipped++; // binary: does not consume the text budget
        continue;
      }
      files++;
      totalBytes += data.byteLength;
      const text = data.toString("utf8");
      if (textCarriesSecret(text, secrets)) {
        hits.push(relative(cwd, path) || entry.name);
      }
    }
  };

  walk(cwd, "");
  return hits;
}

/**
 * Copy command/extension sources from the service-only registry into the
 * per-conversation read-only tool-cache. Only if absent — versions are
 * immutable, so an existing copy is never rewritten (staging dir + rename,
 * same pattern as the registry itself). Sets ResolvedTool.cachePath. Files
 * are chmod'd executable; the Landlock cache rule is --rx (read + execute,
 * no write), so a cached shebang script can be exec'd directly as argv[0]
 * while the copies stay tamper-resistant.
 */
export function stageToolCache(
  registry: ToolRegistry | null,
  toolCacheRoot: string,
  rootId: string,
  resolved: ResolvedTool[],
  /** Tool ids with a live credential binding: their cache copy gets the askpass helper. */
  boundToolIds: ReadonlySet<string> = new Set(),
): void {
  for (const tool of resolved) {
    const manifest = tool.manifest;
    if (manifest.kind !== "command" && manifest.kind !== "extension") continue;
    if (manifest.id.startsWith("builtin:")) continue; // builtins carry no sources
    const dest = join(toolCacheRoot, rootId, manifest.id, String(manifest.version));
    tool.cachePath = dest;
    if (!existsSync(dest)) {
      const parent = dirname(dest);
      mkdirSync(parent, { recursive: true });
      const stage = join(parent, `.tmp-${randomBytes(6).toString("hex")}`);
      mkdirSync(stage, { recursive: true });
      try {
        const source = registry?.filesDir(manifest.id, manifest.version);
        if (source && existsSync(source)) {
          cpSync(source, stage, { recursive: true });
          for (const entry of readdirSync(stage, { recursive: true, withFileTypes: true })) {
            if (entry.isFile()) chmodSync(join(entry.parentPath ?? stage, entry.name), 0o755);
          }
        }
        renameSync(stage, dest);
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        // A concurrent spawn may have won the race; an existing copy is fine.
        if (!existsSync(dest)) throw error;
      }
    }
    // Bound command tools get the service-written GIT_ASKPASS helper next to
    // their sources. Service-side (the worker's cache mount is --rx, no write),
    // idempotent, and it enforces the service content over any tool-supplied
    // file at that path (authoring also reserves the name).
    if (manifest.kind === "command" && boundToolIds.has(manifest.id) && existsSync(dest)) {
      ensureAskpassHelper(dest);
    }
    // Removal/disable race: the tool may have been removed or disabled
    // between resolveFor and staging. Re-check the live index and drop the
    // copy (best-effort) when it is gone or no longer active, so a removed
    // tool cannot stay executable. A tiny window remains between this check
    // and the worker's exec — accepted; removeToolCacheCopies sweeps again on
    // remove, and the next spawn re-resolves without the tool.
    if (registry) {
      const index = registry.getIndex(manifest.id);
      if (!index || index.status !== "active") {
        try {
          rmSync(dest, { recursive: true, force: true });
        } catch {
          // best-effort cleanup only
        }
        tool.cachePath = null;
      }
    }
  }
}

/**
 * Remove every cache copy of a tool across ALL conversations (a removed tool
 * must not stay executable anywhere). Version dirs are immutable, so removing
 * the whole <id> dir per conversation is safe. Missing dirs are ignored.
 */
export function removeToolCacheCopies(toolCacheRoot: string, id: string): void {
  let conversations: string[];
  try {
    conversations = readdirSync(toolCacheRoot);
  } catch {
    return; // no cache root yet
  }
  for (const conversation of conversations) {
    rmSync(join(toolCacheRoot, conversation, id), { recursive: true, force: true });
  }
}
