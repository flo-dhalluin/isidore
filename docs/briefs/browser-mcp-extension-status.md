# Browser MCP extension — engineering status & verification (Phases 0–6)

Date: 2026-12-28
Scope: extension-based Firefox browser backend, noVNC human handoff, isidore
integration, A/B evaluation harness, and local desktop documentation.

## Summary

Phases 1–4 are implemented behind the existing tools-registry/browser toggle,
with the Selenium backend retained as the default and fallback. Phase 5 has a
zero-dependency A/B evaluation harness that is unit-tested against mock MCP
servers; live A/B numbers against real browsers still require a Docker/display
environment. Phase 6 local-desktop documentation is written and requires no
harness changes.

Phase 0's automated/unit-level coverage is in place, but the **live** Docker
image build, headed Firefox/noVNC run, and `isTrusted === true` human-input
probe have not been executed in this workspace because there is no Docker
daemon or display/browser runtime here (see "Environment-gated verification").

## Implemented components

### `browser-extension/`

- **Firefox extension (`extension/`)**
  - `manifest.json`: MV2 extension with tabs, webRequest, cookies, browsingData,
    nativeMessaging, and `<all_urls>` permissions.
  - `background.js`: command dispatcher, per-agent tab ownership/pool,
    screenshot mutex, navigation/read/input/tab tools, SSRF `webRequest` guard,
    evaluate opt-in gate, trusted-input state, `ref_N` and `e1` ref
    compatibility.
  - `content.js`: accessibility snapshot with `[ref=...]` element refs,
    `window.__mcpRefs`, text/form/wait/find/evaluate helpers, trusted input
    detection and notification to the background script.
  - `pointer-click.js`: full pointer/mouse event sequence with the documented
    `isTrusted === false` limitation for agent-dispatched input.
- **Native messaging host (`host/`)**
  - `index.js`: Firefox native-messaging bridge and Unix-socket server with
    timing-safe auth-token validation, strict `ALLOWED_COMMANDS` whitelist, and
    gated `quitBrowser`/`evaluate`/private-navigation behavior.
  - `ipc.js`: per-instance `CLAUDEZILLA_IPC_DIR`, path validation, secure
    permissions, timeout clamping, and exact `"1"` opt-in helpers.
  - `protocol.js`: length-prefixed native-messaging JSON framing with size caps.
  - `cli.js`: authenticated local CLI for host commands (including clean quit).
- **MCP HTTP front (`mcp/`)**
  - `server.js`: streamable-HTTP MCP at `/mcp` (`initialize`,
    `notifications/initialized`, `tools/list`, `tools/call`, `DELETE /mcp`),
    `/healthz`, per-session/task agent IDs, 17 base `browser_*` tools plus
    conditional `browser_evaluate`, `browser_handoff` locking/re-snapshot
    enforcement, watch-mode trusted-input polling, autostart and agent reaper,
    control-secret-authenticated `/control/*` routes, static noVNC assets with
    traversal protection, and the authenticated `/vnc/ws` WebSocket tunnel.
  - `tools-schema.js`: tool schemas/annotations matching the Selenium tool
    contract and `browser_handoff`.
  - `handoff.js`: agent/watch/handoff state machine, mutating-tool lock,
    mandatory re-snapshot, trusted-input takeover pause/idle resume, audit
    trail, and timeout handling.
  - `ssrf.js`: loopback/private/link-local/metadata/ULA/CGNAT/multicast IPv4
    and IPv6 blocking plus DNS-answer checks and domain allowlists at the HTTP
    front (not reliant on agent-clearable extension settings).
  - `autostart.js`, `reaper.js`, `vnc.js`, `socket-client.js`: argv-only
    detached autostart with retry cooldown, idle-agent reaper, loopback
    x11vnc viewonly/interactive control, and authenticated host socket client.
- **Container/runtime**
  - `Dockerfile`, `entrypoint.sh`: Debian image with Xvfb, openbox, headed
    Firefox ESR, sideloaded XPI, native-host manifest/policies, loopback-only
    view-only x11vnc and websockify/noVNC, read-only-rootfs-safe per-display
    state, and clean Firefox quit before teardown.
  - `firefox-user.js`, `firefox-policies.json`, `native-host.json`: stable
    profile defaults, forced extension install, and native-host registration.
- **Phase 5 evaluation**
  - `bench/ab-eval.mjs`: Node 24 ESM, zero-dependency A/B harness exporting
    `runEvalSuite({ seleniumUrl, extensionUrl, tasks, fetchFn })`, CLI
    `node bench/ab-eval.mjs --selenium-url ... --extension-url ... --target-url ...`,
    streamable-HTTP MCP client (JSON and SSE responses), fixed flow suite
    (`initialize`, `tools/list`, `browser_navigate`, `browser_snapshot`,
    `browser_get_text`, `browser_type`, `browser_fill_form`, `browser_click`,
    `browser_screenshot`), extension `browser_handoff` availability check,
    success-rate/latency (p50/mean)/snapshot chars+tokens (`ceil(chars/4)`)/screenshot
    bytes/handoff metrics, JSON report, and Markdown comparison table.
  - `test/ab-eval.test.mjs`: mock MCP HTTP servers (JSON and SSE) and unit
    tests verifying success-rate, latency, snapshot token/ref parsing,
    screenshot byte counting, handoff, skipped-backend comparison/Markdown,
    dynamic ref refresh, `DELETE /mcp` cleanup, CLI argument parsing, and
    SSE response selection.

### `isidore/`

- **Handoff bridge and routes (`src/browser-handoff.ts`)**
  - Reverse-proxies `/mcp/browser` to the extension front with task identity
    headers and the shared control secret, preserving `Mcp-Session-Id`.
  - Intercepts `browser_handoff`: raises a `browser_handoff` approval with
    reason/instructions and signed live-view path, blocks until human Done or
    timeout, ends upstream handoff, tears down interactive VNC tunnels, captures
    before/after screenshots, audits start/end/duration/url/title.
  - Intercepts `browser_evaluate`: requires explicit human approval before the
    call is forwarded; rejects malformed arguments/timeouts and cleans up on
    client abort.
  - Routes for `/api/tasks/:taskId/browser/{status,live-view-token,mode,handoff/done,takeover/end,viewer,novnc/*,lv/:token/novnc/*}`.
- **Live-view tokens (`src/live-view-tokens.ts`)**
  - HMAC-SHA256 signed `view`/`control` tokens carrying `taskId` and `rootId`
    with clamped TTL (10–900 s); `LiveViewTokenRegistry.verify()` verifies the
    signature, expiry, and `taskId` binding (while `rootId` is carried in the
    signed payload), and control tokens require an active handoff both at issue
    and verification time.
- **VNC proxy (`src/vnc-proxy.ts`)**
  - Task-scoped WebSocket reverse proxy at
    `/api/tasks/:taskId/browser/vnc/ws`, authenticating via live-view token,
    admin bearer/cookie/query auth; rejects task capability tokens and inactive
    control tokens; injects the control secret upstream; enforces an RFB
    view-only guard (`createViewOnlyGuard`) that blocks forbidden RFB input
    messages (KeyEvent, PointerEvent, ClientCutText) and closes the WebSocket
    connection on violation; closes control tunnels when handoff ends.
- **Approvals/UI/Telegram**
  - `src/approvals.ts`, `src/telegram.ts`: new `browser_handoff` approval kind
    with handoff metadata plus HTML/Telegram handoff cards and notifications.
  - `src/browser-handoff.ts`: creates `browser_handoff`/`browser_evaluate`
    approvals and owns their Done/cancel routes (including
    `POST /api/tasks/:taskId/browser/handoff/done`).
  - `src/registry-extension.ts`, `src/worker.ts`, `src/runner.ts`:
    `approval_wait` events pause `ISIDORE_TASK_TIMEOUT` while `browser_handoff`
    or `browser_evaluate` approval waits are pending.
  - `templates/task.html`, `templates/index.html`: live-browser watch panel,
    Agent/Watch/Handoff badge, view/control noVNC iframe, handoff reason /
    instructions, "Done — return control", cancel, takeover-resume, and
    token refresh for active watch/handoff.
- **Configuration and fallback wiring**
  - `src/config.ts`: `PI_SANDBOX_BROWSER_BACKEND`, `PI_SANDBOX_BROWSER_EXT_URL`,
    `ISIDORE_BROWSER_CONTROL_SECRET(_FILE)`, `ISIDORE_LIVE_VIEW_SECRET`.
  - `src/server.ts`: mounts handoff routes, live-view tokens, and VNC proxy;
    reads the control secret file dynamically; reports
    `browser_handoff_enabled` in `/api/info`.
  - `src/tools.ts`, `src/registry-extension.ts`, `src/optional-extensions.ts`:
    builtin browser stays on the legacy Selenium entry unless the extension
    backend is configured or the per-conversation `browser_extension` optional
    extension is enabled; extension mode targets `/mcp/browser` with task auth
    and the extended timeout; special tool names (`browser_handoff`,
    `browser_evaluate`) are allow-listed and the browser description is
    switched.
- **Deployment/docs**
  - `compose.yaml` optional `extension` Compose profile (service
    `browser-extension`) and shared control-secret volume; `compose.images.yaml`
    image override; `.env.example` configuration notes;
    `docs/browser-mcp-local-desktop.md` for Phase 6 local stdio mode.

## Automated verification (executed)

### `browser-extension/`

Command:

```sh
cd browser-extension && node --test test/*.test.mjs
```

Result: **88 tests passing, 0 failing** across 8 test files:

- `extension.test.mjs` — extension background SSRF/webRequest guard, tab
  ownership, evaluate gate, content-script snapshot refs and trusted-input
  capture, `waitFor` timeout=0.
- `host.test.mjs` — host IPC path/flag gates, frame protocol/size limits,
  command whitelist, timing-safe auth, evaluate/quit gating.
- `mcp-server.test.mjs` — HTTP MCP initialize/tools/list/tools/call, 17-tool
  schema parity, evaluate opt-in, handoff lock/end/re-snapshot, control/VNC
  secret auth, noVNC traversal protection, watch-mode trusted input, timeout
  clamping, reaper/handoff interaction, DELETE cleanup.
- `ssrf.test.mjs` — IPv4/IPv6 blocked ranges, URL scheme/private/DNS-rebind
  checks, allowlists.
- `vnc-ws.test.mjs` — control-secret requirement, header rejection of query
  auth, WebSocket upgrade/relay, static noVNC traversal.
- `handoff.test.mjs` — state transitions, mutating lock, read allowance,
  mandatory re-snapshot, takeover pause/resume, timeout, concurrency guards,
  VNC failure recovery, x11vnc toggling.
- `autostart-reaper.test.mjs` — argv-only detached launch, dedupe, cooldown,
  timeout, inert when unset, idle reaping.
- `ab-eval.test.mjs` — mock streamable-HTTP MCP servers verifying success
  rate, p50/mean latency, snapshot char/token counts, screenshot byte counts,
  handoff availability, and Markdown comparison table.

### `isidore/`

Focused suites executed directly with Node:

```sh
cd isidore && node --experimental-strip-types --test \
  test/browser-handoff.test.ts test/live-view-tokens.test.ts \
  test/vnc-proxy.test.ts test/task-ui.test.ts test/config.test.ts \
  test/extensions.test.ts test/tools.test.ts test/server.test.ts \
  test/approvals.test.ts
```

Result: **145 tests passing, 0 failing**, covering:

- **handoff:** `/mcp/browser` forwarding, approval lifecycle, Done/timeout,
  evaluate approval, pending-handoff lock, malformed/aborted requests,
  before/after screenshots and audit, control-secret file reload.
- **live-view-tokens:** signing, task binding, tamper/expiry rejection, TTL
  clamping, control-token handoff gating.
- **VNC proxy:** token/admin/cookie/query auth, task-token rejection, 403 for
  inactive control, headers/byte relay, view-only RFB guard, control-socket
  teardown, 502 handling, CRLF-safe secret injection.
- **UI:** task-page handoff card/iframe/Done flow, escaped instructions,
  mounted iframe preservation, watch token refresh, index approval card.
- **config / extensions / tools / server / approvals:** browser backend and
  secret settings, per-conversation `browser_extension` enablement/inheritance/
  admin-only toggles, legacy browser fallback/description switch,
  `/api/info` feature flag and route mounting, approval wait timeout handling.

Note: `npm test` in `isidore/` runs a `pretest` `make -C sandbox` to build the
Landlock launcher; `make` is not installed in this workspace, so the focused
Node suite above was run directly. The full suite was not executed here.

## Environment-gated verification (requires Docker daemon & display/browser)

The following are **not** covered by mock/unit tests and still need to be run on
a host with a Docker daemon and a working display/browser environment:

1. **Container build and startup**
   ```sh
   docker compose --profile extension up --build -d browser-extension
   ```
   Verify the image builds (Firefox ESR, Xvfb, openbox, x11vnc, websockify,
   noVNC, sideloaded XPI, native host), Firefox starts lazily on first tool
   call, the MCP front is reachable, and clean shutdown leaves no orphan
   Firefox/Xvfb/x11vnc processes. Also verify isidore + browser-extension with
   `PI_SANDBOX_BROWSER_BACKEND=extension`,
   `PI_SANDBOX_BROWSER_EXT_URL=http://browser-extension:8931/mcp`, and the
   shared control-secret volume.
2. **Live headed/noVNC and `isTrusted === true` probe**
   Open a task's live/noVNC view and perform a real mouse click and keyboard
   input on a test page that records `event.isTrusted`. Confirm:
   - the extension snapshot/click/type/screenshot flows work against headed
     Firefox in the container;
   - human input through noVNC arrives as `isTrusted === true` in the same tab
     and session;
   - watch-mode takeover pauses the agent and handoff Done resumes it after a
     mandatory re-snapshot;
   - unauthenticated requests cannot reach `/vnc/ws` or `/novnc/*`.
3. **Live A/B numbers**
   With both browser backends running and a fixture page covering forms, SPAs,
   consent walls, and a 2FA/`isTrusted`-style handoff step, run:
   ```sh
   node browser-extension/bench/ab-eval.mjs \
     --selenium-url http://browser:8931/mcp \
     --extension-url http://browser-extension:8931/mcp \
     --target-url http://<fixture-host>:<port>/form.html
   ```
   Record the resulting success rates, p50/mean latency, snapshot char/token
   counts, screenshot bytes, and handoff availability. The harness itself is
   unit-tested only against mock MCP servers here; no real A/B numbers have
   been recorded yet.

Phase 6 local desktop mode (`npx -y claudezilla@latest setup --target pi` or
`install/linux-headless.sh --target pi`) is documented in
`docs/browser-mcp-local-desktop.md`; it requires no harness changes and was not
executed in this container environment.
