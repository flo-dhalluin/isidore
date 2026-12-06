/**
 * Tool collection foundation tests (docs/briefs/tool-collections-plan.md
 * Part 1): CollectionRegistry persistence/revision semantics and the
 * CredentialStore's collection bindings (snapshot pins, legacy-format
 * migration, referencesCredential across both binding kinds).
 *
 * The API/MCP/runner layers are covered in tools-api.test.ts,
 * tools-mcp.test.ts, credentials.test.ts, runner.test.ts and
 * mcp-proxy.test.ts.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CollectionRegistry } from "../src/collections.ts";
import { CredentialStore, type CollectionCredentialBinding } from "../src/credentials.ts";
import { ToolRegistry } from "../src/tools.ts";

const owner = { scope: "conversation" as const, rootId: "root_a", taskId: "task_a", origin: "web" };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "isidore-collections-"));
}

test("CollectionRegistry: create, persist 0600, reload, list filters", () => {
  const dir = tmp();
  try {
    const registry = new CollectionRegistry(join(dir, "collections"));
    const collection = registry.create(
      { name: "webcal", description: "WebCal calendar tools", required_credentials: ["WEBCAL_URL", "WEBCAL_PASSWORD"] },
      owner,
    );
    assert.match(collection.id, /^col_[0-9a-f]{12}$/);
    assert.equal(collection.revision, 1);
    assert.equal(collection.status, "active");
    assert.equal(collection.scope, "conversation");
    assert.equal(collection.owner_root_id, "root_a");
    assert.deepEqual(collection.tool_ids, []);
    const path = join(dir, "collections", `${collection.id}.json`);
    assert.equal(statSync(path).mode & 0o777, 0o600);

    const reloaded = new CollectionRegistry(join(dir, "collections"));
    assert.deepEqual(reloaded.get(collection.id), collection);
    assert.equal(reloaded.list({ owner_root_id: "root_a" }).length, 1);
    assert.equal(reloaded.list({ owner_root_id: "root_b" }).length, 0);
    assert.equal(reloaded.list({ status: "disabled" }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: validation, ownership rules and name uniqueness", () => {
  const dir = tmp();
  try {
    const registry = new CollectionRegistry(join(dir, "collections"));
    assert.throws(() => registry.create({ name: "Bad Name", description: "x" }, owner), /name must match/);
    assert.throws(() => registry.create({ name: "ok", description: "  " }, owner), /description/);
    assert.throws(
      () => registry.create({ name: "ok", description: "x", required_credentials: ["PATH"] }, owner),
      /not allowed/,
    );
    assert.throws(
      () => registry.create({ name: "ok", description: "x", required_credentials: ["A", "A"] }, owner),
      /duplicates/,
    );
    assert.throws(
      () => registry.create({ name: "ok", description: "x" }, { ...owner, rootId: null }),
      /rootId/,
    );
    // An agent-authored global collection is born pending and keeps ownership.
    const pending = registry.create(
      { name: "globalcol", description: "x" },
      { scope: "global", rootId: "root_a", taskId: "task_a", origin: "web" },
    );
    assert.equal(pending.status, "pending_approval");
    assert.equal(pending.owner_root_id, "root_a");
    // A human-authored global collection is active and unowned immediately.
    const human = registry.create(
      { name: "humancol", description: "x" },
      { scope: "global", rootId: null, taskId: null, origin: "human" },
    );
    assert.equal(human.status, "active");
    assert.equal(human.owner_root_id, null);
    // Same-owner name collision (any status) and active-global collision.
    registry.create({ name: "webcal", description: "x" }, owner);
    assert.throws(() => registry.create({ name: "webcal", description: "x" }, owner), /already exists/);
    assert.throws(
      () => registry.create({ name: "humancol", description: "x" }, { ...owner, rootId: "root_b", taskId: "task_b" }),
      /already exists/,
    );
    // A PENDING global of another conversation does not block names.
    registry.create({ name: "pendingname", description: "x" }, { scope: "global", rootId: "root_b", taskId: "task_b", origin: "web" });
    registry.create({ name: "pendingname", description: "x" }, owner);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: revision bumps on add/remove/update; one-shot creation stays at rev 1", () => {
  const dir = tmp();
  try {
    const registry = new CollectionRegistry(join(dir, "collections"));
    const oneShot = registry.create({ name: "oneshot", description: "x" }, owner, { toolIds: ["tl_a", "tl_b", "tl_c"] });
    assert.equal(oneShot.revision, 1);
    assert.deepEqual(oneShot.tool_ids, ["tl_a", "tl_b", "tl_c"]);

    const collection = registry.create({ name: "webcal", description: "x" }, owner);
    assert.equal(registry.addMember(collection.id, "tl_a").revision, 2);
    assert.equal(registry.addMember(collection.id, "tl_b").revision, 3);
    assert.throws(() => registry.addMember(collection.id, "tl_a"), /already a member/);
    assert.equal(registry.bumpRevision(collection.id).revision, 4); // member tool_update
    assert.equal(registry.removeMember(collection.id, "tl_a").revision, 5);
    assert.deepEqual(registry.get(collection.id)!.tool_ids, ["tl_b"]);
    // Removing a non-member is a no-op (no revision bump).
    assert.equal(registry.removeMember(collection.id, "tl_zzz").revision, 5);
    // Revision survives reload.
    assert.equal(new CollectionRegistry(join(dir, "collections")).get(collection.id)!.revision, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: load skips records with corrupt name/scope/status", () => {
  const dir = tmp();
  try {
    const root = join(dir, "collections");
    mkdirSync(root, { recursive: true });
    const valid = {
      id: "col_000000000001",
      name: "validcol",
      description: "a valid collection",
      scope: "conversation",
      status: "active",
      owner_root_id: "root_a",
      owner_task_id: "task_a",
      required_credentials: [],
      tool_ids: [],
      revision: 1,
    };
    const records: Array<[string, Record<string, unknown>]> = [
      [valid.id, valid],
      ["col_000000000002", { ...valid, id: "col_000000000002", name: "scopecol", scope: "weird" }],
      ["col_000000000003", { ...valid, id: "col_000000000003", name: "statuscol", status: "bogus" }],
      ["col_000000000004", { ...valid, id: "col_000000000004", name: undefined }],
      ["col_000000000005", { ...valid, id: "col_000000000005", name: "Invalid Name!" }],
      ["col_000000000006", { ...valid, id: "col_000000000006", name: "revcol", revision: 0 }],
      ["col_000000000007", { ...valid, id: "col_000000000007", name: "toolcol", tool_ids: ["tl_a", 123] }],
      // Valid-looking scope/status must not save a corrupt name.
      ["col_000000000008", { ...valid, id: "col_000000000008", name: "Global Bad!", scope: "global", status: "active" }],
    ];
    for (const [id, record] of records) {
      writeFileSync(join(root, `${id}.json`), JSON.stringify(record, null, 2), { mode: 0o600 });
    }
    const registry = new CollectionRegistry(root);
    assert.deepEqual(registry.list().map((collection) => collection.id), [valid.id]);
    assert.equal(registry.get(valid.id)!.name, "validcol");
    assert.equal(registry.get("col_000000000002"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: requestPromotion/approve/setStatus/remove/removeConversation", () => {
  const dir = tmp();
  try {
    const registry = new CollectionRegistry(join(dir, "collections"));
    const collection = registry.create({ name: "webcal", description: "x" }, owner, { toolIds: ["tl_a"] });
    assert.ok(registry.requestPromotion(collection.id, "ready for review"));
    assert.equal(registry.get(collection.id)!.status, "pending_approval");
    assert.equal(registry.get(collection.id)!.promotion_reason, "ready for review");
    assert.ok(registry.approve(collection.id));
    const approved = registry.get(collection.id)!;
    assert.equal(approved.status, "active");
    assert.equal(approved.scope, "global");
    assert.equal(approved.owner_root_id, null);
    assert.equal(approved.owner_task_id, null);
    assert.equal(approved.promotion_reason, undefined);
    assert.deepEqual(approved.tool_ids, ["tl_a"]); // membership untouched by approval

    const other = registry.create({ name: "other", description: "x" }, owner);
    // The approved collection is an UNOWNED global now: it survives the
    // conversation cascade (same semantics as approved global tools).
    assert.deepEqual(registry.removeConversation("root_a"), [other.id]);
    assert.ok(registry.get(approved.id));
    assert.equal(registry.get(other.id), undefined);
    assert.equal(registry.removeConversation("root_a").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ToolRegistry: collection_id on the index survives approval and reload", () => {
  const dir = tmp();
  try {
    const registry = new ToolRegistry(join(dir, "tools"), {}, undefined);
    const manifest = registry.create(
      {
        name: "list_events",
        kind: "command",
        description: "list events",
        input_schema: { type: "object", properties: {} },
        command: { argv: ["echo", "hi"], files: {} },
      },
      { scope: "conversation", rootId: "root_a", taskId: "task_a", origin: "web" },
    );
    assert.ok(registry.setCollection(manifest.id, "col_abc"));
    assert.equal(registry.getIndex(manifest.id)!.collection_id, "col_abc");
    assert.equal(registry.list({ collection_id: "col_abc" }).length, 1);
    registry.requestPromotion(manifest.id, "please");
    registry.approve(manifest.id);
    assert.equal(registry.getIndex(manifest.id)!.collection_id, "col_abc");
    const reloaded = new ToolRegistry(join(dir, "tools"), {}, undefined);
    assert.equal(reloaded.getIndex(manifest.id)!.collection_id, "col_abc");
    assert.ok(registry.setCollection(manifest.id, null));
    assert.equal(registry.getIndex(manifest.id)!.collection_id, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const pin = { version: 1, source_sha256: "a".repeat(64) };

function collectionBinding(overrides: Partial<CollectionCredentialBinding> = {}): CollectionCredentialBinding {
  return {
    collection_id: "col_abc",
    revision: 3,
    members: { tl_a: pin, tl_b: { version: 2, source_sha256: "b".repeat(64) } },
    env: { WEBCAL_PASSWORD: "webcal_password" },
    bound_by: "human",
    bound_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("CredentialStore: collection binding CRUD, validation and referencesCredential", () => {
  const dir = tmp();
  try {
    const store = new CredentialStore(dir);
    store.put({ key: "webcal_password", value: "supersecretvalue", kind: "secret" });
    const stored = store.putCollectionBinding(collectionBinding());
    assert.equal(stored.bound_by, "human");
    assert.deepEqual(store.getCollectionBinding("col_abc"), stored);
    assert.equal(store.listCollectionBindings().length, 1);
    assert.equal(store.getCollectionBinding("col_missing"), undefined);

    // Validation: revision, member pins, env names and unknown keys.
    assert.throws(() => store.putCollectionBinding(collectionBinding({ revision: 0 })), /revision/);
    assert.throws(
      () => store.putCollectionBinding(collectionBinding({ members: { tl_a: { version: 1, source_sha256: "" } } })),
      /source_sha256/,
    );
    assert.throws(() => store.putCollectionBinding(collectionBinding({ env: { PATH: "webcal_password" } })), /not allowed/);
    assert.throws(() => store.putCollectionBinding(collectionBinding({ env: { WEBCAL_PASSWORD: "missing" } })), /unknown credential/);
    assert.throws(() => store.putCollectionBinding(collectionBinding({ env: {} })), /at least one/);

    // referencesCredential spans BOTH binding kinds.
    store.putBinding({
      tool_id: "tl_solo",
      version: 1,
      source_sha256: "c".repeat(64),
      env: { OTHER_PASSWORD: "webcal_password" },
      bound_by: "human",
      bound_at: "2026-01-01T00:00:00.000Z",
    });
    const refs = store.referencesCredential("webcal_password");
    assert.deepEqual(refs.tools.map((b) => b.tool_id), ["tl_solo"]);
    assert.deepEqual(refs.collections.map((b) => b.collection_id), ["col_abc"]);
    assert.equal(store.referencesCredential("unused").tools.length, 0);
    assert.equal(store.referencesCredential("unused").collections.length, 0);

    // Persistence: 0600, wrapped format, reload.
    const path = join(dir, "credential-bindings.json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    assert.ok(parsed.bindings.tl_solo);
    assert.ok(parsed.collectionBindings.col_abc);
    const reloaded = new CredentialStore(dir);
    assert.deepEqual(reloaded.getCollectionBinding("col_abc"), stored);
    assert.ok(reloaded.getBinding("tl_solo"));

    assert.ok(store.deleteCollectionBinding("col_abc"));
    assert.equal(store.deleteCollectionBinding("col_abc"), false);
    assert.equal(store.referencesCredential("webcal_password").collections.length, 0);
    assert.equal(new CredentialStore(dir).getCollectionBinding("col_abc"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CredentialStore: legacy flat bindings file migrates on load", () => {
  const dir = tmp();
  try {
    // Pre-collections format: a flat Record<tool_id, CredentialBinding>.
    const legacy = {
      tl_legacy: {
        tool_id: "tl_legacy",
        version: 2,
        source_sha256: "d".repeat(64),
        env: { LEGACY_TOKEN: "legacy_token" },
        bound_by: "human",
        bound_at: "2025-01-01T00:00:00.000Z",
      },
    };
    writeFileSync(join(dir, "credential-bindings.json"), JSON.stringify(legacy, null, 2), { mode: 0o600 });
    const store = new CredentialStore(dir);
    assert.deepEqual(store.getBinding("tl_legacy"), legacy.tl_legacy);
    assert.equal(store.listCollectionBindings().length, 0);
    store.put({ key: "legacy_token", value: "supersecretvalue", kind: "secret" });
    store.putCollectionBinding(collectionBinding({ env: { WEBCAL_PASSWORD: "legacy_token" } }));
    // The next write persists the wrapped format; the legacy binding survives.
    const parsed = JSON.parse(readFileSync(join(dir, "credential-bindings.json"), "utf8"));
    assert.ok(parsed.bindings.tl_legacy);
    assert.ok(parsed.collectionBindings.col_abc);
    const reloaded = new CredentialStore(dir);
    assert.deepEqual(reloaded.getBinding("tl_legacy"), legacy.tl_legacy);
    assert.ok(reloaded.getCollectionBinding("col_abc"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: update() repairs required_credentials/description and bumps revision (issue #42)", () => {
  const dir = tmp();
  try {
    const registry = new CollectionRegistry(join(dir, "collections"));
    const collection = registry.create(
      { name: "webcal", description: "under-declared", required_credentials: ["WEBCAL_PASSWORD"] },
      owner,
      { toolIds: ["tl_a"] },
    );
    assert.throws(() => registry.update("col_nope", { description: "x" }), /unknown collection/);
    assert.throws(() => registry.update(collection.id, {}), /required_credentials.*description/);
    // Same validation as create(): denylist, env-name shape, duplicates.
    assert.throws(() => registry.update(collection.id, { required_credentials: ["PATH"] }), /not allowed/);
    assert.throws(() => registry.update(collection.id, { required_credentials: ["lowercase"] }), /must match/);
    assert.throws(() => registry.update(collection.id, { required_credentials: ["A", "A"] }), /duplicates/);
    assert.throws(() => registry.update(collection.id, { required_credentials: "WEBCAL_URL" as never }), /array/);
    assert.throws(() => registry.update(collection.id, { description: "   " }), /description/);
    // Refused patches never mutate or bump.
    assert.equal(registry.get(collection.id)!.revision, 1);
    assert.deepEqual(registry.get(collection.id)!.required_credentials, ["WEBCAL_PASSWORD"]);
    assert.equal(registry.get(collection.id)!.description, "under-declared");

    const updated = registry.update(collection.id, {
      required_credentials: ["WEBCAL_URL", "WEBCAL_PASSWORD"],
      description: "repaired",
    });
    assert.equal(updated.revision, 2);
    assert.deepEqual(updated.required_credentials, ["WEBCAL_URL", "WEBCAL_PASSWORD"]);
    assert.equal(updated.description, "repaired");
    // scope/status/ownership/membership stay untouched.
    assert.deepEqual(updated.tool_ids, ["tl_a"]);
    assert.equal(updated.scope, "conversation");
    assert.equal(updated.status, "active");
    assert.equal(updated.owner_root_id, "root_a");
    assert.equal(updated.owner_task_id, "task_a");
    // Persisted across reload.
    assert.deepEqual(new CollectionRegistry(join(dir, "collections")).get(collection.id), updated);
    // A required_credentials-only update keeps the description; clearing is allowed.
    const cleared = registry.update(collection.id, { required_credentials: [] });
    assert.equal(cleared.revision, 3);
    assert.deepEqual(cleared.required_credentials, []);
    assert.equal(cleared.description, "repaired");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CollectionRegistry: credential_defaults create, update, validate and reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-collections-"));
  try {
    const registry = new CollectionRegistry(dir);
    assert.throws(
      () =>
        registry.create(
          { name: "bad", description: "d", credential_defaults: { "1BAD": "x" } },
          { scope: "conversation", rootId: "t_1", taskId: "t_1", origin: "web" },
        ),
      /env name/,
    );
    assert.throws(
      () =>
        registry.create(
          { name: "bad2", description: "d", credential_defaults: { OK_NAME: 123 as unknown as string } },
          { scope: "conversation", rootId: "t_1", taskId: "t_1", origin: "web" },
        ),
      /must be a string/,
    );

    const collection = registry.create(
      {
        name: "cal",
        description: "calendar",
        required_credentials: ["WEBCAL_URL", "WEBCAL_TIMEOUT"],
        credential_defaults: { WEBCAL_TIMEOUT: "10" },
      },
      { scope: "conversation", rootId: "t_1", taskId: "t_1", origin: "web" },
    );
    assert.deepEqual(collection.credential_defaults, { WEBCAL_TIMEOUT: "10" });

    const reloaded = new CollectionRegistry(dir);
    assert.deepEqual(reloaded.get(collection.id)?.credential_defaults, { WEBCAL_TIMEOUT: "10" });

    const updated = reloaded.update(collection.id, {
      credential_defaults: { WEBCAL_TIMEOUT: "30", WEBCAL_TZ: "UTC" },
    });
    assert.equal(updated.revision, 2);
    assert.deepEqual(updated.credential_defaults, { WEBCAL_TIMEOUT: "30", WEBCAL_TZ: "UTC" });

    // Clearing credential_defaults with {} removes the field.
    const cleared = reloaded.update(collection.id, { credential_defaults: {} });
    assert.equal(cleared.revision, 3);
    assert.equal(cleared.credential_defaults, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});