/**
 * Short-lived signed tokens for the browser live view (noVNC).
 *
 * The embedding UI never sees the admin token when it loads a live view: the
 * admin mints a task-scoped token with mode `view` or `control`, and the VNC
 * reverse proxy verifies it on the WebSocket upgrade. `control` tokens are
 * additionally gated on an active human handoff, checked both at issue time
 * and at verification time, so a control token stops working the moment the
 * handoff ends.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type LiveViewMode = "view" | "control";

export interface LiveViewTokenPayload {
  taskId: string;
  rootId: string;
  mode: LiveViewMode;
  /** Expiry as Unix seconds. */
  exp: number;
  jti: string;
}

export interface LiveViewTokenIssueInput {
  taskId: string;
  rootId: string;
  mode: LiveViewMode;
  ttlSeconds?: number;
}

export interface LiveViewTokenIssueResult {
  token: string;
  /** Expiry as epoch milliseconds (the payload stores Unix seconds). */
  expiresAt: number;
}

export interface LiveViewTokenRegistryOptions {
  secret?: string;
  /** Clock injection in epoch milliseconds (defaults to Date.now). */
  now?: () => number;
  isHandoffActive?: (taskId: string) => boolean;
}

export const LIVE_VIEW_TTL_MIN_SECONDS = 10;
export const LIVE_VIEW_TTL_MAX_SECONDS = 900;
export const LIVE_VIEW_TTL_DEFAULT_SECONDS = 300;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isLiveViewMode(value: unknown): value is LiveViewMode {
  return value === "view" || value === "control";
}

export class LiveViewTokenRegistry {
  private readonly secret: string;
  private readonly now: () => number;
  private readonly isHandoffActive?: (taskId: string) => boolean;

  constructor(options: LiveViewTokenRegistryOptions = {}) {
    this.secret = options.secret && options.secret.length > 0
      ? options.secret
      : randomBytes(32).toString("hex");
    this.now = options.now ?? Date.now;
    this.isHandoffActive = options.isHandoffActive;
  }

  issue(input: LiveViewTokenIssueInput): LiveViewTokenIssueResult {
    const rawTtl = input.ttlSeconds;
    const ttl = typeof rawTtl === "number" && Number.isFinite(rawTtl)
      ? Math.min(
          LIVE_VIEW_TTL_MAX_SECONDS,
          Math.max(LIVE_VIEW_TTL_MIN_SECONDS, Math.round(rawTtl)),
        )
      : LIVE_VIEW_TTL_DEFAULT_SECONDS;
    if (input.mode === "control" && this.isHandoffActive && !this.isHandoffActive(input.taskId)) {
      throw new Error("control token requires an active handoff");
    }
    const nowSec = Math.floor(this.now() / 1000);
    const payload: LiveViewTokenPayload = {
      taskId: input.taskId,
      rootId: input.rootId,
      mode: input.mode,
      exp: nowSec + ttl,
      jti: randomBytes(16).toString("hex"),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.secret).update(encoded).digest("base64url");
    return { token: `${encoded}.${sig}`, expiresAt: payload.exp * 1000 };
  }

  /**
   * Verify signature, task binding and expiry. Returns the payload or null.
   *
   * The optional `options` is an internal escape hatch for the VNC proxy so it
   * can distinguish a valid-but-currently-disabled control token (403) from a
   * missing/invalid one (401); normal callers keep the handoff gate.
   */
  verify(
    token: string,
    expectedTaskId: string,
    options: { skipHandoffCheck?: boolean } = {},
  ): LiveViewTokenPayload | null {
    if (typeof token !== "string" || typeof expectedTaskId !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encoded, signature] = parts;
    if (!encoded || !signature) return null;
    if (!BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(signature)) return null;

    const expected = createHmac("sha256", this.secret).update(encoded).digest("base64url");
    const givenBuf = Buffer.from(signature, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (givenBuf.length !== expectedBuf.length || !timingSafeEqual(givenBuf, expectedBuf)) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const value = parsed as Partial<LiveViewTokenPayload>;
    if (
      typeof value.taskId !== "string" ||
      typeof value.rootId !== "string" ||
      !isLiveViewMode(value.mode) ||
      typeof value.exp !== "number" ||
      !Number.isFinite(value.exp) ||
      typeof value.jti !== "string"
    ) {
      return null;
    }
    if (value.taskId !== expectedTaskId) return null;
    const nowSec = Math.floor(this.now() / 1000);
    if (!(value.exp > nowSec)) return null;
    if (
      value.mode === "control" &&
      !options.skipHandoffCheck &&
      this.isHandoffActive &&
      !this.isHandoffActive(expectedTaskId)
    ) {
      return null;
    }
    return {
      taskId: value.taskId,
      rootId: value.rootId,
      mode: value.mode,
      exp: value.exp,
      jti: value.jti,
    };
  }
}
