# Browser MCP — local desktop mode (Phase 6)

Local Pi users do not need isidore's remote browser container, noVNC, or the
handoff proxy. They can run claudezilla's stock stdio MCP server and let it
drive their own Firefox window on their desktop. No isidore/harness changes
are required.

## Setup

### Desktop Linux (or macOS with a desktop session)

From the machine where Pi and Firefox run:

```sh
npx -y claudezilla@latest setup --target pi
```

This installs/sideloads the Firefox extension and native-messaging host, then
prints the ready-to-use **stdio MCP entry for Pi** (typically for
`~/.pi/agent/mcp.json`). Keep the entry as printed and restart Pi (or reload
its MCP servers) so the browser tools appear in a new session.

### Headless Linux

For a headless Linux host with a virtual display, use claudezilla's headless
installer instead:

```sh
install/linux-headless.sh --target pi
```

Use the resulting `--target pi` stdio configuration the same way. The
installed browser lives on the machine's local display (or virtual display),
not in an isidore task container.

Requirements: Node/npx, a working Firefox installation accepted by the
installer, and a GUI session for desktop mode. Verify the extension is enabled
in Firefox and that the native-messaging host was installed before opening a
new Pi session.

## Topology

```text
Pi (local)
  ↕ stdio MCP
claudezilla MCP server (mcp/server.js)
  ↕ Unix socket + auth token
claudezilla native host
  ↕ Firefox native messaging
claudezilla extension
  ↕
your real Firefox window / your real profile
```

Compare this with isidore's remote mode, which adds an HTTP MCP front, a
task-scoped browser container, the approvals bridge, signed live-view tokens,
the WebSocket VNC proxy, and noVNC. None of those components are involved in
local desktop mode.

## Why handoff is trivial locally

In the remote sandbox, the user cannot touch the browser window, so the
harness needs a full remote-handoff protocol: noVNC + websockify, a loopback
VNC tunnel, task-scoped signed view/control tokens, an approvals card, input
locking while the human works, and mandatory re-snapshots afterwards.

Locally, the user is already sitting in front of the same Firefox window:

- The user sees the agent's tab, page, and session directly on their desktop.
- When the agent reaches a 2FA prompt, CAPTCHA, `isTrusted`-gated click,
  cross-origin iframe, native dialog, or payment/consent decision, the human
  simply uses the same window with their own mouse and keyboard.
- Those events are real OS/X11 input delivered directly to Firefox, so
  `isTrusted === true` by construction. They occur in the same tab, profile,
  cookies, and origin as the agent's session.
- After the human finishes, the agent re-reads the page (a fresh snapshot)
  before using any element refs. There is no control-mode token to mint and no
  remote screen stream to authenticate; the human's desktop *is* the live
  view.

For stock claudezilla, treat handoff as an explicit conversational pause: the
user performs the step in Firefox and tells Pi to continue; the agent then
re-snapshots and resumes. There is no `browser_handoff`/approval round-trip
required in local mode.

**Security note:** this mode drives the user's real browser profile, including
any logged-in sessions and cookies visible there. Only point it at pages/tasks
you trust, or use a dedicated Firefox profile if you want the automation kept
away from your daily sessions.

## Optional environment settings

### `CLAUDEZILLA_SCREENSHOT_FILES=1`

By default claudezilla returns screenshots as inline image data. For harnesses
or models that do not accept inline image content, set:

```sh
export CLAUDEZILLA_SCREENSHOT_FILES=1
```

Set it in the environment of the process that launches Firefox/the native host
(for example, before starting the installed Firefox/profile, or in the browser
environment used by the local setup). With this enabled, screenshots are
written out as files and the tool result references those local files instead
of embedding base64 image payloads — useful for keeping transcripts small. The
files live on the user's local machine and should be treated as local artifacts
(clean them up if they contain sensitive screen content).

### `firefox_evaluate` opt-in

JavaScript evaluation in the page is intentionally off by default in stock
claudezilla. Do not enable it for normal browsing tasks: it runs arbitrary code
in the user's real logged-in browser context.

If a trusted task truly needs `firefox_evaluate`, enable claudezilla's explicit
opt-in for that session/profile (the extension's opt-in control / allowed
command configuration — see claudezilla's README and popup), use it narrowly,
and disable it again when done. Notes for this repository's extension build:

- The fork's native host enforces the equivalent gate with
  `BROWSER_MCP_ALLOW_JS=1` in the browser/host environment.
- In isidore's remote mode, `browser_evaluate` is additionally intercepted by
  the approvals bridge and requires a human approval before the call is
  forwarded.
- Neither of those remote mechanisms replace stock claudezilla's local
  opt-in; `firefox_evaluate` should remain off unless the human deliberately
  turns it on.

## No harness changes

Local desktop mode is purely a Pi-side stdio MCP configuration plus the stock
claudezilla Firefox extension/native host:

- No `compose.yaml`, `browser-extension/`, or the `extension` Compose profile
  (`--profile extension`, service `browser-extension`) is needed.
- No isidore `browser_extension` optional-extension toggle or approvals /
  live-view routes are involved.
- The existing remote isidore setup remains unchanged for sandboxed tasks; the
  Selenium backend remains the default there, with the extension backend kept
  behind its toggle.
