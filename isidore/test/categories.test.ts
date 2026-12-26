import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CollectionRegistry } from "../src/collections.ts";
import {
  buildClassifierPrompt,
  filterTools,
  findCategory,
  loadCategories,
  parseCategoriesConfig,
  type CategoriesConfig,
  type CategoryDef,
} from "../src/categories.ts";
import {
  DECISION_MODEL_WHITELIST,
  DEFAULT_DECISION_MODEL,
  MODEL_WHITELIST,
} from "../src/models.ts";
import { TaskStore, createTask } from "../src/store.ts";
import type { ResolvedTool } from "../src/tools.ts";

function baseConfig(): Record<string, any> {
  return {
    version: 1,
    default_category: "basic-agentic",
    classifier: {
      model: MODEL_WHITELIST[1],
      timeout_ms: 8000,
      max_context_chars: 4000,
      reclassify: "every-turn",
      n_turns: 3,
      switch_threshold: 0.7,
    },
    categories: [
      {
        id: "question",
        description: "Answer questions.",
        model: MODEL_WHITELIST[0],
        thinking_level: "low",
        prompt_append: "Be concise.",
        tools: { allow: ["browser", "files"] },
      },
      {
        id: "basic-agentic",
        description: "Do one action.",
        model: MODEL_WHITELIST[0],
        thinking_level: "medium",
        prompt_append: "Act.",
        tools: { allow: "*" },
      },
    ],
  };
}

test("default repo categories.json parses and matches the brief example", () => {
  const path = resolve(import.meta.dirname, "..", "config", "categories.json");
  const config = loadCategories(path);
  assert.equal(config.version, 1);
  assert.equal(config.default_category, "basic-agentic");
  assert.deepEqual(
    config.categories.map((category) => category.id),
    ["question", "basic-agentic", "plan-research", "complex-coordination"],
  );
  assert.equal(config.classifier.model, "nvidia/nemotron-3.5-decision-8b");
  assert.equal(config.classifier.model, DEFAULT_DECISION_MODEL);
  assert.equal(config.classifier.reclassify, "every-turn");
  assert.equal(config.classifier.n_turns, 3);
  assert.equal(config.classifier.switch_threshold, 0.7);
});

test("parseCategoriesConfig applies sensible defaults for optional fields", () => {
  const raw = baseConfig();
  raw.classifier = { model: MODEL_WHITELIST[1] };
  raw.categories = [
    {
      id: "plain",
      description: "Minimal category.",
      model: MODEL_WHITELIST[0],
    },
  ];
  raw.default_category = "plain";
  const config = parseCategoriesConfig(raw);
  assert.deepEqual(config.classifier, {
    model: MODEL_WHITELIST[1],
    timeout_ms: 8000,
    max_context_chars: 4000,
    reclassify: "every-turn",
    n_turns: 3,
    switch_threshold: 0.7,
  });
  assert.deepEqual(config.categories[0], {
    id: "plain",
    description: "Minimal category.",
    model: MODEL_WHITELIST[0],
    thinking_level: "medium",
    prompt_append: "",
    tools: { allow: "*" },
  });
});

test("parseCategoriesConfig validates version, ids, defaults, models, thinking levels and fields", () => {
  const cases: Array<[string, (raw: Record<string, any>) => void, RegExp]> = [
    ["version", (raw) => (raw.version = 2), /version must be 1/],
    ["unknown top field", (raw) => (raw.extra = true), /unknown field "extra"/],
    ["unknown classifier field", (raw) => (raw.classifier.extra = 1), /unknown field "extra"/],
    ["unknown category field", (raw) => (raw.categories[0].extra = 1), /unknown field "extra"/],
    ["unknown tools field", (raw) => (raw.categories[0].tools.extra = 1), /unknown field "extra"/],
    ["invalid id", (raw) => (raw.categories[0].id = "Bad ID"), /must match/],
    ["duplicate id", (raw) => (raw.categories[1].id = "question"), /duplicate category id/],
    ["missing default", (raw) => (raw.default_category = "missing"), /does not exist/],
    [
      "invalid classifier model",
      (raw) => (raw.classifier.model = "not-a-model"),
      /not in the built-in model whitelist/,
    ],
    [
      "invalid category model",
      (raw) => (raw.categories[0].model = "not-a-model"),
      /not in the built-in model whitelist/,
    ],
    [
      "decision model rejected for category model",
      (raw) => (raw.categories[0].model = DEFAULT_DECISION_MODEL),
      /not in the built-in model whitelist/,
    ],
    ["invalid thinking level", (raw) => (raw.categories[0].thinking_level = "turbo"), /thinking_level/],
    ["invalid reclassify", (raw) => (raw.classifier.reclassify = "sometimes"), /reclassify/],
    ["invalid threshold", (raw) => (raw.classifier.switch_threshold = 1.5), /switch_threshold/],
    ["negative threshold", (raw) => (raw.classifier.switch_threshold = -0.1), /switch_threshold/],
    ["zero timeout", (raw) => (raw.classifier.timeout_ms = 0), /timeout_ms.*greater than 0/],
    ["negative timeout", (raw) => (raw.classifier.timeout_ms = -5), /timeout_ms.*greater than 0/],
    ["non-integer timeout", (raw) => (raw.classifier.timeout_ms = 1.5), /timeout_ms.*integer/],
    [
      "zero max_context_chars",
      (raw) => (raw.classifier.max_context_chars = 0),
      /max_context_chars.*greater than 0/,
    ],
    [
      "negative max_context_chars",
      (raw) => (raw.classifier.max_context_chars = -1),
      /max_context_chars.*greater than 0/,
    ],
    [
      "non-integer max_context_chars",
      (raw) => (raw.classifier.max_context_chars = 100.5),
      /max_context_chars.*integer/,
    ],
    ["zero n_turns", (raw) => (raw.classifier.n_turns = 0), /n_turns.*greater than 0/],
    ["negative n_turns", (raw) => (raw.classifier.n_turns = -2), /n_turns.*greater than 0/],
    ["non-integer n_turns", (raw) => (raw.classifier.n_turns = 2.5), /n_turns.*integer/],
    ["invalid allow", (raw) => (raw.categories[0].tools.allow = "browser"), /allow must be/],
    ["wildcard in allow list", (raw) => (raw.categories[0].tools.allow = ["*"]), /may only be used as the top-level allow/],
    ["invalid tool name", (raw) => (raw.categories[0].tools.allow = ["Bad Tool"]), /invalid tool name/],
    ["invalid deny", (raw) => (raw.categories[0].tools.deny = ["*"]), /invalid tool name/],
    ["empty categories", (raw) => (raw.categories = []), /categories must not be empty/],
    ["non-object", (raw) => void raw, /must be a JSON object/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const raw = name === "non-object" ? ("nope" as any) : baseConfig();
    if (name !== "non-object") mutate(raw);
    assert.throws(() => parseCategoriesConfig(raw), pattern, name);
  }
});

test("classifier accepts decision models from DECISION_MODEL_WHITELIST only", () => {
  for (const model of DECISION_MODEL_WHITELIST) {
    const raw = baseConfig();
    raw.classifier.model = model;
    const config = parseCategoriesConfig(raw);
    assert.equal(config.classifier.model, model);
  }
  assert.equal(DEFAULT_DECISION_MODEL, "nvidia/nemotron-3.5-decision-8b");
  assert.equal(MODEL_WHITELIST.includes(DEFAULT_DECISION_MODEL), false);
});

test("parseCategoriesConfig accepts an empty allow list as approvals-only", () => {
  const raw = baseConfig();
  raw.categories[0].tools.allow = [];
  const config = parseCategoriesConfig(raw);
  assert.deepEqual(config.categories[0].tools, { allow: [] });
});

test("loadCategories reports missing files and invalid JSON with descriptive errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-categories-"));
  try {
    assert.throws(
      () => loadCategories(join(dir, "missing.json")),
      /failed to read categories config/,
    );
    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{wat");
    assert.throws(() => loadCategories(badJson), /invalid JSON in categories config/);
    const badSchema = join(dir, "bad-schema.json");
    writeFileSync(badSchema, JSON.stringify({ ...baseConfig(), version: 99 }));
    assert.throws(() => loadCategories(badSchema), /invalid categories config .*version must be 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findCategory finds by id and tolerates missing/null ids", () => {
  const config = parseCategoriesConfig(baseConfig());
  assert.equal(findCategory(config, "question")?.description, "Answer questions.");
  assert.equal(findCategory(config, "missing"), undefined);
  assert.equal(findCategory(config, null), undefined);
  assert.equal(findCategory(config, undefined), undefined);
});

function tool(id: string, name: string): ResolvedTool {
  return {
    manifest: {
      id,
      name,
      version: 1,
      kind: id.startsWith("builtin:") ? "mcp" : "command",
      description: name,
      scope: "global",
      status: "active",
      provenance: { task_id: null, root_id: null, origin: "builtin", created_at: "", sha256: "" },
    },
    cachePath: null,
  };
}

function category(tools: CategoryDef["tools"]): CategoryDef {
  return {
    id: "test",
    description: "Test category.",
    model: MODEL_WHITELIST[0],
    thinking_level: "medium",
    prompt_append: "",
    tools,
  };
}

test("filterTools is shrink-only and supports allow lists, wildcards and deny lists", () => {
  const tools = [
    tool("builtin:browser", "browser"),
    tool("builtin:scheduler", "scheduler"),
    tool("builtin:files", "files"),
    tool("builtin:approvals", "approvals"),
    tool("tl_aaaaaaaaaaaa", "custom"),
  ];

  // No category definition: unchanged order and membership.
  assert.deepEqual(
    filterTools(tools, undefined).map((item) => item.manifest.name),
    ["browser", "scheduler", "files", "approvals", "custom"],
  );

  // Wildcard allow keeps everything including custom tools.
  assert.deepEqual(
    filterTools(tools, category({ allow: "*" })).map((item) => item.manifest.name),
    ["browser", "scheduler", "files", "approvals", "custom"],
  );

  // Allow list matches both bare names and builtin:<name> / manifest.id.
  assert.deepEqual(
    filterTools(tools, category({ allow: ["browser", "builtin:files", "custom"] })).map(
      (item) => item.manifest.name,
    ),
    ["browser", "files", "approvals", "custom"],
  );

  // Deny removes allowed tools but never approvals.
  assert.deepEqual(
    filterTools(tools, category({ allow: "*", deny: ["browser", "scheduler", "approvals"] })).map(
      (item) => item.manifest.name,
    ),
    ["files", "approvals", "custom"],
  );

  // approvals is force-kept even when not in the allow list and denied.
  assert.deepEqual(
    filterTools(tools, category({ allow: ["browser"], deny: ["approvals"] })).map(
      (item) => item.manifest.name,
    ),
    ["browser", "approvals"],
  );

  // Filtering is shrink-only: selecting a missing tool adds nothing.
  assert.deepEqual(
    filterTools(tools, category({ allow: ["does-not-exist"] })).map((item) => item.manifest.name),
    ["approvals"],
  );

  // Empty allow list is valid and leaves only the approvals gate.
  assert.deepEqual(
    filterTools(tools, category({ allow: [] })).map((item) => item.manifest.name),
    ["approvals"],
  );
});

test("buildClassifierPrompt includes categories, descriptions, default and current category", () => {
  const config = parseCategoriesConfig(baseConfig());
  const prompt = buildClassifierPrompt(config, "question");
  assert.match(prompt, /question: Answer questions\./);
  assert.match(prompt, /basic-agentic: Do one action\./);
  assert.match(prompt, /Default category: basic-agentic/);
  assert.match(prompt, /Current category: question/);
  assert.match(prompt, /JSON/);
  assert.match(prompt, /confidence/);

  const firstTurn = buildClassifierPrompt(config);
  assert.match(firstTurn, /first turn/i);
  assert.doesNotMatch(firstTurn, /Current category: question/);

  // Unknown current category is treated as no current category.
  const unknown = buildClassifierPrompt(config, "ghost");
  assert.match(unknown, /first turn/i);
});

test("Task category and effective-model fields initialize, persist and tolerate legacy records", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-categories-store-"));
  try {
    const store = new TaskStore(dir);
    const fresh = createTask("hello");
    assert.equal(fresh.effective_model, null);
    assert.equal(fresh.category, null);
    assert.equal(fresh.category_source, null);
    assert.equal(fresh.category_candidate, null);
    assert.equal(fresh.category_streak, 0);

    const task = store.add(
      createTask("classified", {
        effective_model: "openrouter/test/model",
        category: "plan-research",
        category_source: "classifier",
        category_candidate: "complex-coordination",
        category_streak: 2,
      }),
    );
    const reloaded = new TaskStore(dir).get(task.id);
    assert.equal(reloaded?.effective_model, "openrouter/test/model");
    assert.equal(reloaded?.category, "plan-research");
    assert.equal(reloaded?.category_source, "classifier");
    assert.equal(reloaded?.category_candidate, "complex-coordination");
    assert.equal(reloaded?.category_streak, 2);

    // A legacy record without the new fields reloads with null/0 defaults.
    writeFileSync(
      join(dir, "t_legacycat00.json"),
      JSON.stringify({ id: "t_legacycat00", prompt: "old", status: "succeeded" }),
    );
    const legacy = new TaskStore(dir).get("t_legacycat00");
    assert.equal(legacy?.effective_model, null);
    assert.equal(legacy?.category, null);
    assert.equal(legacy?.category_source, null);
    assert.equal(legacy?.category_candidate, null);
    assert.equal(legacy?.category_streak, 0);

    // Corrupt category field types are coerced back to safe defaults.
    writeFileSync(
      join(dir, "t_corruptcat00.json"),
      JSON.stringify({
        id: "t_corruptcat00",
        prompt: "corrupt",
        status: "succeeded",
        effective_model: 123,
        category: 123,
        category_source: "bogus",
        category_candidate: { id: "x" },
        category_streak: "many",
      }),
    );
    const corrupt = new TaskStore(dir).get("t_corruptcat00");
    assert.equal(corrupt?.effective_model, null);
    assert.equal(corrupt?.category, null);
    assert.equal(corrupt?.category_source, null);
    assert.equal(corrupt?.category_candidate, null);
    assert.equal(corrupt?.category_streak, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsed default config is usable as CategoriesConfig", () => {
  const config: CategoriesConfig = parseCategoriesConfig(baseConfig());
  assert.equal(config.categories.length, 2);
});

test("parseCategoriesConfig accepts collection:<name> selectors in allow and deny", () => {
  const raw = baseConfig();
  raw.categories[0].tools = { allow: ["browser", "collection:research_set", "collection:col_aaaaaaaaaaaa"], deny: ["collection:dangerous_set"] };
  const config = parseCategoriesConfig(raw);
  assert.deepEqual(config.categories[0].tools, {
    allow: ["browser", "collection:research_set", "collection:col_aaaaaaaaaaaa"],
    deny: ["collection:dangerous_set"],
  });
  // Malformed collection selectors are still rejected.
  for (const bad of ["collection:", "collection:UPPER", "collection:a b", "collection:*", "collections:x"]) {
    const invalid = baseConfig();
    invalid.categories[0].tools = { allow: [bad] };
    assert.throws(() => parseCategoriesConfig(invalid), /invalid tool name/);
  }
});

test("filterTools expands collection selectors to live member tools", () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-cat-col-"));
  try {
    const collections = new CollectionRegistry(dir);
    const set = collections.create(
      { name: "research_set", description: "Dynamic research tools." },
      { scope: "global", rootId: null, taskId: null, origin: "human" },
      { toolIds: ["tl_aaaaaaaaaaaa", "tl_bbbbbbbbbbbb"] },
    );
    const tools = [
      tool("builtin:browser", "browser"),
      tool("builtin:approvals", "approvals"),
      tool("tl_aaaaaaaaaaaa", "member_one"),
      tool("tl_bbbbbbbbbbbb", "member_two"),
      tool("tl_cccccccccccc", "outsider"),
    ];

    // Allow by collection name: members + the always-kept approvals gate.
    assert.deepEqual(
      filterTools(tools, category({ allow: ["collection:research_set"] }), collections).map((t) => t.manifest.name),
      ["approvals", "member_one", "member_two"],
    );
    // Allow by collection id works too.
    assert.deepEqual(
      filterTools(tools, category({ allow: [`collection:${set.id}`] }), collections).map((t) => t.manifest.name),
      ["approvals", "member_one", "member_two"],
    );
    // Deny by collection removes every member but never approvals.
    assert.deepEqual(
      filterTools(tools, category({ allow: "*", deny: ["collection:research_set"] }), collections).map((t) => t.manifest.name),
      ["browser", "approvals", "outsider"],
    );
    // Live membership: a tool added after the category was saved is picked up.
    collections.addMember(set.id, "tl_cccccccccccc");
    assert.deepEqual(
      filterTools(tools, category({ allow: ["collection:research_set"] }), collections).map((t) => t.manifest.name),
      ["approvals", "member_one", "member_two", "outsider"],
    );
    // Unknown collections fail closed in allow (grant nothing).
    assert.deepEqual(
      filterTools(tools, category({ allow: ["collection:does_not_exist"] }), collections).map((t) => t.manifest.name),
      ["approvals"],
    );
    // Without a registry, collection selectors match nothing (never throw).
    assert.deepEqual(
      filterTools(tools, category({ allow: ["collection:research_set"] })).map((t) => t.manifest.name),
      ["approvals"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
