/**
 * Task-scoped VNC WebSocket reverse proxy.
 *
 * noVNC in the isidore UI connects to
 * `/api/tasks/<taskId>/browser/vnc/ws?token=<live-view-token>`. The browser
 * container's `/vnc/ws` tunnel is loopback-only and requires
 * `X-Browser-Control-Secret`; this proxy authenticates the UI side (signed
 * live-view token or admin auth), injects the control secret upstream, and
 * relays the WebSocket byte stream raw.
 *
 * Task capability tokens (`TokenRegistry`) deliberately do NOT grant VNC
 * access: an agent holding its own task token must never be able to open or
 * control the human live view. Control tokens are accepted only while a
 * handoff is active, and `closeControlSockets(taskId)` tears them down the
 * moment a handoff ends.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { TOKEN_COOKIE, secretEquals } from "./auth.ts";
import type { LiveViewTokenPayload, LiveViewTokenRegistry } from "./live-view-tokens.ts";
import type { TokenRegistry } from "./tokens.ts";

export interface VncProxyOptions {
  liveViewTokens: LiveViewTokenRegistry;
  tokens: TokenRegistry;
  adminToken: string;
  getUpstreamUrl: (taskId: string) => string | null;
  controlSecret?: string;
  controlSecretFile?: string | null;
  isHandoffActive?: (taskId: string) => boolean;
}

export interface VncProxyController {
  closeControlSockets(taskId: string): void;
}

const VNC_PATH_RE = /^\/api\/tasks\/([^/]+)\/browser\/vnc\/ws$/;
const MAX_WS_FRAME_BYTES = 64 * 1024 * 1024;

export interface ViewOnlyGuardOptions {
  /** Called with each complete, allowed client WebSocket frame (raw bytes). */
  onForward?: (frame: Buffer) => void;
  /** Called once when a forbidden RFB client message or malformed frame arrives. */
  onViolation?: (reason: string) => void;
}

export interface ViewOnlyGuard {
  /** Feed bytes received from the WebSocket client. */
  feed(chunk: Buffer | Uint8Array): void;
}

/**
 * Inspect a browser client's WebSocket stream and enforce RFB view-only input.
 *
 * Client WebSocket frames are unmasked and buffered until complete. Once a
 * binary/continuation frame is complete, its RFB client bytes are validated
 * before the original (still masked) frame is forwarded upstream. Allowed RFB
 * messages are SetPixelFormat (0), SetEncodings (2) and
 * FramebufferUpdateRequest (3). Any input message (KeyEvent 4, PointerEvent 5,
 * ClientCutText 6) or unknown message type triggers `onViolation` and the frame
 * is never forwarded.
 */
export function createViewOnlyGuard(options: ViewOnlyGuardOptions = {}): ViewOnlyGuard {
  type RfbPhase = "version" | "security" | "vnc-auth" | "client-init" | "messages";
  let buffered = Buffer.alloc(0);
  let violated = false;
  let phase: RfbPhase = "version";
  let versionBytes = 0;
  let authRemaining = 0;
  let messageType: number | null = null;
  let messageRemaining = 0;
  let setEncodingsHeader: number[] = [];
  let violationReason: string | null = null;

  const violate = (reason: string): false => {
    if (violationReason === null) violationReason = reason;
    return false;
  };

  const consumeRfbByte = (byte: number): boolean => {
    if (phase === "version") {
      versionBytes += 1;
      if (versionBytes === 12) phase = "security";
      return true;
    }
    if (phase === "security") {
      if (byte === 0x01 || byte === 0x10) {
        // None, or Tight/VeNCrypt kept simple as a one-byte security choice.
        phase = "client-init";
        return true;
      }
      if (byte === 0x02) {
        // VNCAuth: allow the 16-byte challenge response before ClientInit.
        phase = "vnc-auth";
        authRemaining = 16;
        return true;
      }
      return violate(`unsupported RFB security type ${byte}`);
    }
    if (phase === "vnc-auth") {
      authRemaining -= 1;
      if (authRemaining <= 0) phase = "client-init";
      return true;
    }
    if (phase === "client-init") {
      phase = "messages";
      messageType = null;
      messageRemaining = 0;
      setEncodingsHeader = [];
      return true;
    }

    // RFB client-to-server message phase.
    if (messageType === null) {
      if (byte === 0) {
        // SetPixelFormat: 20 bytes total.
        messageType = 0;
        messageRemaining = 19;
        return true;
      }
      if (byte === 2) {
        // SetEncodings: 4-byte header, then number_of_encodings * 4 bytes.
        messageType = 2;
        setEncodingsHeader = [byte];
        messageRemaining = 0;
        return true;
      }
      if (byte === 3) {
        // FramebufferUpdateRequest: 10 bytes total.
        messageType = 3;
        messageRemaining = 9;
        return true;
      }
      // KeyEvent (4), PointerEvent (5), ClientCutText (6) and any unknown
      // message type are forbidden on view-only connections.
      return violate(`forbidden RFB client message type ${byte}`);
    }
    if (messageType === 2 && setEncodingsHeader.length < 4) {
      setEncodingsHeader.push(byte);
      if (setEncodingsHeader.length === 4) {
        const count = (setEncodingsHeader[2] << 8) | setEncodingsHeader[3];
        messageRemaining = count * 4;
        if (messageRemaining === 0) {
          messageType = null;
          setEncodingsHeader = [];
        }
      }
      return true;
    }
    messageRemaining -= 1;
    if (messageRemaining <= 0) {
      messageType = null;
      messageRemaining = 0;
      setEncodingsHeader = [];
    }
    return true;
  };

  const inspectRfbPayload = (payload: Buffer): boolean => {
    for (const byte of payload) {
      if (!consumeRfbByte(byte)) return false;
    }
    return true;
  };

  const reject = (reason: string): void => {
    if (violated) return;
    violated = true;
    buffered = Buffer.alloc(0);
    options.onViolation?.(reason);
  };

  return {
    feed(chunk: Buffer | Uint8Array): void {
      if (violated) return;
      const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffered = buffered.length === 0 ? Buffer.from(input) : Buffer.concat([buffered, input]);

      while (!violated) {
        if (buffered.length < 2) return;
        const b0 = buffered[0];
        const b1 = buffered[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;
        let headerLen = 2;
        let payloadLen = 0;
        if (len7 <= 125) {
          payloadLen = len7;
        } else if (len7 === 126) {
          if (buffered.length < 4) return;
          payloadLen = buffered.readUInt16BE(2);
          headerLen = 4;
        } else {
          if (buffered.length < 10) return;
          const big = buffered.readBigUInt64BE(2);
          if (big > BigInt(MAX_WS_FRAME_BYTES)) {
            reject("WebSocket frame too large");
            return;
          }
          payloadLen = Number(big);
          headerLen = 10;
        }
        if (payloadLen > MAX_WS_FRAME_BYTES) {
          reject("WebSocket frame too large");
          return;
        }
        if (masked) headerLen += 4;
        if (buffered.length < headerLen) return;
        const total = headerLen + payloadLen;
        if (buffered.length < total) return;

        const raw = buffered.subarray(0, total);
        let payload = buffered.subarray(headerLen, total);
        if (masked) {
          const mask = buffered.subarray(headerLen - 4, headerLen);
          const unmasked = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i++) {
            unmasked[i] = payload[i] ^ mask[i & 3];
          }
          payload = unmasked;
        }
        buffered = buffered.subarray(total);

        if (opcode === 0x8 || opcode === 0x9 || opcode === 0xa) {
          // Ping/pong/close control frames pass through untouched.
          options.onForward?.(Buffer.from(raw));
          continue;
        }
        if (opcode !== 0x0 && opcode !== 0x2) {
          reject(`unsupported WebSocket opcode ${opcode}`);
          return;
        }
        if (!inspectRfbPayload(payload)) {
          reject(violationReason ?? "forbidden RFB client message");
          return;
        }
        options.onForward?.(Buffer.from(raw));
      }
    },
  };
}

function headerFirst(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function readCookie(header: string | undefined, name: string): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

function stripCrlf(value: string): string {
  return value.replace(/[\r\n]/g, "");
}

type VncAuth = { kind: "live"; payload: LiveViewTokenPayload } | { kind: "admin" };

function authenticate(
  req: IncomingMessage,
  url: URL,
  taskId: string,
  opts: VncProxyOptions,
): { auth: VncAuth } | { status: 401 | 403; text: string } {
  const queryToken = url.searchParams.get("token") ?? undefined;
  let live: LiveViewTokenPayload | null = null;
  if (queryToken) {
    // When the proxy owns the handoff gate, ask the registry to verify the
    // signature/expiry/task binding without its own gate so an inactive
    // control token is rejected as 403 (not conflated with a bad token 401).
    live = opts.liveViewTokens.verify(
      queryToken,
      taskId,
      opts.isHandoffActive ? { skipHandoffCheck: true } : {},
    );
  }
  if (live) {
    if (live.mode === "control" && opts.isHandoffActive && !opts.isHandoffActive(taskId)) {
      return { status: 403, text: "Forbidden" };
    }
    return { auth: { kind: "live", payload: live } };
  }

  const authHeader = headerFirst(req.headers.authorization);
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length);
    if (opts.adminToken && secretEquals(bearer, opts.adminToken)) {
      return { auth: { kind: "admin" } };
    }
  }
  if (queryToken && opts.adminToken && secretEquals(queryToken, opts.adminToken)) {
    return { auth: { kind: "admin" } };
  }
  const cookieToken = readCookie(headerFirst(req.headers.cookie), TOKEN_COOKIE);
  if (cookieToken && opts.adminToken && secretEquals(cookieToken, opts.adminToken)) {
    return { auth: { kind: "admin" } };
  }
  return { status: 401, text: "Unauthorized" };
}

export function registerVncProxy(app: FastifyInstance, opts: VncProxyOptions): VncProxyController {
  const activeControlSockets = new Map<string, Set<Duplex>>();
  const resolveControlSecret = (): string => {
    if (opts.controlSecret) return opts.controlSecret;
    if (opts.controlSecretFile) {
      try {
        return readFileSync(opts.controlSecretFile, "utf8").trim();
      } catch {
        return "";
      }
    }
    return "";
  };

  const trackControlSocket = (taskId: string, socket: Duplex): void => {
    let set = activeControlSockets.get(taskId);
    if (!set) {
      set = new Set();
      activeControlSockets.set(taskId, set);
    }
    set.add(socket);
  };

  const untrackControlSocket = (taskId: string, socket: Duplex): void => {
    const set = activeControlSockets.get(taskId);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) activeControlSockets.delete(taskId);
  };

  /** Immediately destroy every control-mode VNC tunnel for `taskId` (instance scope). */
  const closeControlSockets = (taskId: string): void => {
    const sockets = activeControlSockets.get(taskId);
    if (!sockets) return;
    activeControlSockets.delete(taskId);
    for (const socket of [...sockets]) {
      try {
        socket.destroy();
      } catch {
        // already closed
      }
    }
  };

  app.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return;
    }
    const match = VNC_PATH_RE.exec(url.pathname);
    if (!match) return; // leave unrelated upgrade listeners alone

    let taskId: string;
    try {
      taskId = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (!taskId) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    const authResult = authenticate(req, url, taskId, opts);
    if (!("auth" in authResult)) {
      rejectUpgrade(socket, authResult.status, authResult.text);
      return;
    }

    let tracked = false;
    const viewOnly =
      authResult.auth.kind === "live" && authResult.auth.payload.mode === "view";
    if (
      authResult.auth.kind === "live" &&
      authResult.auth.payload.mode === "control"
    ) {
      trackControlSocket(taskId, socket);
      tracked = true;
      socket.once("close", () => untrackControlSocket(taskId, socket));
    }

    const upstreamRaw = opts.getUpstreamUrl(taskId);
    if (!upstreamRaw) {
      if (tracked) untrackControlSocket(taskId, socket);
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(upstreamRaw);
    } catch {
      if (tracked) untrackControlSocket(taskId, socket);
      rejectUpgrade(socket, 502, "Bad Gateway");
      return;
    }
    if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
      if (tracked) untrackControlSocket(taskId, socket);
      rejectUpgrade(socket, 502, "Bad Gateway");
      return;
    }

    const wsKey = headerFirst(req.headers["sec-websocket-key"]);
    if (!wsKey) {
      if (tracked) untrackControlSocket(taskId, socket);
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const wsVersion = headerFirst(req.headers["sec-websocket-version"]) ?? "13";
    const wsProtocol = headerFirst(req.headers["sec-websocket-protocol"]);

    const isTls = upstreamUrl.protocol === "https:";
    const hostname = upstreamUrl.hostname.replace(/^\[|\]$/g, "");
    const port = upstreamUrl.port
      ? Number(upstreamUrl.port)
      : isTls
        ? 443
        : 80;
    const basePath = upstreamUrl.pathname.replace(/\/+$/, "");

    socket.pause();
    let upstream: net.Socket;
    try {
      upstream = isTls
        ? tls.connect({ host: hostname, port })
        : net.connect({ host: hostname, port });
    } catch {
      if (tracked) untrackControlSocket(taskId, socket);
      rejectUpgrade(socket, 502, "Bad Gateway");
      return;
    }

    let settled = false;
    let failed = false;
    let closed = false;
    let upstreamBuffer = Buffer.alloc(0);

    const untrack = (): void => {
      if (!tracked) return;
      tracked = false;
      untrackControlSocket(taskId, socket);
    };
    const closeBoth = (): void => {
      if (closed) return;
      closed = true;
      untrack();
      try {
        socket.destroy();
      } catch {
        // already closed
      }
      try {
        upstream.destroy();
      } catch {
        // already closed
      }
    };
    const fail = (status: number, text: string): void => {
      if (settled) {
        closeBoth();
        return;
      }
      settled = true;
      failed = true;
      untrack();
      const response = `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
      try {
        socket.end(response, () => {
          try {
            socket.destroy();
          } catch {
            // already closed
          }
        });
      } catch {
        try {
          socket.destroy();
        } catch {
          // already closed
        }
      }
      try {
        upstream.destroy();
      } catch {
        // already closed
      }
    };

    upstream.setTimeout(5000, () => fail(504, "Gateway Timeout"));
    upstream.on("error", () => {
      if (!settled) fail(502, "Bad Gateway");
      else if (!failed) closeBoth();
    });
    upstream.on("close", () => {
      if (!settled) fail(502, "Bad Gateway");
      else if (!failed) {
        untrack();
        try {
          socket.destroy();
        } catch {
          // already closed
        }
      }
    });
    socket.on("error", () => {
      if (!settled) fail(502, "Bad Gateway");
      else if (!failed) closeBoth();
    });
    socket.on("close", () => {
      untrack();
      closed = true;
      try {
        upstream.destroy();
      } catch {
        // already closed
      }
    });
    socket.on("end", () => {
      closeBoth();
    });

    const connectEvent = isTls ? "secureConnect" : "connect";
    upstream.once(connectEvent, () => {
      const host = upstreamUrl.host;
      const lines = [
        `GET ${basePath}/vnc/ws HTTP/1.1`,
        `Host: ${stripCrlf(host)}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${stripCrlf(wsKey)}`,
        `Sec-WebSocket-Version: ${stripCrlf(wsVersion)}`,
      ];
      if (wsProtocol) lines.push(`Sec-WebSocket-Protocol: ${stripCrlf(wsProtocol)}`);
      lines.push(`X-Browser-Control-Secret: ${stripCrlf(resolveControlSecret())}`);
      // Some WebSocket clients (and proxies) expect an Origin; forwarding the
      // original is harmless here because the upstream is loopback-only and
      // authenticates solely by the control secret.
      const origin = headerFirst(req.headers.origin);
      if (origin) lines.push(`Origin: ${stripCrlf(origin)}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    });

    const onUpstreamData = (chunk: Buffer): void => {
      if (settled) return;
      upstreamBuffer = Buffer.concat([upstreamBuffer, chunk]);
      const headerEnd = upstreamBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (upstreamBuffer.length > 16384) fail(502, "Bad Gateway");
        return;
      }
      const headerText = upstreamBuffer.subarray(0, headerEnd).toString("latin1");
      const firstLine = headerText.split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.[01] 101\b/i.test(firstLine)) {
        fail(502, "Bad Gateway");
        return;
      }
      settled = true;
      upstream.removeListener("data", onUpstreamData);
      upstream.setTimeout(0);
      upstream.pause();

      const headerBytes = upstreamBuffer.subarray(0, headerEnd + 4);
      const rest = upstreamBuffer.subarray(headerEnd + 4);
      try {
        socket.write(headerBytes);
        if (rest.length > 0) socket.write(rest);
      } catch {
        closeBoth();
        return;
      }
      if (viewOnly) {
        const guard = createViewOnlyGuard({
          onForward: (frame) => {
            if (closed) return;
            try {
              upstream.write(frame);
            } catch {
              closeBoth();
            }
          },
          onViolation: () => {
            closeBoth();
          },
        });
        socket.on("data", (chunk: Buffer) => {
          if (closed) return;
          guard.feed(chunk);
        });
        if (head && head.length > 0) {
          guard.feed(head);
          if (closed) return;
        }
        upstream.pipe(socket);
        socket.resume();
        return;
      }
      if (head && head.length > 0) {
        try {
          upstream.write(head);
        } catch {
          closeBoth();
          return;
        }
      }
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
    };

    upstream.on("data", onUpstreamData);
  });

  return { closeControlSockets };
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  const response = `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
  try {
    socket.end(response, () => {
      try {
        socket.destroy();
      } catch {
        // already closed
      }
    });
  } catch {
    try {
      socket.destroy();
    } catch {
      // already closed
    }
  }
}

