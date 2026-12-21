/**
 * CategoriesStore: the web-UI profile editor's persistence layer. Override
 * precedence, fail-fast validation before any write, atomic 0600 persistence,
 * live get()/revision() and reset-to-bundled semantics.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCategoriesConfig, type CategoriesConfig } from "../src/categories.ts";
import { CategoriesStore } from "../src/categories-store.ts";
import { MODEL_WHITELIST } from "../src/models.ts";

function baseConfig(): Record<string, any> {
  return {
    version: 1,
    default_category: "general",
    classifier: { model: MODEL_WHITELIST[1] },
    categories: [
      {
        id: "general",
        description: "General tasks.",
        model: MODEL_WHITELIST[0],
        thinking_level: "medium",
        prompt_append: "Be helpful.",
        tools: { allow: "*" },
      },
    ],
  };
}

function bundled(): CategoriesConfig {
  return parseCategoriesConfig(baseConfig());
}

test("store falls back to the bundled config when no override exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catstore-"));
  try {
    const file = join(dir, "categories.json");
    const store = new CategoriesStore({ file, initial: bundled() });
    assert.deepEqual(store.get(), bundled());
    assert.equal(store.overridden, false);
    assert.equal(store.bundled?.default_category, "general");
    assert.match(store.revision()!, /^[0-9a-f]{64}$/);
    // Disabled store: no bundled config, no override.
    const disabled = new CategoriesStore({ file });
    assert.equal(disabled.get(), null);
    assert.equal(disabled.revision(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("save validates, persists 0600 atomically and updates the live config", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catstore-"));
  try {
    const file = join(dir, "categories.json");
    const store = new CategoriesStore({ file, initial: bundled() });
    const before = store.revision();
    const edited = baseConfig();
    edited.categories[0].prompt_append = "Edited prompt.";
    edited.categories[0].model = MODEL_WHITELIST[1];
    edited.categories.push({
      id: "research",
      description: "Deep research.",
      model: MODEL_WHITELIST[2],
      tools: { allow: ["browser", "collection:research_set"] },
    });
    const saved = store.save(edited);
    assert.equal(saved.categories.length, 2);
    assert.equal(store.get()?.categories[0].prompt_append, "Edited prompt.");
    assert.notEqual(store.revision(), before);
    assert.equal(store.overridden, true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(`${file}.tmp`), false, "tmp file is renamed, never left behind");
    // The persisted file round-trips through the same validation.
    assert.deepEqual(parseCategoriesConfig(JSON.parse(readFileSync(file, "utf8"))), saved);
    // A fresh store (service restart) loads the override and keeps the revision.
    const reloaded = new CategoriesStore({ file, initial: bundled() });
    assert.deepEqual(reloaded.get(), saved);
    assert.equal(reloaded.revision(), store.revision());
    assert.equal(reloaded.bundled?.categories[0].prompt_append, "Be helpful.", "bundled stays the reset target");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an invalid save changes nothing (no write, no live mutation)", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catstore-"));
  try {
    const file = join(dir, "categories.json");
    const store = new CategoriesStore({ file, initial: bundled() });
    const before = store.revision();
    const invalid = baseConfig();
    invalid.categories[0].model = "not-a-whitelisted-model";
    assert.throws(() => store.save(invalid), /not in the built-in model whitelist/);
    assert.equal(store.revision(), before);
    assert.equal(store.overridden, false);
    assert.deepEqual(store.get(), bundled());
    // Same once an override exists: a refused save keeps the previous file.
    store.save(baseConfig());
    const onDisk = readFileSync(file, "utf8");
    assert.throws(() => store.save({ version: 2 }), /version must be 1/);
    assert.equal(readFileSync(file, "utf8"), onDisk);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing override wins at startup and must validate (fail fast)", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catstore-"));
  try {
    const file = join(dir, "categories.json");
    const override = baseConfig();
    override.default_category = "research";
    override.categories.push({ id: "research", description: "Research.", model: MODEL_WHITELIST[0] });
    writeFileSync(file, JSON.stringify(override));
    const store = new CategoriesStore({ file, initial: bundled() });
    assert.equal(store.get()?.default_category, "research");
    assert.equal(store.overridden, true);
    writeFileSync(file, "{ not json");
    assert.throws(() => new CategoriesStore({ file, initial: bundled() }), /invalid JSON in categories config/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reset drops the override and reverts to the bundled config", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-catstore-"));
  try {
    const file = join(dir, "categories.json");
    const store = new CategoriesStore({ file, initial: bundled() });
    const edited = baseConfig();
    edited.categories[0].prompt_append = "Edited.";
    store.save(edited);
    assert.equal(store.overridden, true);
    const reverted = store.reset();
    assert.deepEqual(reverted, bundled());
    assert.equal(store.overridden, false);
    assert.equal(existsSync(file), false);
    // Reset on a disabled store stays disabled and is a no-op on disk.
    const disabled = new CategoriesStore({ file });
    assert.equal(disabled.reset(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
