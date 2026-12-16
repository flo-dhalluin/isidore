# Optional sub-agent extension for isidore workers

## Research: how Pi does sub-agents

Pi has no built-in `subagent` tool in the SDK core. The reference implementation
is `@earendil-works/pi-coding-agent/examples/extensions/subagent/`, a regular
Pi extension that registers a `subagent` tool via `pi.registerTool()` and
spawns a separate `pi --mode json -p --no-session` process per child. Child
profiles are markdown files with YAML frontmatter (`name`, `description`,
`tools`, `model`, system prompt) discovered from `~/.pi/agent/agents/*.md` (and
optionally project `.pi/agents/*.md`); it supports single, parallel (max 8, 4
concurrent) and chain (`{previous}`) modes, streams JSONL events for progress,
tracks usage, and aborts children on Ctrl+C.

Relevant Pi extension/SDK facts (pinned `@earendil-works/pi-coding-agent`
1.5.0):

- Extensions register tools with `pi.registerTool({ name, description,
  parameters, execute, ... })`; `execute` receives an `ExtensionToolContext`
  with `cwd`, the active `model`, `thinkingLevel`, `modelRegistry`, and the
  abort `signal`.
- `createAgentSession()` is exported by the SDK and accepts `cwd`, `agentDir`,
  `modelRuntime`, `model`, `thinkingLevel`, `resourceLoader`,
  `settingsManager`, `sessionManager`, and `tools` (allowlist of active tool
  names). `SessionManager.inMemory(cwd)` gives a non-persistent child context.
  `DefaultResourceLoader` supports `noExtensions`, `noSkills`,
  `noPromptTemplates`, `noThemes`, `noContextFiles`, and still loads inline
  `extensionFactories`.
- `ModelRuntime` holds credentials in memory; the worker sets the OpenRouter
  key on its runtime at startup and removes it from `process.env` before any
  tool/extension runs.

## Why not spawn `pi` subprocesses in isidore

The reference extension assumes a normal Pi CLI environment. In isidore:

1. **No key for a nested CLI.** The worker receives the OpenRouter key via
   stdin and stores it in its in-memory `ModelRuntime`; it is deleted from the
   worker env and scrubbed from bash children. A nested `pi` process would
   have no credentials unless we put the key into its env/argv (a regression).
2. **Same sandbox, no extra binary needed.** The worker already runs under the
   Landlock ruleset. In-process SDK child sessions inherit those rules without
   spawning another CLI.
3. **Isolation is easy to enforce in-process.** Children get an in-memory
   session, `SettingsManager.inMemory()`, a resource loader with no discovered
   extensions/MCP/skills/prompts/context files, and only the allowlisted
   built-in coding tools of their profile. The parent's conversation/session
   and extensions (including `subagent` itself, preventing recursion) are not
   loaded. The only inline extension in a child is the scrubbed-env bash
   override, matching the worker's parent bash tool.
4. **No shared-config assumptions.** Built-in profiles live in code (no
   user-level/project agent markdown to trust or discover); the workspace's
   `.pi` is not allowed to define agents or extensions.

## Design

- `src/subagent-extension.ts`: `createSubagentExtension({ modelRuntime, ... })`
  returns a Pi `ExtensionFactory` that registers the `subagent` tool.
  - Modes: single `{agent?, task, model?}`, parallel `{tasks: [...]}` (max 8,
    4 concurrent), chain `{chain: [...]}` (`{previous}` substitution).
  - Profiles: `worker` (default; read/grep/find/ls/bash/edit/write, default
    model `openrouter/qwen/qwen4-max`), `scout` (read-only, default
    `openrouter/google/gemma-4-26b-a4b-it`), `planner` (read-only, default
    `openrouter/deepseek/deepseek-flash-latest`), `reviewer` (read-only,
    default `openrouter/qwen/qwen4-max`).
  - Each call/chain step/parallel task may pass `model` to override the
    profile default; overrides are validated against `MODEL_WHITELIST` and
    resolved via `resolveCliModel` against the shared runtime.
  - Each child uses the shared `modelRuntime` (same in-memory auth), its
    selected model and thinking level, `SessionManager.inMemory()`, and an
    isolated `DefaultResourceLoader`. Child output is capped at 50 KiB per
    child; usage/model calls count against the same task/provider account.
  - Abort signal aborts/disposes child sessions; errors are returned as tool
    results instead of crashing the parent session.
- `src/optional-extensions.ts`: metadata and validation/normalization helpers
  for optional built-ins (`subagent`, default off).
- `src/store.ts`: each `Task` carries an `extensions: string[]` snapshot
  (default `[]`). The root task's list is the conversation setting; new turns
  inherit it unless an admin follow-up explicitly overrides it.
- `src/tools.ts` / `src/runner.ts`: `builtinManifests()` includes
  `builtin:subagent` only when the task/conversation's `extensions` list asks
  for it; nothing is toggled process-globally. `subagent` is a reserved/builtin
  name so stored tools cannot shadow it.
- `src/worker.ts`: when `builtin:subagent` is present and active in the
  composed tool set, adds `createSubagentExtension(...)` to the worker's
  `extensionFactories`; otherwise the extension is never loaded.
- `src/server.ts` + templates: per-task `extensions?` on task creation and
  follow-up (task tokens always inherit the human-controlled conversation
  setting), admin-only per-conversation toggle routes
  `GET /api/tasks/{id}/extensions` and
  `POST /api/tasks/{id}/extensions/{name}/enable|disable`, a checkbox on the
  new-task form (`index.html`), and a conversation toggle on the task page
  (`task.html`). `/api/info` exposes the static definitions under
  `optional_extensions`.
