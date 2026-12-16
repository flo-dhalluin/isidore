# Brief: Task categories — config-driven model/prompt/tool dispatch (issue #34)

Proposal for https://github.com/flo-dhalluin/isidore/issues/34. Code references
verified against `main` @ `dec0730` (service sources under `isidore/src/`).

> **Issue recap:** a few task categories that trigger (1) model choice, (2) an
> optional custom prompt, (3) a tool set. Given a user input, a classifier
> model dispatches to the actual category; after a few turns the task may be
> reclassified. Example categories: question/research, basic agentic task
> (calendar entry…), full plan/research, complex coordination.
>
> Scope decision (owner): category definitions live in a **config file** for
> a start.

---

## 1. Why this fits isidore's architecture almost for free

The key observation from reading the code:

- **Every conversation turn is a fresh worker spawn.** `Runner.execute()`
  (`isidore/src/runner.ts`) composes the tool set at spawn (`resolveTools()` →
  `ToolRegistry.resolveFor()`), picks the model (`task.model ?? settings.model`
  in `buildWorkerRequest()`), and hands everything to the worker as a JSON
  request on stdin. The Pi session itself persists across turns
  (`sessionId = rootId(task)`).
- **Model and tools are therefore already per-turn decisions.** A category is
  just a named bundle of `{model, thinkingLevel, promptAppend, toolFilter}`
  resolved *before* spawn. Reclassification "after a few turns" needs no
  mid-session surgery: re-run the classifier at the next turn's spawn.
- **The SDK already supports prompt injection.** `DefaultResourceLoader`
  accepts `appendSystemPrompt?: string[]` (and `systemPromptOverride`), so the
  worker needs a ~3-line change to honor a per-category prompt addendum.
- **Additive event plumbing exists.** The worker already emits extra JSONL
  records (`credential_warning`, `approval_wait`, `interrupted`) that the
  runner turns into task state/UI. A `category` event follows the same pattern
  — no breaking change to the event stream.

So the recommended design is a **server-side, pre-spawn dispatch step**, with
the classifier running in the service process (never in the sandboxed worker).

---

## 2. Category definitions: config file

New file, human-authored, read-only to tasks: `config/categories.json` in the
repo (default), overridable via `ISIDORE_CATEGORIES_FILE` (e.g.
`<stateDir>/categories.json` for deployment-specific tuning). Loaded and
validated at startup by a new `isidore/src/categories.ts`.

```jsonc
{
  "version": 1,
  "default_category": "basic-agentic",
  "classifier": {
    "model": "openrouter/google/gemma-4-26b-a4b-it",   // must be in MODEL_WHITELIST
    "timeout_ms": 8000,
    "max_context_chars": 4000,      // conversation excerpt fed to the classifier
    "reclassify": "every-turn",     // "first-turn" | "every-turn" | "every-n-turns"
    "n_turns": 3,
    "switch_threshold": 0.7         // hysteresis, see §5
  },
  "categories": [
    {
      "id": "question",
      "description": "Factual questions, explanations, brainstorming, short research. No side effects expected.",
      "model": "openrouter/deepseek/deepseek-flash-latest",
      "thinking_level": "low",
      "prompt_append": "Answer directly and concisely. Do not create files, events or tools unless explicitly asked.",
      "tools": { "allow": ["browser", "files"] }
    },
    {
      "id": "basic-agentic",
      "description": "Single concrete action: create a calendar event, schedule a reminder, send a file, look something up and act on it.",
      "model": "openrouter/deepseek/deepseek-flash-latest",
      "thinking_level": "medium",
      "prompt_append": "Perform the requested action with the minimum number of tool calls. Confirm destructive actions via the approvals tool.",
      "tools": { "allow": ["browser", "scheduler", "files", "approvals"] }
    },
    {
      "id": "plan-research",
      "description": "Deep research, multi-source synthesis, writing reports or documents, code inspection tasks.",
      "model": "openrouter/qwen/qwen4-max",
      "thinking_level": "high",
      "prompt_append": "Plan before acting. Cite sources. Produce a structured artifact when the output is substantial.",
      "tools": { "allow": ["browser", "files", "codemode", "tool_search"] }
    },
    {
      "id": "complex-coordination",
      "description": "Multi-step projects needing tool authoring, scheduled follow-ups, sub-task spawning, or coordination across several systems.",
      "model": "openrouter/qwen/qwen4-max",
      "thinking_level": "high",
      "prompt_append": "Break the work into phases. Use the scheduler and task spawning for long-running work. Keep the user informed of progress.",
      "tools": { "allow": "*" }
    }
  ]
}
```

Schema notes:

- `id`: `^[a-z][a-z0-9_-]{0,63}$` (same convention as tool names).
- `description`: **dual purpose** — documentation for humans *and* the label
  shown to the classifier model. The classifier prompt is generated from the
  category list, so adding a category to the file automatically teaches the
  dispatcher about it. No prompt code changes needed.
- `model`: validated against `MODEL_WHITELIST` at load time (fail fast with a
  loud error, mirroring the `ISIDORE_MODEL` handling in `config.ts`). The
  whitelist stays the single source of truth; categories can never widen it.
- `tools.allow`: `"*"` or a list of tool **names** (builtins like `browser`,
  `scheduler`, … plus any registered tool name). Optionally `tools.deny` for
  subtractive lists. The filter is applied to the *already-resolved* set from
  `resolveFor()` — it can only **shrink** the set, never add tools the registry
  wouldn't have composed. This preserves the entire Phase-2/3 security model
  (scopes, pins, credential bindings, human-only extensions).
- `prompt_append`: appended to the system prompt, not the user message — keeps
  the user's transcript clean and survives across turns.
- Safety nets always kept regardless of filter: `approvals` (the gate must
  never disappear) and `files` if artifacts are expected; simplest rule:
  `approvals` is force-included, everything else is filterable.
- Unknown fields rejected; file re-read on SIGHUP or per-spawn `mtime` check
  (cheap, avoids a restart to tune descriptions).

`Settings` gains `categoriesFile: string | null`; `null`/missing file ⇒
categories feature off, behavior exactly as today (important for rollout).

---

## 3. Option A (recommended): pre-spawn dispatch in the runner

### Flow

```
POST /api/tasks (or Telegram message)
        │
        ▼
Runner.execute(task)
        │
        ├─ 1. category = task.category            (explicit override: API/UI/schedule)
        │        ?? classify(task, conversation)  (cheap model, server-side)
        │        ?? default_category              (fallback on any failure)
        │
        ├─ 2. resolved = resolveTools(task)       (unchanged registry logic)
        │     resolved = filterByCategory(resolved, category.tools)
        │
        ├─ 3. request = buildWorkerRequest(task, category.model ?? model, …)
        │     request.appendSystemPrompt = [category.prompt_append]
        │     request.category = category.id
        │
        ├─ 4. spawn worker (unchanged sandbox/env/token machinery)
        │
        └─ 5. emit additive JSONL {type:"category", id, confidence, source}
              → task.category persisted, badge in UI/Telegram
```

### The classifier (`isidore/src/classifier.ts`, new)

A single cheap chat completion against OpenRouter, server-side, using the
service's existing key and `undici` (already a dependency):

- Input: the new user message + a truncated excerpt of the conversation
  (last N turns, `max_context_chars`, text only — note attachment *names* so
  "summarize this PDF" still classifies correctly without a vision model).
- Prompt: generated from the config — category ids + descriptions, plus
  "respond with JSON `{category, confidence}`; choose the current category
  `<current>` unless the new input clearly calls for a different one".
- `response_format: {type: "json_object"}` (or json_schema where the model
  supports it), low `max_tokens` (~50), `temperature: 0`.
- Hard timeout (`timeout_ms`); on timeout, HTTP error, unparseable answer, or
  unknown category id ⇒ **fall back to the default category** and attach a
  task warning (same channel as `credential_binding_stale`). Dispatch must
  never block or fail a task.
- Cost: one small-model call per turn, a few hundred tokens — negligible next
  to the task itself. Skipped entirely when the category is explicit.

Why not run the classifier through the Pi SDK / codemode `models.classify()`?
Codemode classifiers run *inside the worker*, i.e. after the model and tools
are already chosen — too late for dispatch, and it would put the routing
decision inside the sandbox with task-controlled context. A plain server-side
HTTP call keeps the trust boundary where it belongs. (The SDK's
`ModelRuntime` could be reused server-side later if we want provider
abstraction; not needed for v1.)

### Per-file change list

| File | Change |
|---|---|
| `isidore/src/categories.ts` (new) | `CategoryDef`, `loadCategories(path)`, validation (whitelist, name regex, tool names exist-or-builtin), `filterTools(resolved, def)`, `buildClassifierPrompt(categories)` |
| `isidore/src/classifier.ts` (new) | `classifyTurn({prompt, history, current, categories, apiKey, settings}) → {category, confidence, source}` with timeout + fallback |
| `isidore/src/config.ts` | `categoriesFile` setting (`ISIDORE_CATEGORIES_FILE`), load at startup |
| `isidore/src/store.ts` | `Task.category: string \| null`, `Task.category_source: "user"\|"classifier"\|"default"\|"inherited" \| null` (+ confidence optional); add to `TASK_FIELDS`; surface in `publicTask` |
| `isidore/src/runner.ts` | dispatch step in `execute()` before `resolveTools`; filter resolved tools; extend `buildWorkerRequest` with `category`, `appendSystemPrompt`, `thinkingLevel` (field already exists in `WorkerRequest`); handle the `category` JSONL event; conversation history excerpt helper (store already has `thread(rootId)`) |
| `isidore/src/worker.ts` | `WorkerRequest.appendSystemPrompt?: string[]` → pass to `new DefaultResourceLoader({…, appendSystemPrompt})`; optionally `request.category` echoed as the additive event |
| `isidore/src/server.ts` | accept `category` in `POST /api/tasks` (validated against loaded defs; task-token path may only pick from the same list); `GET /api/categories` for the UI dropdown |
| `isidore/templates/index.html`, `task.html` | category dropdown next to the model dropdown; category badge per turn (with source: user/auto) |
| `isidore/src/telegram.ts` | show category in the turn header; optional `/category <id>` sticky override for the chat |
| `isidore/src/scheduler.ts` | schedules may carry an explicit `category` (skip classification for fired tasks — no interactive input to classify) |
| `isidore/test/categories.test.ts` (new) | config validation, tool filtering (shrink-only, approvals kept), classifier fallback paths, override precedence |

### Override precedence

```
explicit task.category (API/UI/schedule/Telegram)
  > lineage-inherited category (child tasks, see §6)
  > classifier result (with hysteresis)
  > conversation's previous category (classifier failure)
  > default_category
```

This mirrors the existing `task.model ?? settings.model` pattern: an explicit
choice always wins, exactly like the model dropdown today.

---

## 4. Alternative options (considered, not recommended for v1)

### Option B — in-worker dispatch via a Pi extension

A routing extension uses `before_agent_start` / `model_select` events to
classify and switch model/tools mid-session, even mid-turn.

- ✅ Enables *within-turn* reclassification (e.g. a "question" that turns into
  a coding task halfway through one long turn).
- ❌ Classifier runs inside the sandboxed worker with the task's API key and
  task-controlled context — a prompt-injection surface on the routing decision
  itself. Tool composition happens at spawn in the runner; changing it
  mid-session fights the Phase-2 design (immutable per-conversation tool
  cache, credential bindings resolved at spawn).
- ❌ Much more code: extension + registry-extension interplay, session
  model-switch semantics, event plumbing.
- Verdict: revisit only if turn-boundary reclassification proves too coarse.
  The SDK hooks exist (`BeforeAgentStartEvent`, `ModelSelectEvent`), so this
  remains a viable phase-2 evolution *on top of* Option A, not a replacement.

### Option C — dispatcher task + lineage spawning

A cheap "router" task classifies the input and spawns the real task via the
existing `POST /api/tasks` with `conversation_id` (Phase-3 lineage).

- ✅ Zero new dispatch machinery; reuses approvals/lineage/audit as-is.
- ❌ Two tasks per turn: latency, queue pressure (`maxWorkers: 2`), UI noise,
  and the child gets a *new workspace* — conversation continuity breaks.
- ❌ Lineage pins the parent's tools; category-based tool filtering would need
  changes to the pinning logic anyway.
- Verdict: good pattern for *complex-coordination* sub-tasks (the category can
  encourage it), wrong layer for routing every turn.

---

## 5. Reclassification design

Because each turn re-spawns, reclassification is just "classify again with
context":

- **Policy** from config: `first-turn` (sticky), `every-turn` (default), or
  `every-n-turns`.
- **Context**: last few turns (user text + truncated assistant text) + the new
  message. The classifier is told the current category and asked whether the
  new input warrants a change.
- **Hysteresis** to avoid flapping: switch only if
  `confidence ≥ switch_threshold` *and* the new category differs; otherwise
  keep the current one. An explicit user override always wins and can be
  marked sticky (`category_source: "user"` ⇒ skip classification until the
  user clears it).
- **Session continuity is safe**: the Pi session (history) persists by
  `sessionId`; model, thinking level, tool set and appended system prompt are
  all re-established at each spawn, so a category switch between turns is a
  non-event for the session. One caveat worth a test: history may contain
  tool calls for tools filtered out by the new category — models generally
  cope, but the `plan-research → question` transition (losing write tools)
  should be exercised in the test suite.
- **Mid-turn escalation** (out of scope for v1): if a `question`-category turn
  starts calling tools it doesn't have, it will simply fail/ask — the next
  user turn reclassifies. Acceptable; Option B covers it later if needed.

---

## 6. Interaction with existing features

- **Lineage (Phase 3):** child tasks spawned with `conversation_id` inherit
  the parent's *current* category by default (`category_source: "inherited"`),
  alongside `inherited_tools`. The category's tool filter applies on top of
  the pinned set (still shrink-only).
- **Scheduler:** fired schedules use their stored explicit category or the
  default; no classifier call (the prompt was classified when the schedule
  was created, if ever).
- **Credentials/approvals:** untouched. Filtering happens *after*
  `resolveFor()` and credential binding resolution, so bindings, pins, stale
  warnings and the approval gate behave exactly as today. `approvals` is
  force-kept in every category.
- **Images:** classification is text-only; the message excerpt notes
  "[user attached N image(s)]". The *task* model still comes from the
  category, so `model-capabilities.ts` vision gating must run against the
  category-chosen model (it already validates the effective model — just make
  sure dispatch happens before that check).
- **Security:** the config file is service-side and human-authored; tasks can
  neither read nor write it (it lives outside workspaces, e.g. `<stateDir>`
  root or the repo). The classifier never sees credentials or tool bindings —
  only message text. Category tool filters can only remove tools, so no
  privilege escalation path is introduced. The `category` field on
  `POST /api/tasks` from a task token is validated against the same loaded
  definitions (a task can downgrade itself, never invent a category).

---

## 7. Suggested phasing

**Phase 1 — static categories, no classifier** (small, immediately useful)
- `categories.ts` + config file + validation.
- `Task.category`, API/UI/Telegram override, `GET /api/categories`.
- Runner: category → model/thinking/tool-filter; worker: `appendSystemPrompt`.
- Category badge + additive event.
- Ships value even without auto-dispatch: users pick "research" vs "quick
  question" like they pick a model today.

**Phase 2 — classifier dispatch**
- `classifier.ts`, pre-spawn call, fallback + warnings, `category_source`.
- Config descriptions become the routing prompt; tune on real traffic.

**Phase 3 — reclassification & polish**
- History-aware classification, hysteresis, `every-n-turns` policy.
- Lineage inheritance, scheduler categories, per-category cost/timeout caps
  if needed.
- Evaluate Option B (in-worker hooks) only if turn-boundary switching proves
  too coarse.

---

## 8. Open questions

1. **Tool filter granularity:** names only (proposed) vs. also MCP sub-tools
   (e.g. allow `browser` but only read-only actions)? Names-only for v1;
   per-action filtering belongs in the tools/approvals layer, not categories.
2. **Should `question` category keep `bash`/`read`/`write`?** The Pi built-in
   coding tools are registered by the SDK, not the isidore registry — filtering
   them needs a worker-side knob (e.g. `request.disabledBuiltinTools` honored
   via `DefaultResourceLoader`/tool registration). Proposed: v1 filters only
   registry-composed tools; a `no_code_tools: true` category flag can be added
   in phase 2 if "question" turns keep editing files.
3. **Classifier model:** cheapest whitelist entry (gemma) vs. a dedicated
   tiny model added to the whitelist. Config-driven either way.
4. **Config location:** repo `config/categories.json` (versioned, reviewed)
   vs. `<stateDir>/categories.json` (deployment-tunable). Proposed: repo
   default, `ISIDORE_CATEGORIES_FILE` override — same pattern as other
   settings.
5. **Per-category `maxOutput`/timeout?** Plausible later (research tasks run
   long); trivial to add to the schema, not needed for v1.
