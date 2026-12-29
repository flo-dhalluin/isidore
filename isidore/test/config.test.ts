import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/config.ts";
import { DEFAULT_MODEL, MODEL_WHITELIST } from "../src/models.ts";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const validCategories = {
  version: 1,
  default_category: "basic-agentic",
  classifier: { model: MODEL_WHITELIST[1] },
  categories: [
    {
      id: "basic-agentic",
      description: "One concrete action.",
      model: MODEL_WHITELIST[0],
      thinking_level: "medium",
      prompt_append: "Act.",
      tools: { allow: "*" },
    },
  ],
};

test("loadSettings uses the built-in model whitelist and default", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-config-"));
  try {
    // The whitelist is built in: ISIDORE_MODELS is ignored.
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_MODELS: "x,y", ISIDORE_MODEL: undefined },
      () => {
        const settings = loadSettings();
        assert.deepEqual(settings.models, [...MODEL_WHITELIST]);
        assert.equal(settings.model, DEFAULT_MODEL);
      },
    );

    // ISIDORE_MODEL may pick the default, but only from the whitelist.
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_MODEL: MODEL_WHITELIST[1] },
      () => {
        const settings = loadSettings();
        assert.equal(settings.model, MODEL_WHITELIST[1]);
      },
    );

    // A default outside the whitelist is ignored.
    withEnv({ ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_MODEL: "not-a-model" }, () => {
      const settings = loadSettings();
      assert.equal(settings.model, DEFAULT_MODEL);
      assert.deepEqual(settings.models, [...MODEL_WHITELIST]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSettings resolves the default categories config from isidore/config/categories.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-config-"));
  try {
    const expectedPath = resolve(import.meta.dirname, "..", "config", "categories.json");
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_CATEGORIES_FILE: undefined },
      () => {
        const settings = loadSettings();
        assert.equal(settings.categoriesFile, expectedPath);
        assert.equal(settings.categories?.version, 1);
        assert.equal(settings.categories?.default_category, "basic-agentic");
        assert.equal(settings.categories?.categories.length, 4);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSettings honors ISIDORE_CATEGORIES_FILE and fails fast on missing/invalid files", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-config-"));
  try {
    const validPath = join(dir, "categories.json");
    writeFileSync(validPath, JSON.stringify(validCategories));
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_CATEGORIES_FILE: validPath },
      () => {
        const settings = loadSettings();
        assert.equal(settings.categoriesFile, validPath);
        assert.equal(settings.categories?.categories[0].id, "basic-agentic");
      },
    );

    const missingPath = join(dir, "missing.json");
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_CATEGORIES_FILE: missingPath },
      () => {
        assert.throws(() => loadSettings(), /failed to read categories config/);
      },
    );

    const invalidPath = join(dir, "invalid.json");
    writeFileSync(invalidPath, JSON.stringify({ ...validCategories, version: 2 }));
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_CATEGORIES_FILE: invalidPath },
      () => {
        assert.throws(() => loadSettings(), /version must be 1/);
      },
    );

    const malformedPath = join(dir, "malformed.json");
    writeFileSync(malformedPath, "{not json");
    withEnv(
      { ISIDORE_STATE: dir, ISIDORE_TOKEN: "t", ISIDORE_CATEGORIES_FILE: malformedPath },
      () => {
        assert.throws(() => loadSettings(), /invalid JSON in categories config/);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSettings reads browser backend, extension URL and live-view secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-config-"));
  try {
    withEnv(
      {
        ISIDORE_STATE: dir,
        ISIDORE_TOKEN: "t",
        PI_SANDBOX_BROWSER_BACKEND: "extension",
        PI_SANDBOX_BROWSER_URL: "http://browser:8931/mcp",
        PI_SANDBOX_BROWSER_EXT_URL: undefined,
        ISIDORE_BROWSER_CONTROL_SECRET: "control-secret-value",
        BROWSER_CONTROL_SECRET: "fallback-secret",
        ISIDORE_LIVE_VIEW_SECRET: "live-view-secret-value",
      },
      () => {
        const settings = loadSettings();
        assert.equal(settings.browserBackend, "extension");
        assert.equal(settings.browserExtUrl, "http://browser:8931/mcp");
        assert.equal(settings.browserControlSecret, "control-secret-value");
        assert.equal(settings.liveViewSecret, "live-view-secret-value");
      },
    );
    withEnv(
      {
        ISIDORE_STATE: dir,
        ISIDORE_TOKEN: "t",
        PI_SANDBOX_BROWSER_BACKEND: undefined,
        PI_SANDBOX_BROWSER_URL: "http://browser:8931/mcp",
        PI_SANDBOX_BROWSER_EXT_URL: undefined,
        ISIDORE_BROWSER_CONTROL_SECRET: undefined,
        BROWSER_CONTROL_SECRET: "fallback-secret",
        ISIDORE_BROWSER_CONTROL_SECRET_FILE: undefined,
        ISIDORE_LIVE_VIEW_SECRET: undefined,
      },
      () => {
        const settings = loadSettings();
        assert.equal(settings.browserBackend, "selenium");
        assert.equal(settings.browserExtUrl, null);
        assert.equal(settings.browserControlSecret, "fallback-secret");
        assert.equal(settings.browserControlSecretFile, null);
        assert.equal(settings.liveViewSecret, null);
      },
    );
    // A control-secret file is kept separate and not cached into the secret
    // field at startup, so per-request readers see rotations/new files.
    const secretFile = join(dir, "control-secret");
    writeFileSync(secretFile, "file-secret\n");
    withEnv(
      {
        ISIDORE_STATE: dir,
        ISIDORE_TOKEN: "t",
        ISIDORE_BROWSER_CONTROL_SECRET: undefined,
        BROWSER_CONTROL_SECRET: undefined,
        ISIDORE_BROWSER_CONTROL_SECRET_FILE: secretFile,
      },
      () => {
        const settings = loadSettings();
        assert.equal(settings.browserControlSecret, null);
        assert.equal(settings.browserControlSecretFile, secretFile);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
