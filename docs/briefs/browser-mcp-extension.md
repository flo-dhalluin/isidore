# Brief: extension-based browser MCP with noVNC human handoff

**Coordinator brief — delegate implementation to another agent conversation.**
Status: research complete, implementation not started. No code has been written.
Full research report (rev. 2): `browser-mcp-extension-research.md` (attached to the originating task; copy into the repo alongside this brief).

---

## 1. Objective

Replace (or put behind a toggle alongside) the harness's Selenium-based `browser` MCP server with a **claudezilla-style extension-based backend** running **headed Firefox** in the per-task `browser` container, with a **noVNC live view** that lets a remote user watch and take over the agent's browser (handoff for 2FA, CAPTCHAs, `isTrusted`-gated controls, cross-origin iframes, native dialogs, payment/consent decisions).

**Non-goals:** Chrome support; rewriting the worker tool contract; multi-tenant shared browser profiles.

## 2. Current state (verified)

- `builtin:browser` is a builtin HTTP MCP server (`/opt/isidore/src/tools.ts`, `builtinManifests()`, `BROWSER_DESCRIPTION` at line 525) pointing at `PI_SANDBOX_BROWSER_URL`, exposure `direct`, timeout 120 s.
- Backend drives **headless Firefox via Selenium/geckodriver** in a separate `browser` container; tool surface is snapshot-with-refs (`e12`), `get_text`, `fill_form`, tabs, etc. (17 tools).
- MCP servers are registered only via the registry extension (`/opt/isidore/src/worker.ts` ~line 205); task `mcp.json` cannot shadow them.
- Human-notification primitives already exist: approvals MCP (`/opt/isidore/src/approvals-mcp.ts`, UI + Telegram), task tokens (`registry-extension.ts`), and a web server that anticipates reverse-proxying selected paths (`server.ts:363`).

## 3. Target architecture

```
Pi worker ──MCP (PI_SANDBOX_BROWSER_URL unchanged)──▶ browser container (per task)
                                                        ├─ Xvfb :N → openbox → Firefox ESR (headed, extension sideloaded)
                                                        │     ↕ native messaging
                                                        │   claudezilla host + mcp/server.js (HTTP front added)
                                                        ├─ x11vnc -localhost ← websockify ← noVNC static assets
                                                        └─ loopback only; reverse-proxied by isidore web server
isidore web UI ──authenticated WebSocket proxy──▶ noVNC iframe in task page (signed short-lived view/control token)
```

Decisions already taken (do not relitigate without the human):

1. **Headed on Xvfb**, not `--headless` — makes the screen scrapeable by VNC and makes human input trusted.
2. **Xvfb + x11vnc** (not Xvnc) — allows `-viewonly` toggling and scraper restart; matches the Anthropic computer-use-demo pattern.
3. **noVNC + websockify** (RFB over WebSocket), not WebRTC — static JS, embeddable, sufficient at sandbox scale.
4. **Keep the MCP URL contract** — worker code and `builtin:browser` manifest stay byte-compatible; only the backend changes.
5. **Per-task isolation** — one X display, Firefox profile, `CLAUDEZILLA_IPC_DIR`, MCP endpoint, VNC port per task. No cross-task cookie/screen sharing.
6. **Policy lives in the harness layer** — claudezilla's `allowedDomains` is agent-clearable ("not a sandbox"); domain/SSRF rules go in the HTTP front, consistent with `pi-web-access`'s `ssrf-protection.ts`.
7. **`evaluate` stays opt-in** and is additionally gated behind the approvals tool.

## 4. Handoff protocol (headline feature)

Modes: **Agent** (VNC view-only), **Watch** (user observes), **Handoff** (human controls, agent input locked).

1. Agent calls new tool `browser_handoff({ reason, instructions, timeout })` on the browser MCP server.
2. Server: locks agent mutating tools (reads may remain allowed), makes VNC interactive, raises a human notification via the approvals channel with the reason + signed live-view URL in `details`.
3. User opens the embedded noVNC iframe (or signed URL), performs the step in the same tab/session, clicks **"Done — return control"**.
4. Handoff ends on button, timeout, or auto-detection (below). Server re-enables agent tools, returns `{ completed, url, title }` to the waiting call.
5. **Agent must re-snapshot before continuing** (pre-handoff refs are invalid) — enforce server-side, not by prompt.
6. Audit: start/end, reason, duration, before/after screenshots in the transcript.

**Takeover detection (implement in content script):** agent-dispatched events have `isTrusted === false`; VNC/X11 human input has `isTrusted === true`. Use this to (a) auto-pause the agent if a trusted input arrives mid-flow in Watch mode, resuming on idle or explicit Done; (b) offer early handoff completion when the awaited condition appears (reuse `waitFor` / `diffPageState`).

**Security requirements:**
- Raw VNC (5900+N) and websockify never exposed publicly; loopback only, behind the isidore reverse proxy with task auth.
- Short-lived signed tokens: task id, mode `view|control`, expiry; `control` only while a handoff is active; not replayable across tasks.
- x11vnc hardening: `-localhost`, password or proxy-layer token, `-nofilexfer`, `-nosel`, `-viewonly` outside handoff.
- The agent can never grant itself control-mode; a human must open the view.
- Live-view URLs are per-user, never shared across users; note the user sees the task's cookies/session.

## 5. Phases, deliverables, acceptance criteria

### Phase 0 — Feasibility spike
Build the container image: Xvfb + openbox + Firefox ESR (headed) + sideloaded claudezilla XPI + native host + stdio MCP round-trip; add x11vnc + websockify + noVNC.
**Accept:** a human clicks/types in noVNC and a test page reports `isTrusted === true` for those events; extension snapshot/click/type/screenshot work headed; compare snapshot token size/quality against current Selenium `browser_snapshot`; probe `isTrusted`-sensitive targets. **Gate:** if extension input or snapshots fail headed, stop and report — fall back to "Selenium + VNC" (delivers handoff without the backend swap).

### Phase 1 — Transport & contract
Add a streamable-HTTP front for claudezilla's `mcp/server.js` (bridge or small transport patch); map Pi session → agentId per MCP session; keep `browser_*` tool names via a shim (or rename + update `BROWSER_DESCRIPTION`).
**Accept:** worker unmodified except (optionally) description text; all current 17 tool names resolve; two concurrent tasks get distinct agentIds.

### Phase 2 — Handoff
Implement §4 end to end: `browser_handoff` tool, input lock, approvals notification, isidore UI iframe + mode badge + Done button + reason panel, signed tokens, WebSocket proxy with task auth, view-only↔interactive switching, trusted-event takeover detection, mandatory re-snapshot.
**Accept:** a target requiring 2FA/CAPTCHA/`isTrusted` click is completed via handoff and the agent resumes in the same session; a user clicking during Watch mode pauses the agent; no unauthenticated path reaches VNC.

### Phase 3 — Parity patches (prefer upstreaming to claudezilla)
Add `goBack`/`goForward`/`reload` (`tabs.*` APIs), `hover`, `selectOption`, batch `fillForm`, `browser_reset` (close agent tabs / fresh profile). Decide on `all_frames: true` + frame-aware refs; file upload / native dialogs may be covered by handoff initially and deferred.
**Accept:** scripted regression covering the old 17 tools passes against the new backend.

### Phase 4 — Isolation, lifecycle, hardening
Per-task display/profile/IPC/VNC; autostart via `CLAUDEZILLA_AUTOSTART_CMD` (argv, no shell); clean shutdown via `quitBrowser` with `CLAUDEZILLA_ALLOW_QUIT=1` only in the browser env; agent reaper backstop; domain/SSRF policy in the front; `evaluate` behind approvals.
**Accept:** two parallel tasks cannot see each other's cookies, screen, or tabs; killing a task leaves no orphan Firefox/display; SIGTERM-only shutdown is replaced by clean quit.

### Phase 5 — Evaluation & rollout
A/B against Selenium on a fixed task suite (forms, SPAs, consent walls, 2FA-style flows with handoff, screenshots); measure success rate, tokens, latency, handoff frequency/duration. Ship behind the existing tools-registry toggle; keep Selenium as fallback. Optional later: hybrid (Marionette only for trusted-input steps).

### Phase 6 — Local desktop mode (independent, cheap win)
Document claudezilla's stock `install-linux.sh --target pi` for local users (stdio MCP driving their real Firefox; handoff is their own screen). No harness changes.

## 6. Open questions for the implementing agent to resolve with the human

1. Where does the per-task browser container get its display number / VNC port allocation (orchestrator vs entrypoint)?
2. Does the isidore web server's reverse proxy support WebSocket upgrade for the noVNC path, or is a dedicated proxy needed?
3. Should handoff notifications reuse `request_approval` verbatim or gain a distinct `request_handoff` (or approval `kind`) so the UI can render the iframe?
4. Do 2FA/consent tasks need persistent per-user profiles across tasks (opt-in), or is per-task ephemeral enough for v1?
5. Is upstreaming Phase 3 patches to `boot-industries/claudezilla` acceptable (MIT), or should they live in a fork/wrapper?

## 7. Reference material

- Research report rev. 2 (full rationale, sources, topology diagrams, security analysis).
- claudezilla v0.7.7 (MIT): `mcp/server.js` (tools, agentId, reaper), `host/index.js` (`ALLOWED_COMMANDS`), `extension/background.js` (tabs, capture), `extension/content.js` (snapshots, events), `extension/pointer-click.js` (`isTrusted === false` note), `install/install-linux.sh` (sideload, headless systemd unit — **do not** use its `--headless` flag).
- Harness: `/opt/isidore/src/tools.ts` (builtin manifests), `worker.ts` (MCP registration), `approvals-mcp.ts` + `approvals.ts`, `server.ts`, `registry-extension.ts`.
- Precedents: Anthropic computer-use-demo (Xvfb+x11vnc+noVNC), `deputynl/novnc-firefox`, `Cyclenerd/ubuntu-vnc-browser-container`; hosted equivalents Steel handoff / Browserbase live view.

## 8. Definition of done for the delegation

Phase 0 gate passed and reported; Phases 1–4 merged behind the tools-registry toggle with Selenium fallback intact; Phase 5 numbers recorded; handoff demo (2FA-style step completed by a human via noVNC, agent resuming) attached to the PR.
