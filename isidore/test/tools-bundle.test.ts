/**
 * Tool bundles (`isidore.tools.bundle/v1`): GET /api/tools/export and
 * POST /api/tools/import are ADMIN-ONLY like every other /api/tools route.
 *
 * A bundle is self-contained (command/extension sources live inside the
 * manifest) and round-trips through the same whitelisted authoring path, so:
 *  - import can never smuggle id/version/scope/provenance/ownership,
 *  - imported tools are ACTIVE GLOBAL human-authored tools,
 *  - credential bindings, collections and approvals are NOT imported (they are
 *    human grants pinned to a reviewed version + source hash, so the target
 *    instance reviews and binds locally),
 *  - `dry_run` validates without writing and `on_existing=skip` makes a second
 *    import idempotent.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toolCacheDir, type Settings } from "../src/config.ts";
import { createApp } from "../src/server.ts";

const ADMIN = "test-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function settingsFor(dir: string): Settings {
  const workerScript = join(dir, "worker.sh");
  writeFileSync(workerScript, "#!/bin/sh\ncat > request.json\nprintf 'ok\\n'\n");
  return {
    stateDir: join(dir, "state"),
    host: "127.0.0.1",
    port: 0,
    token: ADMIN,
    model: null,
    workerScript,
    workerBin: "sh",
    piMode: "print",
    maxWorkers: 2,
    timeout: null,
    maxOutput: 200_000,
    schedulerUrl: null,
    schedulerToken: null,
    schedulerTokenFile: null,
    telegramToken: null,
    telegramChats: new Set(),
    telegramWebhookUrl: null,
    telegramWebhookSecret: null,
    sandboxBin: null,
    unsafeNoSandbox: true,
    toolsUrl: null,
  };
}

type App = Awaited<ReturnType<typeof createApp>>["app"];
type Tokens = Awaited<ReturnType<typeof createApp>>["tokens"];

async function makeTask(app: App, prompt: string): Promise<any> {
  const created = await app.inject({ method: "POST", url: "/api/tasks", headers: adminAuth, payload: { prompt, origin: "web" } });
  assert.equal(created.statusCode, 202);
  const id = created.json().id;
  for (let i = 0; i < 250; i++) {
    const response = await app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: adminAuth });
    const task = response.json();
    if (task.done) return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("task did not finish");
}

/** A REAL conversation exists, so its task token is accepted by resolveAuth. */
async function taskToken(app: App, tokens: Tokens): Promise<string> {
  const task = await makeTask(app, "bundle test conversation");
  return tokens.issue(task);
}

const commandBody = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  kind: "command",
  description: `bundled ${name}`,
  input_schema: { type: "object", properties: { x: { type: "string" } } },
  required_credentials: ["BUNDLE_TOKEN"],
  requires_approval: true,
  approval_timeout_seconds: 300,
  argv: ["run.sh", "{{x}}"],
  files: { "run.sh": "#!/bin/sh\necho hi\n" },
  timeout_seconds: 30,
  ...overrides,
});

async function createTool(app: App, body: Record<string, unknown>): Promise<any> {
  const response = await app.inject({ method: "POST", url: "/api/tools", headers: adminAuth, payload: body });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}

async function exportBundle(app: App, query = ""): Promise<any> {
  const response = await app.inject({ method: "GET", url: `/api/tools/export${query}`, headers: adminAuth });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

async function importBundle(app: App, bundle: unknown, query = ""): Promise<any> {
  const response = await app.inject({ method: "POST", url: `/api/tools/import${query}`, headers: adminAuth, payload: bundle as never });
  return response;
}

test("export/import are admin-only: no token, bogus token, and task tokens get 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-bundle-"));
  const { app, tokens } = await createApp(settingsFor(dir));
  try {
    const token = await taskToken(app, tokens);
    for (const headers of [{}, bearer("bogus"), bearer(token)]) {
      assert.equal((await app.inject({ method: "GET", url: "/api/tools/export", headers })).statusCode, 401);
      assert.equal(
        (await app.inject({ method: "POST", url: "/api/tools/import", headers, payload: { format: "isidore.tools.bundle/v1", tools: [] } })).statusCode,
        401,
      );
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export is self-contained and excludes human-owned grants; import round-trips it", async () => {
  const sourceDir = mkdtempSync(join(tmpdir(), "isidore-tools-bundle-src-"));
  const targetDir = mkdtempSync(join(tmpdir(), "isidore-tools-bundle-dst-"));
  const sourceSettings = settingsFor(sourceDir);
  const targetSettings = settingsFor(targetDir);
  const source = await createApp(sourceSettings);
  const target = await createApp(targetSettings);
  try {
    const cmd = await createTool(source.app, commandBody("bundle_cmd", { required_credentials: [] }));
    const mcp = await createTool(source.app, {
      name: "bundle_mcp",
      kind: "mcp",
      description: "bundled mcp",
      url: "https://example.test/mcp",
      headers: { authorization: "Bearer ${MCP_TOKEN}" },
      exposure: "deferred",
      timeout_seconds: 45,
    });
    const ext = await createTool(source.app, {
      name: "bundle_ext",
      kind: "extension",
      description: "bundled extension",
      entry: "main.ts",
      files: { "main.ts": "export default () => {};\n", "lib/helper.ts": "export const x = 1;\n" },
    });

    // A human binding exists on the source and must NOT travel in the bundle.
    assert.equal(
      (
        await source.app.inject({
          method: "PUT",
          url: "/api/credentials/bundle_secret",
          headers: adminAuth,
          payload: { value: "s3cret-value-long-enough", kind: "secret" },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await source.app.inject({
          method: "PUT",
          url: `/api/tools/${cmd.index.id}/credentials`,
          headers: adminAuth,
          payload: { expected_version: 1, env: { BUNDLE_TOKEN: "bundle_secret" } },
        })
      ).statusCode,
      200,
    );

    const bundle = await exportBundle(source.app);
    assert.equal(bundle.format, "isidore.tools.bundle/v1");
    assert.equal(bundle.tools.length, 3);
    assert.equal(bundle.source.tool_count, 3);
    const byName = new Map(bundle.tools.map((tool: any) => [tool.name, tool]));
    // Sources travel inline, so no /state access is needed on the target.
    assert.equal(byName.get("bundle_cmd").manifest.command.files["run.sh"], "#!/bin/sh\necho hi\n");
    // Command sources are not duplicated into import.files: the manifest already
    // carries them, so the bundle stays half the size.
    assert.equal(byName.get("bundle_cmd").import.files["run.sh"], "#!/bin/sh\necho hi\n");
    assert.deepEqual(byName.get("bundle_cmd").import.files, byName.get("bundle_cmd").manifest.command.files);
    assert.equal(Object.keys(byName.get("bundle_cmd").manifest.command.files).length, 1);
    // Extension sources are not in the manifest: export carries them in import.files.
    assert.equal(byName.get("bundle_ext").manifest.files, undefined);
    assert.equal(byName.get("bundle_ext").import.files["lib/helper.ts"], "export const x = 1;\n");
    assert.equal(byName.get("bundle_ext").import.entry, "main.ts");
    // The ready-to-POST body never carries server-derived fields.
    for (const entry of bundle.tools) {
      assert.equal(entry.import.id, undefined);
      assert.equal(entry.import.version, undefined);
      assert.equal(entry.import.scope, undefined);
      assert.equal(entry.import.provenance, undefined);
      assert.equal(entry.import.ownership, undefined);
      assert.equal(entry.import.name, entry.name);
    }
    // Grants and secrets are absent by construction.
    assert.equal(JSON.stringify(bundle).includes("bundle_secret"), false);
    assert.equal(JSON.stringify(bundle).includes("s3cret-value-long-enough"), false);

    // Import into a different instance: all three are recreated as globals.
    const report = (await importBundle(target.app, bundle)).json();
    assert.equal(report.ok, true);
    assert.equal(report.created.length, 3);
    assert.equal(report.failed.length, 0);
    assert.deepEqual(report.created.map((c: any) => c.name).sort(), ["bundle_cmd", "bundle_ext", "bundle_mcp"]);

    const listed = (await target.app.inject({ method: "GET", url: "/api/tools", headers: adminAuth })).json().tools;
    assert.equal(listed.length, 3);
    for (const entry of listed) {
      assert.equal(entry.index.scope, "global");
      assert.equal(entry.index.status, "active");
      assert.equal(entry.manifest.provenance.origin, "human");
      assert.equal(entry.manifest.name, entry.index.name);
    }
    // Command/extension sources were staged under the target's admin cache.
    const importedCmd = report.created.find((c: any) => c.name === "bundle_cmd");
    assert.ok(existsSync(join(toolCacheDir(targetSettings), "admin", importedCmd.id, "1", "run.sh")));
    // Approval flags and credential requests travel; bindings do not.
    const importedCmdEntry = listed.find((entry: any) => entry.manifest.name === "bundle_cmd");
    // The declarative approval gate and its budget travel with the tool.
    assert.equal(importedCmdEntry.manifest.requires_approval, true);
    assert.equal(importedCmdEntry.manifest.approval_timeout_seconds, 300);
    const importedMcpEntry = listed.find((entry: any) => entry.manifest.name === "bundle_mcp");
    assert.equal(importedMcpEntry.manifest.mcp.exposure, "deferred");
    assert.equal(importedMcpEntry.manifest.mcp.timeout, 45);
    const binding = (
      await target.app.inject({ method: "GET", url: `/api/tools/${importedCmd.id}/credentials`, headers: adminAuth })
    ).json();
    assert.equal(binding.binding, null);

    // Idempotent re-import: names already exist -> skipped, nothing failed.
    const again = (await importBundle(target.app, bundle)).json();
    assert.equal(again.ok, true);
    assert.equal(again.created.length, 0);
    assert.equal(again.skipped.length, 3);
    // on_existing=fail reports the same collisions as failures without writing.
    const strict = (await importBundle(target.app, bundle, "?on_existing=fail")).json();
    assert.equal(strict.ok, false);
    assert.equal(strict.failed.length, 3);
    assert.equal((await target.app.inject({ method: "GET", url: "/api/tools", headers: adminAuth })).json().tools.length, 3);
    assert.ok(cmd.index.id && mcp.index.id && ext.index.id);
  } finally {
    await source.app.close();
    await target.app.close();
    rmSync(sourceDir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test("dry_run validates without writing; ids filter narrows the export; bad input is rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isidore-tools-bundle-dry-"));
  const { app } = await createApp(settingsFor(dir));
  try {
    const one = await createTool(app, commandBody("dry_a"));
    await createTool(app, commandBody("dry_b", { argv: ["run.sh"], files: { "run.sh": "#!/bin/sh\ntrue\n" } }));

    const single = await exportBundle(app, `?ids=${one.index.id}`);
    assert.equal(single.tools.length, 1);
    assert.equal(single.tools[0].name, "dry_a");
    assert.equal((await app.inject({ method: "GET", url: "/api/tools/export?ids=tl_nope", headers: adminAuth })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/api/tools/export?ids=", headers: adminAuth })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/tools/export?scope=nope", headers: adminAuth })).statusCode, 400);

    // Import into the SAME instance with different names would collide, so
    // dry-run against a fresh app proves nothing is written either way.
    const targetDir = mkdtempSync(join(tmpdir(), "isidore-tools-bundle-dry2-"));
    const target = await createApp(settingsFor(targetDir));
    try {
      const bundle = await exportBundle(app);
      const planned = (await importBundle(target.app, bundle, "?dry_run=1")).json();
      assert.equal(planned.dry_run, true);
      assert.equal(planned.created.length, 0);
      assert.equal(planned.planned.length, 2);
      assert.equal((await target.app.inject({ method: "GET", url: "/api/tools", headers: adminAuth })).json().tools.length, 0);

      // Unknown fields and non-global scope are refused per entry, not 500.
      const tampered = JSON.parse(JSON.stringify(bundle));
      tampered.tools[0].import.id = "tl_smuggled";
      tampered.tools[1].import.scope = "conversation";
      const refused = (await importBundle(target.app, tampered)).json();
      assert.equal(refused.ok, false);
      assert.equal(refused.created.length, 0);
      assert.equal(refused.failed.length, 2);
      assert.match(refused.failed.map((f: any) => f.error).join(" "), /unknown field: id/);
      assert.match(refused.failed.map((f: any) => f.error).join(" "), /admin creates global tools/);

      // A body that is not a bundle is a plain 400.
      assert.equal((await importBundle(target.app, { format: "something/else", tools: [] })).statusCode, 400);
      assert.equal((await importBundle(target.app, {} as never)).statusCode, 400);
      assert.equal((await importBundle(target.app, [] as never)).statusCode, 400);
      assert.equal((await target.app.inject({ method: "GET", url: "/api/tools/export?status=bogus", headers: adminAuth })).statusCode, 400);
    } finally {
      await target.app.close();
      rmSync(targetDir, { recursive: true, force: true });
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
