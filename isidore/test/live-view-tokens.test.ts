import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  LiveViewTokenRegistry,
  type LiveViewTokenPayload,
} from "../src/live-view-tokens.ts";

function decodePayload(token: string): LiveViewTokenPayload {
  const [encoded] = token.split(".");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as LiveViewTokenPayload;
}

test("issues a signed token with the expected payload and verifies it for its task", () => {
  let now = 1_700_000_000_000;
  const registry = new LiveViewTokenRegistry({ secret: "test-secret", now: () => now });
  const { token, expiresAt } = registry.issue({
    taskId: "t_abc",
    rootId: "t_root",
    mode: "view",
    ttlSeconds: 60,
  });
  const parts = token.split(".");
  assert.equal(parts.length, 2);
  const payload = decodePayload(token);
  assert.equal(payload.taskId, "t_abc");
  assert.equal(payload.rootId, "t_root");
  assert.equal(payload.mode, "view");
  assert.equal(payload.exp, Math.floor(now / 1000) + 60);
  assert.ok(payload.jti.length > 0);
  assert.equal(expiresAt, payload.exp * 1000);

  const expectedSig = createHmac("sha256", "test-secret")
    .update(parts[0])
    .digest("base64url");
  assert.equal(parts[1], expectedSig);

  assert.deepEqual(registry.verify(token, "t_abc"), payload);
  assert.equal(registry.verify(token, "t_other"), null, "cross-task replay rejected");
});

test("rejects tampered, malformed and unknown-secret tokens", () => {
  const now = 1_700_000_000_000;
  const registry = new LiveViewTokenRegistry({ secret: "one", now: () => now });
  const other = new LiveViewTokenRegistry({ secret: "two", now: () => now });
  const { token } = registry.issue({ taskId: "t1", rootId: "t1", mode: "view", ttlSeconds: 60 });
  assert.equal(other.verify(token, "t1"), null);
  assert.equal(registry.verify("not-a-token", "t1"), null);
  assert.equal(registry.verify(`${token}x`, "t1"), null);
  assert.equal(registry.verify("", "t1"), null);

  const [encoded, sig] = token.split(".");
  const tampered = `${encoded.slice(0, -1)}${encoded.endsWith("A") ? "B" : "A"}.${sig}`;
  assert.equal(registry.verify(tampered, "t1"), null);
});

test("clamps ttlSeconds to [10, 900] and expires strictly after exp", () => {
  let now = 1_700_000_000_000;
  const registry = new LiveViewTokenRegistry({ secret: "s", now: () => now });
  const short = decodePayload(
    registry.issue({ taskId: "t1", rootId: "t1", mode: "view", ttlSeconds: 1 }).token,
  );
  assert.equal(short.exp, Math.floor(now / 1000) + 10);
  const long = decodePayload(
    registry.issue({ taskId: "t1", rootId: "t1", mode: "view", ttlSeconds: 5000 }).token,
  );
  assert.equal(long.exp, Math.floor(now / 1000) + 900);

  const { token } = registry.issue({ taskId: "t1", rootId: "t1", mode: "view", ttlSeconds: 10 });
  assert.ok(registry.verify(token, "t1"));
  now += 9_000;
  assert.ok(registry.verify(token, "t1"), "still valid before exp");
  now += 1_000;
  assert.equal(registry.verify(token, "t1"), null, "expired at exp");
  now += 1_000;
  assert.equal(registry.verify(token, "t1"), null);
});

test("control tokens require an active handoff at issue and verification time", () => {
  let active = false;
  const registry = new LiveViewTokenRegistry({
    secret: "s",
    now: () => 1_700_000_000_000,
    isHandoffActive: (taskId) => active && taskId === "t1",
  });
  assert.throws(
    () => registry.issue({ taskId: "t1", rootId: "t1", mode: "control" }),
    /control token requires an active handoff/,
  );

  active = true;
  const { token } = registry.issue({ taskId: "t1", rootId: "t1", mode: "control" });
  assert.equal(registry.verify(token, "t1")?.mode, "control");

  active = false;
  assert.equal(registry.verify(token, "t1"), null, "control token stops when handoff ends");

  // View tokens remain valid across handoff state changes.
  const view = registry.issue({ taskId: "t1", rootId: "t1", mode: "view" }).token;
  assert.equal(registry.verify(view, "t1")?.mode, "view");
});

test("uses a random per-registry secret when omitted or empty", () => {
  const a = new LiveViewTokenRegistry({ now: () => 1_700_000_000_000 });
  const b = new LiveViewTokenRegistry({ secret: "", now: () => 1_700_000_000_000 });
  const c = new LiveViewTokenRegistry({ secret: "", now: () => 1_700_000_000_000 });
  const payload = { taskId: "t1", rootId: "t1", mode: "view" as const, ttlSeconds: 60 };
  const ta = a.issue(payload).token;
  const tb = b.issue(payload).token;
  const tc = c.issue(payload).token;
  assert.ok(a.verify(ta, "t1"));
  assert.ok(b.verify(tb, "t1"));
  assert.equal(a.verify(tb, "t1"), null);
  assert.equal(b.verify(tc, "t1"), null);
});

test("skipHandoffCheck verifies an otherwise-disabled control token", () => {
  let active = true;
  const registry = new LiveViewTokenRegistry({
    secret: "s",
    now: () => 1_700_000_000_000,
    isHandoffActive: () => active,
  });
  const { token } = registry.issue({ taskId: "t1", rootId: "t1", mode: "control" });
  active = false;
  assert.equal(registry.verify(token, "t1"), null);
  const payload = registry.verify(token, "t1", { skipHandoffCheck: true });
  assert.equal(payload?.mode, "control");
  assert.equal(payload?.taskId, "t1");
  // A different task binding still fails even with the escape hatch.
  assert.equal(registry.verify(token, "t2", { skipHandoffCheck: true }), null);
});

function signRawPayload(secret: string, raw: string): string {
  const encoded = Buffer.from(raw, "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

test("rejects correctly signed but malformed payload shapes", () => {
  const registry = new LiveViewTokenRegistry({
    secret: "shape-secret",
    now: () => 1_700_000_000_000,
  });
  const base = {
    taskId: "t1",
    rootId: "t1",
    mode: "view",
    exp: 1_700_000_100,
    jti: "abc",
  };
  const malformed: unknown[] = [
    [],
    null,
    "view",
    { ...base, mode: "admin" },
    { ...base, taskId: 123 },
    { ...base, rootId: null },
    { ...base, exp: "soon" },
    { ...base, exp: null },
    { ...base, jti: 9 },
  ];
  for (const payload of malformed) {
    assert.equal(
      registry.verify(signRawPayload("shape-secret", JSON.stringify(payload)), "t1"),
      null,
      JSON.stringify(payload),
    );
  }
  assert.equal(registry.verify(signRawPayload("shape-secret", "{not json"), "t1"), null);
  assert.equal(
    registry.verify(signRawPayload("shape-secret", JSON.stringify(base)), "t1")?.jti,
    "abc",
  );
});
