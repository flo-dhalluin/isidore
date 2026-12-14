/**
 * Service-only store for user-uploaded images and workspace files ("uploads").
 *
 * Mirrors src/artifacts.ts:
 *   <uploadsRoot>/_staging/<uploadId>        staged binary (pre-task)
 *   <uploadsRoot>/_staging/<uploadId>.json   staged Upload metadata
 *   <uploadsRoot>/<rootId>/<uploadId>        adopted immutable upload per conversation
 *
 * Landlock never allow-lists <uploadsRoot>. For images (kind "image", the
 * default) the runner reads adopted files and passes them to the worker as
 * base64 over stdin (WorkerRequest.images). For arbitrary file attachments
 * (kind "file") the runner COPIES them into <workspace>/uploads/ before the
 * worker starts (materializeFileUploads) and annotates the prompt with the
 * workspace-relative paths.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_FILES_PER_TURN, MAX_UPLOAD_BYTES, MAX_UPLOADS_PER_TURN, UPLOAD_STAGING_TTL_MS } from "./limits.ts";
import { newId, utcnow, type Upload } from "./store.ts";

export const ALLOWED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

const MIME_EXT: Readonly<Record<AllowedImageMime, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const UPLOAD_ID_RE = /^u_[0-9a-f]{12}$/;

export class UploadError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

export function isValidUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

/**
 * Sniff raster image format by magic bytes only (never trusts declared MIME).
 * Allows PNG, JPEG, GIF, WebP; rejects everything else (including SVG).
 */
export function sniffImageMime(buffer: Buffer): AllowedImageMime | null {
  if (buffer.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (buffer.length >= 3) {
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
  }
  if (buffer.length >= 6) {
    // GIF87a or GIF89a
    const head = buffer.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") {
      return "image/gif";
    }
  }
  if (buffer.length >= 12) {
    // RIFF....WEBP
    if (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
  }
  return null;
}

export function sanitizeUploadName(raw: string | undefined, mime: AllowedImageMime): string {
  return cleanBaseName(raw) || `image.${MIME_EXT[mime]}`;
}

/** Sanitized filename for an arbitrary workspace attachment (no MIME fallback). */
export function sanitizeFileName(raw: string | undefined): string {
  return cleanBaseName(raw) || "file";
}

function cleanBaseName(raw: string | undefined): string {
  const base = String(raw ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\\]/g, "_").trim();
  const safe = cleaned === "." || cleaned === ".." ? "" : cleaned;
  return safe.slice(0, 200);
}

/**
 * Declared content types are never sniffed for arbitrary files (there is no
 * universal magic). Keep a well-formed token/token value for display and the
 * download route (always nosniff + attachment); anything else falls back to
 * application/octet-stream.
 */
function safeContentType(raw: string | undefined): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value)) {
    return value;
  }
  return "application/octet-stream";
}

export const uploadStagingDir = (uploadsRoot: string): string => join(uploadsRoot, "_staging");

export const uploadPath = (uploadsRoot: string, root: string, uploadId: string): string =>
  join(uploadsRoot, root, uploadId);

/** Validate, sniff and stage one image upload in <uploadsRoot>/_staging/. */
export function stageUpload(uploadsRoot: string, buffer: Buffer, name?: string): Upload {
  if (buffer.byteLength === 0) {
    throw new UploadError(400, "empty image upload");
  }
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new UploadError(413, `image exceeds ${MAX_UPLOAD_BYTES} byte limit`);
  }
  const contentType = sniffImageMime(buffer);
  if (!contentType) {
    throw new UploadError(400, "unsupported image format (allowed: PNG, JPEG, GIF, WebP)");
  }

  const upload: Upload = {
    id: newId("u"),
    name: sanitizeUploadName(name, contentType),
    size: buffer.byteLength,
    content_type: contentType,
    created_at: utcnow(),
    kind: "image",
  };
  writeStagedUpload(uploadsRoot, upload, buffer);
  return upload;
}

/**
 * Stage one arbitrary file attachment (CSV, Excel, office document, archive,
 * ...) in <uploadsRoot>/_staging/. Any non-empty content is accepted — the
 * file is data for the agent's workspace, never model input, and the download
 * route serves it with nosniff + attachment headers.
 */
export function stageFileUpload(
  uploadsRoot: string,
  buffer: Buffer,
  name?: string,
  contentType?: string,
): Upload {
  if (buffer.byteLength === 0) {
    throw new UploadError(400, "empty file upload");
  }
  if (buffer.byteLength > MAX_FILE_BYTES) {
    throw new UploadError(413, `file exceeds ${MAX_FILE_BYTES} byte limit`);
  }
  const upload: Upload = {
    id: newId("u"),
    name: sanitizeFileName(name),
    size: buffer.byteLength,
    content_type: safeContentType(contentType),
    created_at: utcnow(),
    kind: "file",
  };
  writeStagedUpload(uploadsRoot, upload, buffer);
  return upload;
}

function writeStagedUpload(uploadsRoot: string, upload: Upload, buffer: Buffer): void {
  const staging = uploadStagingDir(uploadsRoot);
  mkdirSync(staging, { recursive: true, mode: 0o700 });

  const dataPath = join(staging, upload.id);
  const dataTmp = join(staging, `.tmp-${upload.id}`);
  const metaPath = join(staging, `${upload.id}.json`);
  const metaTmp = join(staging, `.tmp-${upload.id}.json`);
  try {
    writeFileSync(dataTmp, buffer, { mode: 0o600 });
    renameSync(dataTmp, dataPath);
    writeFileSync(metaTmp, JSON.stringify(upload), { mode: 0o600 });
    renameSync(metaTmp, metaPath);
  } catch (error) {
    rmSync(dataTmp, { force: true });
    rmSync(metaTmp, { force: true });
    rmSync(dataPath, { force: true });
    rmSync(metaPath, { force: true });
    throw error;
  }
}

/** Delete one staged upload (used to roll back on failed multi-image batch). */
export function removeStagedUpload(uploadsRoot: string, uploadId: string): void {
  if (!isValidUploadId(uploadId)) return;
  const staging = uploadStagingDir(uploadsRoot);
  rmSync(join(staging, uploadId), { force: true });
  rmSync(join(staging, `${uploadId}.json`), { force: true });
}

/**
 * Move staged uploads into <uploadsRoot>/<root>/ (or reuse uploads already in
 * the same conversation when `existingInConversation` is passed for followups).
 * Validates ALL ids before moving any file. `maxCount` and `expectedKind`
 * scope the batch: image turns allow MAX_UPLOADS_PER_TURN images, file turns
 * MAX_FILES_PER_TURN files; a mismatched kind is refused (legacy records
 * without a kind count as images).
 */
export function adoptUploads(
  uploadsRoot: string,
  root: string,
  ids: readonly string[],
  existingInConversation: readonly Upload[] = [],
  maxCount: number = MAX_UPLOADS_PER_TURN,
  expectedKind: "image" | "file" = "image",
): Upload[] {
  return adoptUploadBatches(
    uploadsRoot,
    root,
    [{ ids, maxCount, kind: expectedKind }],
    existingInConversation,
  );
}

/** One kind-scoped batch of upload ids to adopt in a single atomic move. */
export interface AdoptBatch {
  ids: readonly string[];
  maxCount: number;
  kind: "image" | "file";
}

/**
 * Adopt several kind-scoped batches (images + file attachments of one turn)
 * atomically: EVERY id of EVERY batch is validated before any file moves, so
 * a bad file id never leaves half-adopted images behind.
 */
export function adoptUploadBatches(
  uploadsRoot: string,
  root: string,
  batches: readonly AdoptBatch[],
  existingInConversation: readonly Upload[] = [],
): Upload[] {
  const staging = uploadStagingDir(uploadsRoot);
  const existingMap = new Map(existingInConversation.map((u) => [u.id, u]));
  const seen = new Set<string>();
  const plan: Array<
    | { kind: "staged"; upload: Upload; dataPath: string; metaPath: string }
    | { kind: "existing"; upload: Upload }
  > = [];

  for (const batch of batches) {
    const { ids, maxCount, kind: expectedKind } = batch;
    if (ids.length > maxCount) {
      throw new UploadError(400, `too many ${expectedKind === "file" ? "files" : "images"} (max ${maxCount} per turn)`);
    }
    for (const id of ids) {
      if (!isValidUploadId(id)) {
        throw new UploadError(400, `invalid upload id: ${id}`);
      }
      if (seen.has(id)) {
        throw new UploadError(400, "duplicate upload id");
      }
      seen.add(id);
      const dataPath = join(staging, id);
      const metaPath = join(staging, `${id}.json`);
      if (existsSync(dataPath) && existsSync(metaPath)) {
        let parsed: Upload;
        try {
          parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Upload;
        } catch {
          throw new UploadError(400, `corrupt staged upload metadata: ${id}`);
        }
        if (!parsed || parsed.id !== id) {
          throw new UploadError(400, `corrupt staged upload metadata: ${id}`);
        }
        if ((parsed.kind ?? "image") !== expectedKind) {
          throw new UploadError(400, `upload ${id} is not ${expectedKind === "file" ? "a file attachment" : "an image"}`);
        }
        plan.push({ kind: "staged", upload: parsed, dataPath, metaPath });
        continue;
      }

      const existing = existingMap.get(id);
      if (existing && existsSync(uploadPath(uploadsRoot, root, id))) {
        if ((existing.kind ?? "image") !== expectedKind) {
          throw new UploadError(400, `upload ${id} is not ${expectedKind === "file" ? "a file attachment" : "an image"}`);
        }
        plan.push({ kind: "existing", upload: existing });
        continue;
      }

      throw new UploadError(400, `upload not found or out of scope: ${id}`);
    }
  }

  if (plan.length === 0) return [];
  const destDir = join(uploadsRoot, root);
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  for (const item of plan) {
    if (item.kind === "staged") {
      renameSync(item.dataPath, uploadPath(uploadsRoot, root, item.upload.id));
      rmSync(item.metaPath, { force: true });
    }
  }

  return plan.map((item) => item.upload);
}

/** Remove every uploaded image/file of a deleted conversation. */
export function removeConversationUploads(uploadsRoot: string, root: string): void {
  rmSync(join(uploadsRoot, root), { recursive: true, force: true });
}

/** One file attachment materialized into the task's workspace. */
export interface AttachedFile {
  id: string;
  name: string;
  /** Workspace-relative path, e.g. "uploads/data.csv". */
  path: string;
  size: number;
  content_type: string;
}

/** Subdirectory of the workspace that receives file attachments. */
export const WORKSPACE_UPLOADS_DIR = "uploads";

/**
 * Copy adopted kind:"file" uploads into <workspace>/uploads/ so the agent can
 * read/rework them with its normal tools. Runs service-side BEFORE the worker
 * starts (the sandbox already grants rw on the workspace; the upload store
 * itself stays unlisted).
 *
 * Naming: the sanitized upload name; on collision with a DIFFERENT file the
 * upload id is inserted before the extension. A small service-written
 * manifest (<workspace>/uploads/.manifest.json, uploadId -> filename) makes
 * followups idempotent: an already-materialized upload is reused as-is, so a
 * re-referenced attachment never clobbers the agent's edits. The manifest is
 * a convenience only — the agent may rewrite it; worst case a later copy
 * lands under a suffixed name.
 */
export function materializeFileUploads(
  uploadsRoot: string,
  root: string,
  workspace: string,
  uploads: readonly Upload[],
): AttachedFile[] {
  const files = uploads.filter((upload) => upload.kind === "file");
  if (files.length === 0) return [];

  const destDir = join(workspace, WORKSPACE_UPLOADS_DIR);
  mkdirSync(destDir, { recursive: true });
  const manifestPath = join(destDir, ".manifest.json");
  let manifest: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, name] of Object.entries(parsed)) {
        if (isValidUploadId(id) && typeof name === "string" && name === sanitizeFileName(name)) {
          manifest[id] = name;
        }
      }
    }
  } catch {
    // missing/corrupt manifest: rebuild from scratch
  }

  const attached: AttachedFile[] = [];
  let dirty = false;
  for (const upload of files) {
    const mapped = manifest[upload.id];
    let filename = mapped && existsSync(join(destDir, mapped)) ? mapped : null;
    if (!filename) {
      const base = sanitizeFileName(upload.name);
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      filename = base;
      if (existsSync(join(destDir, filename))) filename = `${stem}-${upload.id}${ext}`;
      for (let n = 2; existsSync(join(destDir, filename)); n++) {
        filename = `${stem}-${upload.id}-${n}${ext}`;
      }
      copyFileSync(uploadPath(uploadsRoot, root, upload.id), join(destDir, filename));
      manifest[upload.id] = filename;
      dirty = true;
    }
    attached.push({
      id: upload.id,
      name: upload.name,
      path: `${WORKSPACE_UPLOADS_DIR}/${filename}`,
      size: upload.size,
      content_type: upload.content_type,
    });
  }
  if (dirty) {
    const tmp = join(destDir, ".tmp-manifest.json");
    writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    renameSync(tmp, manifestPath);
  }
  return attached;
}

/** Sweep expired staged uploads and orphaned .tmp-* files from _staging/. */
export function sweepUploadStaging(
  uploadsRoot: string,
  ttlMs = UPLOAD_STAGING_TTL_MS,
  now = Date.now(),
): number {
  const staging = uploadStagingDir(uploadsRoot);
  let entries: string[];
  try {
    entries = readdirSync(staging);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    const full = join(staging, entry);
    if (entry.startsWith(".tmp-")) {
      rmSync(full, { recursive: true, force: true });
      removed++;
      continue;
    }
    if (entry.endsWith(".json")) {
      const id = entry.slice(0, -".json".length);
      const dataPath = join(staging, id);
      let remove = !isValidUploadId(id) || !existsSync(dataPath);
      if (!remove) {
        try {
          if (now - statSync(full).mtimeMs > ttlMs) remove = true;
        } catch {
          remove = true;
        }
      }
      if (remove) {
        rmSync(full, { force: true });
        rmSync(dataPath, { force: true });
        removed++;
      }
      continue;
    }
    if (isValidUploadId(entry)) {
      const metaPath = join(staging, `${entry}.json`);
      let remove = !existsSync(metaPath);
      if (!remove) {
        try {
          if (now - statSync(full).mtimeMs > ttlMs) remove = true;
        } catch {
          remove = true;
        }
      }
      if (remove) {
        rmSync(full, { force: true });
        rmSync(metaPath, { force: true });
        removed++;
      }
    }
  }
  return removed;
}
