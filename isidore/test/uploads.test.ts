import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_FILE_BYTES, MAX_FILES_PER_TURN, MAX_UPLOAD_BYTES, MAX_UPLOADS_PER_TURN } from "../src/limits.ts";
import {
  UploadError,
  adoptUploadBatches,
  adoptUploads,
  materializeFileUploads,
  removeConversationUploads,
  sniffImageMime,
  stageFileUpload,
  stageUpload,
  sweepUploadStaging,
  uploadPath,
  uploadStagingDir,
} from "../src/uploads.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF89 = Buffer.from("GIF89a\x01\x00\x01\x00", "ascii");
const GIF87 = Buffer.from("GIF87a\x01\x00\x01\x00", "ascii");
const WEBP = Buffer.from("RIFF\x24\x00\x00\x00WEBP", "ascii");

test("sniffImageMime recognizes PNG, JPEG, GIF, WebP and rejects SVG/text/empty", () => {
  assert.equal(sniffImageMime(PNG), "image/png");
  assert.equal(sniffImageMime(JPEG), "image/jpeg");
  assert.equal(sniffImageMime(GIF89), "image/gif");
  assert.equal(sniffImageMime(GIF87), "image/gif");
  assert.equal(sniffImageMime(WEBP), "image/webp");

  assert.equal(sniffImageMime(Buffer.alloc(0)), null);
  assert.equal(sniffImageMime(Buffer.from("hello world")), null);
  assert.equal(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
  assert.equal(sniffImageMime(Buffer.from("RIFF\x00\x00\x00\x00WAVE")), null);
});

test("stageUpload validates empty, oversize, and disguised SVG", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    assert.throws(() => stageUpload(dir, Buffer.alloc(0)), (e: unknown) => e instanceof UploadError && e.status === 400);

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    assert.throws(() => stageUpload(dir, svg, "evil.png"), (e: unknown) => e instanceof UploadError && e.status === 400);

    const tooBig = Buffer.concat([PNG, Buffer.alloc(MAX_UPLOAD_BYTES + 1 - PNG.length)]);
    assert.throws(() => stageUpload(dir, tooBig, "big.png"), (e: unknown) => e instanceof UploadError && e.status === 413);

    const staged = stageUpload(dir, PNG, "../dir/pic\x00.png");
    assert.match(staged.id, /^u_[0-9a-f]{12}$/);
    assert.equal(staged.name, "pic_.png");
    assert.equal(staged.content_type, "image/png");
    assert.equal(staged.size, PNG.byteLength);
    assert.ok(existsSync(join(uploadStagingDir(dir), staged.id)));
    assert.ok(existsSync(join(uploadStagingDir(dir), `${staged.id}.json`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adoptUploads enforces count, duplicates, scope, and atomic rollback", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    const ids = Array.from({ length: MAX_UPLOADS_PER_TURN + 1 }, (_, i) => stageUpload(dir, PNG, `p${i}.png`).id);
    assert.throws(
      () => adoptUploads(dir, "t_aaaaaaaaaaaa", ids),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /too many images/.test(e.message),
    );

    // Duplicate IDs refused before moving anything.
    assert.throws(
      () => adoptUploads(dir, "t_aaaaaaaaaaaa", [ids[0], ids[0]]),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /duplicate/.test(e.message),
    );

    // Invalid second ID leaves first ID untouched in staging.
    assert.throws(
      () => adoptUploads(dir, "t_aaaaaaaaaaaa", [ids[0], "u_000000000000"]),
      (e: unknown) => e instanceof UploadError && e.status === 400,
    );
    assert.ok(existsSync(join(uploadStagingDir(dir), ids[0])));

    // Successful adoption into conversation A.
    const adopted = adoptUploads(dir, "t_aaaaaaaaaaaa", [ids[0], ids[1]]);
    assert.equal(adopted.length, 2);
    assert.ok(!existsSync(join(uploadStagingDir(dir), ids[0])));
    assert.ok(!existsSync(join(uploadStagingDir(dir), `${ids[0]}.json`)));
    assert.deepEqual(readFileSync(uploadPath(dir, "t_aaaaaaaaaaaa", ids[0])), PNG);

    // Cross-conversation reuse of A's upload ID is refused for B.
    assert.throws(
      () => adoptUploads(dir, "t_bbbbbbbbbbbb", [ids[0]]),
      (e: unknown) => e instanceof UploadError && e.status === 400,
    );

    // Same-conversation followup reuse is allowed when existing metadata is passed.
    const reused = adoptUploads(dir, "t_aaaaaaaaaaaa", [ids[0], ids[2]], adopted);
    assert.equal(reused.length, 2);
    assert.equal(reused[0].id, ids[0]);
    assert.equal(reused[1].id, ids[2]);

    // Deleting conversation removes only its uploads.
    adoptUploads(dir, "t_bbbbbbbbbbbb", [ids[3]]);
    removeConversationUploads(dir, "t_aaaaaaaaaaaa");
    assert.ok(!existsSync(join(dir, "t_aaaaaaaaaaaa")));
    assert.ok(existsSync(uploadPath(dir, "t_bbbbbbbbbbbb", ids[3])));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepUploadStaging removes expired staged uploads and .tmp orphans, keeps fresh ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    const expired = stageUpload(dir, PNG, "old.png");
    const fresh = stageUpload(dir, JPEG, "new.jpg");
    const staging = uploadStagingDir(dir);

    const now = Date.now();
    const oldTime = new Date(now - 2 * 60 * 60 * 1000);
    utimesSync(join(staging, expired.id), oldTime, oldTime);
    utimesSync(join(staging, `${expired.id}.json`), oldTime, oldTime);

    // Orphaned .tmp-* and orphaned .json
    mkdirSync(join(staging, ".tmp-partial"), { recursive: true });
    writeFileSync(join(staging, "u_deadbeef1234.json"), "{}");

    const removed = sweepUploadStaging(dir, 60 * 60 * 1000, now);
    assert.ok(removed >= 3);
    assert.ok(!existsSync(join(staging, expired.id)));
    assert.ok(!existsSync(join(staging, `${expired.id}.json`)));
    assert.ok(!existsSync(join(staging, ".tmp-partial")));
    assert.ok(!existsSync(join(staging, "u_deadbeef1234.json")));
    assert.ok(existsSync(join(staging, fresh.id)));
    assert.ok(existsSync(join(staging, `${fresh.id}.json`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageFileUpload accepts arbitrary content, sanitizes names and enforces limits", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    assert.throws(() => stageFileUpload(dir, Buffer.alloc(0)), (e: unknown) => e instanceof UploadError && e.status === 400);

    const tooBig = Buffer.alloc(MAX_FILE_BYTES + 1);
    assert.throws(() => stageFileUpload(dir, tooBig, "big.xlsx"), (e: unknown) => e instanceof UploadError && e.status === 413);

    const csv = Buffer.from("a,b\n1,2\n");
    const staged = stageFileUpload(dir, csv, "../dir/re\x00port.csv", "text/csv");
    assert.match(staged.id, /^u_[0-9a-f]{12}$/);
    assert.equal(staged.kind, "file");
    assert.equal(staged.name, "re_port.csv");
    assert.equal(staged.content_type, "text/csv");
    assert.equal(staged.size, csv.byteLength);
    assert.deepEqual(readFileSync(join(uploadStagingDir(dir), staged.id)), csv);

    // No name / no type / junk type: safe fallbacks.
    const bare = stageFileUpload(dir, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    assert.equal(bare.name, "file");
    assert.equal(bare.content_type, "application/octet-stream");
    const junkType = stageFileUpload(dir, csv, "x.csv", "not a mime; injection");
    assert.equal(junkType.content_type, "application/octet-stream");

    // Binary office content (ZIP magic) is accepted as-is: files are data, not model input.
    const xlsx = stageFileUpload(dir, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]), "book.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(xlsx.content_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adoptUploads enforces kind and per-kind counts; mixed batches validate atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    const root = "t_aaaaaaaaaaaa";
    const image = stageUpload(dir, PNG, "pic.png");
    const file = stageFileUpload(dir, Buffer.from("x"), "data.csv");

    // Kind mismatches are refused in both directions.
    assert.throws(
      () => adoptUploads(dir, root, [file.id]),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /not an image/.test(e.message),
    );
    assert.throws(
      () => adoptUploads(dir, root, [image.id], [], MAX_FILES_PER_TURN, "file"),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /not a file attachment/.test(e.message),
    );

    // Per-kind count limit for files.
    const many = Array.from({ length: MAX_FILES_PER_TURN + 1 }, (_, i) => stageFileUpload(dir, Buffer.from("x"), `f${i}.csv`).id);
    assert.throws(
      () => adoptUploads(dir, root, many, [], MAX_FILES_PER_TURN, "file"),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /too many files/.test(e.message),
    );

    // A bad id in the SECOND batch must not move the first batch's staged image.
    assert.throws(
      () => adoptUploadBatches(dir, root, [
        { ids: [image.id], maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
        { ids: ["u_000000000000"], maxCount: MAX_FILES_PER_TURN, kind: "file" },
      ]),
      (e: unknown) => e instanceof UploadError && e.status === 400,
    );
    assert.ok(existsSync(join(uploadStagingDir(dir), image.id)));

    // Duplicate id across batches is refused.
    assert.throws(
      () => adoptUploadBatches(dir, root, [
        { ids: [file.id], maxCount: MAX_UPLOADS_PER_TURN, kind: "file" },
        { ids: [file.id], maxCount: MAX_FILES_PER_TURN, kind: "file" },
      ]),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /duplicate/.test(e.message),
    );

    // Valid mixed adoption moves both, preserving kinds.
    const adopted = adoptUploadBatches(dir, root, [
      { ids: [image.id], maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
      { ids: [file.id], maxCount: MAX_FILES_PER_TURN, kind: "file" },
    ]);
    assert.deepEqual(adopted.map((u) => u.kind), ["image", "file"]);
    assert.ok(existsSync(uploadPath(dir, root, image.id)));
    assert.ok(existsSync(uploadPath(dir, root, file.id)));

    // Followup reuse keeps the kind check (existing records).
    assert.throws(
      () => adoptUploads(dir, root, [file.id], adopted),
      (e: unknown) => e instanceof UploadError && e.status === 400 && /not an image/.test(e.message),
    );
    const reused = adoptUploads(dir, root, [file.id], adopted, MAX_FILES_PER_TURN, "file");
    assert.equal(reused[0].id, file.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("materializeFileUploads copies files, resolves name collisions and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-uploads-"));
  try {
    const root = "t_aaaaaaaaaaaa";
    const workspace = join(dir, "workspace");
    mkdirSync(workspace, { recursive: true });
    const csv1 = Buffer.from("a,b\n1,2\n");
    const csv2 = Buffer.from("c,d\n3,4\n");
    const u1 = stageFileUpload(dir, csv1, "data.csv", "text/csv");
    const u2 = stageFileUpload(dir, csv2, "data.csv", "text/csv");
    const img = stageUpload(dir, PNG, "pic.png");
    const uploads = adoptUploadBatches(dir, root, [
      { ids: [img.id], maxCount: MAX_UPLOADS_PER_TURN, kind: "image" },
      { ids: [u1.id, u2.id], maxCount: MAX_FILES_PER_TURN, kind: "file" },
    ]);

    const attached = materializeFileUploads(dir, root, workspace, uploads);
    assert.equal(attached.length, 2); // the image is NOT materialized
    assert.equal(attached[0].path, "uploads/data.csv");
    assert.equal(attached[1].path, `uploads/data-${u2.id}.csv`);
    assert.deepEqual(readFileSync(join(workspace, attached[0].path)), csv1);
    assert.deepEqual(readFileSync(join(workspace, attached[1].path)), csv2);
    assert.ok(!existsSync(join(workspace, "uploads", "pic.png")));

    // Followup reuse: same uploads, agent edits preserved, no duplicate copies.
    writeFileSync(join(workspace, attached[0].path), "edited by the agent");
    const again = materializeFileUploads(dir, root, workspace, uploads);
    assert.deepEqual(again.map((f) => f.path), attached.map((f) => f.path));
    assert.equal(readFileSync(join(workspace, attached[0].path), "utf8"), "edited by the agent");

    // A NEW upload with the same name lands under a suffixed path, leaving both earlier files alone.
    const u3 = stageFileUpload(dir, Buffer.from("e,f\n5,6\n"), "data.csv");
    const uploads3 = adoptUploads(dir, root, [u3.id], uploads, MAX_FILES_PER_TURN, "file");
    const third = materializeFileUploads(dir, root, workspace, [...uploads, ...uploads3]);
    assert.equal(third.length, 3);
    assert.equal(third[2].path, `uploads/data-${u3.id}.csv`);
    assert.equal(readFileSync(join(workspace, attached[0].path), "utf8"), "edited by the agent");

    // No file uploads: no workspace directory is created.
    const otherWorkspace = join(dir, "workspace2");
    mkdirSync(otherWorkspace, { recursive: true });
    assert.deepEqual(materializeFileUploads(dir, root, otherWorkspace, [img]), []);
    assert.ok(!existsSync(join(otherWorkspace, "uploads")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
