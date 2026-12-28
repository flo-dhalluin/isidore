# Extension-based browser MCP with noVNC user handoff — research & plan (rev. 2)

**Status:** research only, no code changes.
**Revision 2:** drops headless operation; adds **human handoff via browser-based VNC (noVNC)** so a remote user can watch and take over the agent's browser.
**Question:** replace/augment the harness's Selenium-based `browser` MCP with an extension-based design inspired by [claudezilla](https://github.com/boot-industries/claudezilla), running **headed** Firefox in the remote sandbox, with a live view the user can control from their own browser.

---

## 1. Current state in this harness (verified locally)

| Fact | Evidence |
|---|---|
| Browser tool is a **builtin HTTP MCP server** | `/opt/isidore/src/tools.ts` → `builtinManifests()`: `id: "builtin:browser"`, `mcp: { url: env.PI_SANDBOX_BROWSER_URL, exposure: "direct", timeout: 120 }` |
| It drives **headless Firefox** (Selenium/geckodriver) in a separate `browser` container | `BROWSER_DESCRIPTION` (`tools.ts:525`); `no_proxy` includes host `browser` |
| Tool surface: 17 tools with accessibility-snapshot **element refs** (`e12`) — already claudezilla-shaped | tool definitions in this session |
| MCP servers registered only via the registry extension; task `mcp.json` cannot shadow them | `/opt/isidore/src/worker.ts` (~line 205) |
| **Approvals MCP** exists: `request_approval` blocks until a human approves/denies via UI or Telegram; details are structured JSON shown to the human | `/opt/isidore/src/approvals-mcp.ts`, `approvals.ts` |
| The isidore web server already anticipates reverse-proxying selected paths; task tokens/origin authenticate service-to-service calls | `/opt/isidore/src/server.ts:363`, `registry-extension.ts` |

The approvals channel + web UI + task-token auth are exactly the primitives a handoff flow needs — no new human-notification machinery must be invented.

## 2. Claudezilla architecture (verified from cloned repo, v0.7.7)

```
MCP client (Pi)
  ↕ MCP (stdio today; HTTP front to be added)      mcp/server.js (~2050 lines, 35 tools)
MCP server — per-process agentId, heartbeat, idle reaper
  ↕ Unix socket + 32-byte auth token (timing-safe)
Native messaging host                              host/index.js, host/ipc.js
  ↕ Firefox Native Messaging (length-prefixed JSON, 10 MB cap)
Firefox extension (MV2, persistent background)     extension/background.js
  ↕ tabs.* / webRequest / messaging
Content script (top frame only)                    extension/content.js
```

Key points (repo-relative references):

- **Command whitelist** (`ALLOWED_COMMANDS`, `host/index.js`); page content is data, never instructions; `evaluate` is opt-in via popup, excluded from default allow-lists.
- **Multi-agent:** 12-tab pool, per-tab owner checks, slot reservations, screenshot mutex, agent reaper (`mcp/agent-reaper.js`); agent identity already reads **`PI_SESSION_ID`** (`mcp/server.js:110-123`).
- **Reading:** a11y snapshot with `[ref_N]`, `find`, `getPageState`/`diffPageState`, paged `getContent`, webRequest network log, uncaught-error capture.
- **Input:** content-script DOM events; `pointer-click.js` dispatches the full pointer/mouse sequence but **`isTrusted === false` always** (documented in that file).
- **Screenshots:** `captureVisibleTab`/`captureTab`, active tab only, mutex-serialized; `CLAUDEZILLA_SCREENSHOT_FILES=1` for harnesses without inline images.
- **Installer** (`install/install-linux.sh`): sideloads XPI into a dedicated profile, native-host manifest, systemd unit, `--target pi` prints a ready `~/.pi/agent/mcp.json` stdio entry. Firefox ESR recommended for unsigned builds; AMO-signed build works on Firefox 140+.
- **Lifecycle:** `CLAUDEZILLA_AUTOSTART_CMD` (argv, no shell), `CLAUDEZILLA_IPC_DIR` per instance, clean quit via `quitBrowser` gated by `CLAUDEZILLA_ALLOW_QUIT=1` in the browser's env.
- **Verified gaps:** no back/forward/reload/hover/select-option commands, no file-upload/dialog tools, `all_frames: false` (no cross-origin iframes), no full-page screenshot.
- MIT license, single maintainer, ~9 K lines JS, unit tests present.

## 3. Extension-based vs WebDriver — gains and trade-offs

### Gains

1. **No automation flag.** WebDriver/Marionette sets `navigator.webdriver = true` by spec ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/webdriver), [Bugzilla 1632821](https://bugzilla.mozilla.org/show_bug.cgi?id=1632821)); an extension-driven Firefox is an ordinary browser — no webdriver flag, no Marionette port. Better challenge pass rates ([evidence run](https://github.com/Draivix/stealth-agent-browser/blob/main/docs/EVIDENCE.md)).
2. **Real sessions:** persistent profile keeps logins/cookies between tasks *for the same user*; agents reach authenticated pages without credential handover (the pitch of [Browser MCP](https://browsermcp.io/) and [Playwright MCP `--extension`](https://playwright.dev/mcp/configuration/browser-extension)).
3. **Human-in-the-loop by construction** — now remote-capable via noVNC (§5): the user watches the same window the agent drives, and can take over for 2FA, CAPTCHAs, payment confirmations, or judgment calls. This is the hosted-browser industry pattern: [Steel handoff](https://steel.dev/docs/observability/hand-control-to-a-human), [Browserbase live view](https://docs.browserbase.com/platform/browser/observability/session-live-view).
4. **Cheaper introspection:** a11y snapshots, page-state diffs, element geometry, network logs — no driver round-trips, no CDP.
5. **Simpler supply chain:** no geckodriver version-matching; Node + extension only.
6. **Built-in multi-agent coordination** (pool, ownership, reaper).
7. **Local-only IPC + whitelist**; `evaluate` behind human opt-in.
8. **Firefox-native** — fits the harness's no-Chrome stance.

### Trade-offs

| Area | WebDriver (today) | Extension + headed/VNC (proposed) |
|---|---|---|
| **Event trust** | Trusted OS-level events | Agent events `isTrusted === false` — **but handoff fixes this**: human input through VNC → X11 → Firefox produces **trusted** events. Pages that check `isTrusted` become solvable by a 10-second human takeover instead of a hard failure. |
| **Iframes** | Cross-origin iframe switching | Top-frame only; embedded CAPTCHAs/Stripe iframes can't be driven by the agent — **but the human can click them in the live view**, which sidesteps the gap for the hardest cases |
| **Screenshots** | Full-page, any tab | Visible tab only, mutex-serialized (fine for live view; full-page remains a gap) |
| **Dialogs / files / browser UI** | Handled by WebDriver | No agent tools — **but native dialogs and file pickers are visible and operable in the VNC view**, another handoff win |
| **Nav extras** | back/forward/reload trivial | Missing commands; small upstreamable patches (`tabs.goBack/goForward/reload`) |
| **Rendering** | Headless first-class | Headed on Xvfb: software rendering, fixed viewport; rAF paints normally for the visible tab (claudezilla's bounded frame waits still cover background tabs) |
| **Isolation** | Fresh profile trivial | Shared profile = shared cookies; **per-task display + profile + Firefox instance** required (§6) |
| **Maturity** | W3C standard, decades old | v0.7.x single maintainer; MV2 persistent background (supported by Firefox today; Mozilla's direction is MV3) |
| **Transport** | HTTP-native | stdio + local socket → needs HTTP front (§4) |
| **New surface** | — | VNC/websocket endpoint must be authenticated, per-task, and never publicly exposed (§5.4) |

**Net:** the extension model wins on stealth, session reuse, and introspection; its three biggest functional gaps (trusted input, iframes, native dialogs) are precisely the things a **human with a live view** handles best. Handoff turns the weaknesses into a collaboration protocol.

## 4. Topology: headed Firefox + noVNC in the browser container

Precedents: [Anthropic computer-use demo](https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo) (Xvfb + Mutter + x11vnc + noVNC in one container), [deputynl/novnc-firefox](https://github.com/deputynl/novnc-firefox) (Xvnc + noVNC + websockify + Firefox ESR + Openbox), [Cyclenerd/ubuntu-vnc-browser-container](https://github.com/Cyclenerd/ubuntu-vnc-browser-container).

```
┌─ browser container (per task) ────────────────────────────────┐
│  Xvfb :N  (or TigerVNC Xvnc, which merges X+VNC in one proc)   │
│   └─ openbox/fluxbox (tiny WM)                                │
│       └─ Firefox ESR  ← claudezilla extension (sideloaded)    │
│            ↕ native messaging                                 │
│  claudezilla host + mcp/server.js  ── Unix socket (local)     │
│       ↕ streamable HTTP (added transport or stdio↔HTTP bridge)│
│  x11vnc (scrapes :N) ← websockify ← noVNC static assets       │
└───────────────────────────────────────────────────────────────┘
        ↑ MCP (PI_SANDBOX_BROWSER_URL, unchanged contract)
   Pi worker (agent)
        ↑ live-view URL (task-token/JWT-gated)
   isidore web server → reverse proxy / iframe → user's browser
```

Decisions:

- **Drop `--headless`.** Firefox runs headed on a virtual X display. This is what makes the screen scrapeable by VNC and makes human input trusted. Cost: a WM + X server (~tens of MB RAM), software rendering.
- **Xvfb + x11vnc vs Xvnc:** Xvfb+x11vnc matches the Anthropic demo and allows attaching/detaching the VNC scraper without restarting X; TigerVNC's `Xvnc` is one process and simpler. Either works; recommend **Xvfb + x11vnc** for the view-only toggle (`x11vnc -viewonly`) and restart flexibility.
- **noVNC + websockify** (both MIT/noVNC is MPL-2.0): websockify bridges WebSocket→TCP VNC; noVNC is pure static JS ([embedding docs](https://novnc.com/noVNC/docs/EMBEDDING.html)) — trivially iframed into the isidore task page. No media server needed. (Steel/Browserbase use WebRTC/H.264 for lower bandwidth; that's a later optimization, not a requirement — RFB over WebSocket is fine at sandbox scale.)
- **MCP contract unchanged:** `builtin:browser` keeps its URL/exposure/timeout; only the backend behind `PI_SANDBOX_BROWSER_URL` changes. Worker code untouched.
- **Per-task instance:** one display + Firefox + profile + `CLAUDEZILLA_IPC_DIR` + VNC port per task (§6). The 12-tab multi-agent pool then serves *one task's* concurrent subagents, not cross-task sharing.

## 5. User handoff via noVNC — the new core feature

### 5.1 Modes

| Mode | Who inputs | Use |
|---|---|---|
| **Agent** (default) | extension only; VNC in `-viewonly` or not connected | normal automation |
| **Watch** | agent; user observes via noVNC view-only | observability, debugging, trust-building |
| **Handoff** | **human only**; agent automation paused | 2FA, CAPTCHA, `isTrusted`-gated clicks, iframe widgets, native dialogs, payment/consent decisions |

### 5.2 Handoff protocol

1. **Agent requests handoff** — new MCP tool `browser_handoff({ reason, instructions, timeout })` on the browser server. It:
   - flips x11vnc to interactive (or issues an interactive live-view token),
   - **locks agent input** (the MCP server rejects/queues mutating tools while handoff is active; reads like snapshot may stay allowed),
   - raises a human notification through the existing **approvals channel** (`request_approval`-style, with the live-view URL + reason in `details`) — UI and Telegram already deliver these.
2. **User opens the live view** — embedded noVNC iframe in the task page (or a signed standalone URL). The page shows the agent's reason/instructions and a **"Done — return control"** button.
3. **User acts** — VNC keystrokes/clicks are real X11 events → **`isTrusted === true`** in the page. They solve the CAPTCHA/2FA/iframe/native-dialog step in the *same tab, same session* the agent was driving.
4. **Handoff ends** — either the user clicks "Done" (resolves the approval), or the timeout expires, or auto-detection fires (§5.3). The server re-enables agent tools, returns a result to the waiting `browser_handoff` call (e.g. `{ completed: true, url, title }`), and the agent **re-snapshots** before continuing (never trust pre-handoff refs).
5. **Audit** — handoff start/end, reason, and duration logged; screenshots before/after for the transcript.

This mirrors Steel's documented handoff ("agent stops at that step, a person does it in the session's live view, and the agent continues in the same browser with the result") but self-hosted and Firefox-native.

### 5.3 Takeover detection (the elegant part)

The content script can **distinguish human from agent input**: agent-dispatched events have `isTrusted === false`; VNC/X11 events have `isTrusted === true`. So the extension can:

- **auto-detect unsolicited takeover**: a trusted `pointerdown`/`keydown` while the agent is mid-flow → pause agent input, notify the UI ("user is interacting"), resume when idle for N seconds or on explicit "Done";
- **auto-detect handoff completion**: after a handoff, watch for the expected condition (URL change, element appearing — reuse `waitFor`/`diffPageState`) and offer early completion.

This makes watch mode safe (user can grab control at any moment without racing the agent) — something WebDriver setups can't offer cleanly.

### 5.4 Security & auth

- **Never expose raw VNC (5900+N) or websockify publicly.** noVNC/websockify bind loopback inside the container; the **isidore web server reverse-proxies** the WebSocket path, gated by the task's existing auth (session cookie / task token), mirroring the pattern already noted at `server.ts:363`.
- **Short-lived signed live-view tokens** (JWT-style: task id, mode `view|control`, expiry) so an embedded iframe URL can't be replayed across tasks; control-mode tokens issued only while a handoff/watch-with-control is active.
- **Per-task displays** prevent cross-task screen/cookie leakage (§6).
- **x11vnc hardening:** `-localhost`, `-nopw` off (use `-passwdfile` or token at the proxy layer), disable file transfer/clipboard where possible (`-nofilexfer`, `-nosel`), `-viewonly` when not in handoff.
- **Handoff is human-gated by design:** the agent cannot grant itself control-mode; interactive access requires the human opening the view. `evaluate` stays opt-in and can additionally require an approval.
- **Prompt-injection note:** during handoff the *human* sees page content directly; the agent still treats post-handoff page state as untrusted data and re-snapshots.
- The user sees the agent's cookies/session in the live view — acceptable because it's the same user's task; never share live-view URLs across users.

## 6. Isolation & lifecycle (multi-tenant sandbox)

- **Per task:** dedicated X display, Firefox profile dir, `CLAUDEZILLA_IPC_DIR`, MCP endpoint, VNC port. Mirrors today's per-task Selenium isolation; no cross-task cookie sharing. (Optional later: persistent *per-user* profile volume so logins survive across that user's tasks — the session-reuse superpower — with explicit user opt-in.)
- **Start:** container entrypoint starts Xvfb → WM → Firefox (sideloaded extension, autostart via `CLAUDEZILLA_AUTOSTART_CMD` argv) → host/MCP → x11vnc/websockify. Listing MCP tools must not launch the browser (claudezilla already defers to first tool call).
- **Stop:** `quitBrowser` (needs `CLAUDEZILLA_ALLOW_QUIT=1` in the browser env) for clean Firefox shutdown — SIGTERM alone corrupts session store; then tear down display/VNC. Agent reaper as backstop for orphaned tabs.
- **Policy enforcement in the harness layer:** claudezilla's `allowedDomains` is agent-clearable ("not a sandbox"); domain/SSRF rules must live in the HTTP front/proxy, consistent with `pi-web-access`'s `ssrf-protection.ts`.

## 7. Implementation plan (phased, no code yet)

**Phase 0 — Feasibility spike (2–3 days).**
- Container: Xvfb + openbox + Firefox ESR (headed) + sideloaded claudezilla XPI + host + stdio MCP round-trip.
- Add x11vnc + websockify + noVNC; verify a human can click/type from a browser and that page events show `isTrusted === true`.
- Verify extension input still works headed; screenshot correctness; snapshot quality/token size vs today's Selenium `browser_snapshot`.
- Probe `isTrusted`-sensitive targets to quantify what handoff must cover.

**Phase 1 — Transport & contract.**
- Streamable-HTTP front for `mcp/server.js` (bridge or small transport patch); keep `PI_SANDBOX_BROWSER_URL` / `builtin:browser` byte-compatible.
- Agent identity per MCP session (map Pi session → agentId); tool naming: keep `browser_*` via shim or rename + update `BROWSER_DESCRIPTION`.

**Phase 2 — Handoff (the headline feature).**
- `browser_handoff` tool + input lock + approvals-channel notification with live-view URL.
- Isidore UI: noVNC iframe in the task page, mode badge (Agent/Watch/Handoff), "Done — return control" button, reason/instructions panel; signed short-lived view/control tokens; WebSocket reverse proxy with task auth.
- Trusted-event takeover detection + idle-resume in the content script; post-handoff re-snapshot enforced server-side.
- x11vnc view-only ↔ interactive switching tied to handoff state.

**Phase 3 — Parity patches (small, upstreamable).**
- `goBack`/`goForward`/`reload`, `hover`, `selectOption`, batch `fillForm`; `browser_reset` → close agent tabs / fresh profile.
- Decide iframe support (`all_frames: true` + frame-aware refs) — with handoff covering the hardest iframe cases, this can slip.
- File upload / dialogs: document as handoff-covered initially.

**Phase 4 — Isolation, lifecycle, hardening (§6).**
- Per-task display/profile/IPC/VNC; clean quit; reaper; harness-layer domain/SSRF policy; `evaluate` gated behind approvals; VNC hardening flags.

**Phase 5 — Evaluation & rollout.**
- A/B vs Selenium on a fixed suite (forms, SPAs, consent walls, 2FA-style flows *with handoff*, screenshot tasks); measure success rate, tokens, latency, handoff frequency/duration.
- Ship behind the tools-registry toggle; Selenium fallback retained.
- Optional hybrid later: Marionette only for trusted-input steps if handoff proves too frequent.

**Phase 6 — Local desktop mode (optional, independent).**
- `install-linux.sh --target pi` for local users: stdio MCP driving their *real* Firefox; handoff is trivially local (it's their own screen). No harness changes.

## 8. Alternatives considered

| Option | Verdict |
|---|---|
| **Playwright MCP `--extension`** ([docs](https://playwright.dev/mcp/configuration/browser-extension)) | Same pattern, Microsoft-maintained, but Chrome/Edge only — conflicts with the Firefox stance. |
| **Browser MCP** (browsermcp.io) | Chrome-centric; borrow UX ideas (agent-named tab groups, mid-task 2FA handoff tool). |
| **Hosted browsers (Browserbase / Steel)** | Their live view + handoff is exactly this plan, as a service (WebRTC, session replay). Buy-vs-build: self-hosting keeps data in-sandbox and Firefox-native; revisit if ops cost dominates. |
| **Keep Selenium + add VNC** | VNC handoff works with Selenium too (Xvfb+x11vnc is display-agnostic) — a cheaper intermediate step that delivers handoff *without* the backend swap. Worth considering as a fallback if the spike fails; loses the stealth/session/introspection gains. |
| **WebRTC instead of noVNC** | Lower bandwidth/latency (Steel: H.264 20 fps), but needs a media pipeline; noVNC is static JS + websockify, far simpler. Start noVNC, optimize later. |
| **Fork vs upstream claudezilla** | MIT; upstream the parity patches, keep harness-specific code (HTTP front, handoff lock, isolation, policy) in a thin wrapper to limit fork maintenance. |

## 9. Recommendation

Build the claudezilla-style backend **headed** in the per-task browser container, expose it through the unchanged HTTP MCP contract, and make **noVNC handoff a first-class protocol** (agent pauses → human controls via trusted X11 events → agent re-snapshots and resumes), delivered through the existing approvals channel and task UI. Handoff is not a bolt-on: it neutralizes the extension model's three biggest weaknesses (untrusted events, iframes, native dialogs) and matches where hosted browser platforms are going. Gate the swap on the Phase 0 spike; keep "Selenium + VNC" as the low-risk fallback that still delivers handoff.

## 10. Sources

- Claudezilla repo (cloned & inspected): https://github.com/boot-industries/claudezilla — `README.md`, `SECURITY.md`, `host/index.js`, `mcp/server.js`, `mcp/agent-reaper.js`, `extension/manifest.json`, `extension/pointer-click.js`, `extension/background.js`, `extension/content.js`, `install/install-linux.sh`, `wireframes/v0.5.6/architecture-overview.mermaid.md`
- Harness internals: `/opt/isidore/src/tools.ts`, `worker.ts`, `approvals-mcp.ts`, `server.ts`, `registry-extension.ts`; pi `docs/mcp.md`
- Anthropic computer-use demo (Xvfb+x11vnc+noVNC container): https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo
- noVNC embedding/deployment: https://novnc.com/noVNC/docs/EMBEDDING.html
- Firefox+noVNC container precedents: https://github.com/deputynl/novnc-firefox , https://github.com/Cyclenerd/ubuntu-vnc-browser-container , https://github.com/pouya-wp/browser
- Steel human handoff & live view: https://steel.dev/docs/observability/hand-control-to-a-human , https://steel.dev/docs/observability/live-view , https://steel.dev/docs/observability/embed-a-live-browser
- Browserbase live view: https://docs.browserbase.com/platform/browser/observability/session-live-view
- MDN `navigator.webdriver`: https://developer.mozilla.org/en-US/docs/Web/API/Navigator/webdriver ; Bugzilla 1632821: https://bugzilla.mozilla.org/show_bug.cgi?id=1632821
- Playwright MCP extension mode: https://playwright.dev/mcp/configuration/browser-extension ; Browser MCP: https://browsermcp.io/
- Detection/fingerprint discussion: https://crawlstack.dev/articles/crawlstack-vs-selenium , https://blog.crawlex.net/blog/navigator-object-fingerprint/ , https://github.com/Draivix/stealth-agent-browser/blob/main/docs/EVIDENCE.md
