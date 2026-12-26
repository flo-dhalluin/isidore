/**
 * Optional Pi `subagent` extension for isidore workers.
 *
 * Research note: Pi ships a reference subagent extension
 * (examples/extensions/subagent) that spawns a separate `pi --mode json -p`
 * process per child and reads agent definitions from ~/.pi/agent/agents.
 * That model does not fit isidore's workers:
 *   - isidore keeps the OpenRouter key in memory in the worker's ModelRuntime
 *     and removes it from process.env, so a nested `pi` CLI would have no
 *     credentials unless we leaked the key into its environment;
 *   - the worker is already the sandboxed process, so in-process SDK sessions
 *     inherit the same Landlock rules without spawning another Pi binary;
 *   - child agents should not recursively load user/human extensions or MCP
 *     servers, and should not write to the parent conversation's session.
 *
 * This extension therefore runs children IN-PROCESS with the SDK:
 *   - createAgentSession() shares the worker's ModelRuntime (same in-memory
 *     model auth), uses SessionManager.inMemory() (isolated context, no
 *     session-file bleed), SettingsManager.inMemory(), and a minimal
 *     DefaultResourceLoader with no discovered extensions/skills/prompts/MCP;
 *   - the only inline extension in a child is a scrubbed-env bash override,
 *     mirroring the parent worker's bash spawnHook;
 *   - child tools are a per-profile allowlist of Pi's built-in coding tools.
 *
 * Enabled only when the runner composed the `builtin:subagent` manifest
 * (toggled by a human through the web UI, disabled by default).
 */

import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  getAgentDir,
  resolveCliModel,
  SessionManager,
  SettingsManager,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { scrubEnv } from "./env-scrub.ts";
import { MODEL_WHITELIST } from "./models.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CHAIN_STEPS = 8;
const MAX_CONCURRENCY = 4;
/** Cap model-visible output per child (bytes, like Pi's reference extension). */
const MAX_CHILD_OUTPUT_BYTES = 50 * 1024;
/** Keep stored tool details small; the full child output is still in content. */
const DETAIL_OUTPUT_CHARS = 2_000;

export interface SubagentProfile {
  name: string;
  description: string;
  /** Default isidore-whitelisted model ref for this profile; overridable per call. */
  model: string;
  tools: string[];
  systemPrompt: string;
}

export const SUBAGENT_PROFILES: readonly SubagentProfile[] = [
  {
    name: "worker",
    description: "General-purpose coding sub-agent with read/write/edit/bash tools",
    model: "openrouter/qwen/qwen4-max",
    tools: ["read", "grep", "find", "ls", "bash", "edit", "write"],
    systemPrompt:
      "You are a worker sub-agent operating in an isolated context window. Complete the delegated task " +
      "autonomously in the shared workspace using the available tools. Finish with a concise summary of " +
      "what you did, files changed, and anything the parent agent needs to know.",
  },
  {
    name: "scout",
    description: "Read-only reconnaissance sub-agent: inspect files and report compressed findings",
    model: "openrouter/google/gemma-4-26b-a4b-it",
    tools: ["read", "grep", "find", "ls"],
    systemPrompt:
      "You are a read-only scout sub-agent. Investigate the delegated question efficiently and return " +
      "compressed, concrete findings with file paths and line references. Do not modify files.",
  },
  {
    name: "planner",
    description: "Read-only planning sub-agent: inspect the codebase and produce an implementation plan",
    model: "openrouter/deepseek/deepseek-flash-latest",
    tools: ["read", "grep", "find", "ls"],
    systemPrompt:
      "You are a read-only planning sub-agent. Inspect the relevant files and return a concrete, ordered " +
      "implementation plan with exact file paths and risks. Do not modify files.",
  },
  {
    name: "reviewer",
    description: "Read-only review sub-agent: inspect changes or code for bugs and risks",
    model: "openrouter/qwen/qwen4-max",
    tools: ["read", "grep", "find", "ls"],
    systemPrompt:
      "You are a read-only review sub-agent. Look for bugs, regressions, security issues and missing tests. " +
      "Report findings ordered by severity with file paths and line references. Do not modify files.",
  },
];

const PROFILE_BY_NAME = new Map(SUBAGENT_PROFILES.map((profile) => [profile.name, profile]));
const DEFAULT_PROFILE = "worker";

export interface SubagentExtensionOptions {
  /** The worker's ModelRuntime; children share its in-memory credentials. */
  modelRuntime: ModelRuntime;
  /** Fallback when a call's context has no active model. */
  defaultModel?: ExtensionContext["model"];
  /** Fallback when a call's context has no thinking level. */
  defaultThinkingLevel?: ExtensionContext["thinkingLevel"];
  /** Workspace cwd; defaults to the calling context's cwd. */
  cwd?: string;
  /** Pi agent dir; defaults to the calling process's PI_CODING_AGENT_DIR. */
  agentDir?: string;
  /** Parent conversation session; child transcripts and usage are copied here. */
  parentSessionManager?: SessionManager;
}

export const SUBAGENT_TRANSCRIPT_ENTRY = "isidore.subagent.transcript";

export interface SubagentTranscriptMetadata {
  agent: string;
  task: string;
  model?: string;
}

/**
 * Preserve a child's complete raw session in the parent JSONL without adding
 * it to the parent LLM context. Separate usage entries make child consumption
 * visible to session accounting; nesting the messages as custom data avoids
 * counting them a second time as parent assistant messages.
 */
export function persistSubagentSession(
  parent: SessionManager,
  child: SessionManager,
  metadata: SubagentTranscriptMetadata,
): void {
  const entries = child.getEntries();
  parent.appendCustomEntry(SUBAGENT_TRANSCRIPT_ENTRY, {
    version: 1,
    ...metadata,
    header: child.getHeader(),
    entries,
  });
  const note = `${metadata.agent}: ${metadata.task.slice(0, 160)}`;
  const [fallbackProvider, ...modelParts] = (metadata.model ?? "unknown/unknown").split("/");
  const fallbackModel = modelParts.join("/") || fallbackProvider;
  for (const entry of entries) {
    if (entry.type === "usage") {
      parent.appendUsage("subagent", entry.provider, entry.model, entry.usage, note);
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      if (entry.usage) parent.appendUsage("subagent", fallbackProvider, fallbackModel, entry.usage, note);
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      parent.appendUsage(
        "subagent",
        message.provider,
        message.responseModel ?? message.model,
        message.usage,
        note,
      );
    } else if (message.role === "toolResult" && message.usage) {
      parent.appendUsage("subagent", fallbackProvider, fallbackModel, message.usage, note);
    }
  }
}

type SubagentMode = "single" | "parallel" | "chain";
type ChildStatus = "completed" | "failed" | "aborted";

export interface SubagentChildResult {
  agent: string;
  task: string;
  model?: string;
  status: ChildStatus;
  output: string;
  error?: string;
}

interface SubagentDetails {
  mode: SubagentMode;
  results: SubagentChildResult[];
}

interface SubagentTaskItem {
  agent?: string;
  task: string;
  model?: string;
}

const MODEL_OVERRIDE_DESCRIPTION = `Optional model override for this call. Must be one of the configured isidore models: ${MODEL_WHITELIST.join(", ")}. Defaults to the profile's default model.`;

const SubagentParameters = {
  type: "object",
  properties: {
    agent: {
      type: "string",
      description: `Profile for single mode (default "${DEFAULT_PROFILE}"). Built-ins: ${SUBAGENT_PROFILES.map((p) => p.name).join(", ")}.`,
    },
    task: {
      type: "string",
      description: "Task for single mode.",
    },
    model: {
      type: "string",
      description: MODEL_OVERRIDE_DESCRIPTION,
    },
    tasks: {
      type: "array",
      maxItems: MAX_PARALLEL_TASKS,
      description: "Parallel mode: array of {agent?, task, model?}; up to 8 tasks, 4 run concurrently.",
      items: {
        type: "object",
        properties: {
          agent: { type: "string", description: `Profile name (default "${DEFAULT_PROFILE}").` },
          task: { type: "string", description: "Task to delegate." },
          model: { type: "string", description: MODEL_OVERRIDE_DESCRIPTION },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
    chain: {
      type: "array",
      maxItems: MAX_CHAIN_STEPS,
      description: "Chain mode: sequential array of {agent?, task, model?}; {previous} in a task is replaced by the prior step's output.",
      items: {
        type: "object",
        properties: {
          agent: { type: "string", description: `Profile name (default "${DEFAULT_PROFILE}").` },
          task: { type: "string", description: "Task to delegate; may contain {previous}." },
          model: { type: "string", description: MODEL_OVERRIDE_DESCRIPTION },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let cut = text.length;
  while (cut > 0 && Buffer.byteLength(text.slice(0, cut), "utf8") > maxBytes) {
    cut = Math.floor(cut * 0.9);
  }
  const omitted = Buffer.byteLength(text, "utf8") - Buffer.byteLength(text.slice(0, cut), "utf8");
  return `${text.slice(0, cut)}\n\n[Output truncated: ${omitted} bytes omitted.]`;
}

function detailResults(results: SubagentChildResult[]): SubagentChildResult[] {
  return results.map((result) => ({
    ...result,
    output: result.output.length > DETAIL_OUTPUT_CHARS ? `${result.output.slice(0, DETAIL_OUTPUT_CHARS)}…` : result.output,
  }));
}

function textResult(text: string, details: SubagentDetails, isError = false): AgentToolResult<SubagentDetails> {
  return {
    content: [{ type: "text", text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function profileList(): string {
  return SUBAGENT_PROFILES.map((profile) => `${profile.name} (${profile.description}; default model ${profile.model})`).join("; ");
}

function resolveProfile(name: string | undefined): SubagentProfile | null {
  return PROFILE_BY_NAME.get(name ?? DEFAULT_PROFILE) ?? null;
}

type ChildModelSelection =
  | { model: ExtensionContext["model"]; thinkingLevel: ExtensionContext["thinkingLevel"]; modelRef: string | null }
  | { error: string };

/** Resolve a call's override, else the profile's default model, else the parent's active model. */
function resolveChildModel(
  profile: SubagentProfile,
  override: string | undefined,
  opts: SubagentExtensionOptions,
  ctx: ExtensionToolContext,
): ChildModelSelection {
  const modelRef = override?.trim() || profile.model;
  if (!modelRef) {
    return {
      model: ctx.model ?? opts.defaultModel,
      thinkingLevel: ctx.thinkingLevel ?? opts.defaultThinkingLevel,
      modelRef: null,
    };
  }
  if (!MODEL_WHITELIST.includes(modelRef)) {
    return {
      error: `Model "${modelRef}" is not in the isidore model whitelist. Allowed models: ${MODEL_WHITELIST.join(", ")}.`,
    };
  }
  const resolved = resolveCliModel({ cliModel: modelRef, modelRuntime: opts.modelRuntime });
  if (resolved.error || !resolved.model) {
    return { error: `Could not resolve model "${modelRef}": ${resolved.error ?? "unknown model"}.` };
  }
  return {
    model: resolved.model,
    thinkingLevel: resolved.thinkingLevel ?? ctx.thinkingLevel ?? opts.defaultThinkingLevel,
    modelRef,
  };
}

interface ChildSessionHooks {
  onOutput?: (partial: string) => void;
}

async function runChild(
  profile: SubagentProfile,
  task: string,
  modelOverride: string | undefined,
  opts: SubagentExtensionOptions,
  ctx: ExtensionToolContext,
  signal: AbortSignal | undefined,
  hooks: ChildSessionHooks = {},
): Promise<SubagentChildResult> {
  const requestedModel = modelOverride?.trim() || profile.model;
  const selection = resolveChildModel(profile, modelOverride, opts, ctx);
  if ("error" in selection) {
    return {
      agent: profile.name,
      task,
      ...(requestedModel ? { model: requestedModel } : {}),
      status: "failed",
      output: "",
      error: selection.error,
    };
  }
  const resolvedModelRef =
    selection.modelRef ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const base = { agent: profile.name, task, ...(resolvedModelRef ? { model: resolvedModelRef } : {}) };
  if (signal?.aborted) {
    return { ...base, status: "aborted", output: "", error: "Subagent was aborted" };
  }
  const cwd = opts.cwd ?? ctx.cwd;
  const agentDir = opts.agentDir ?? getAgentDir();
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | null = null;
  let childSessionManager: SessionManager | null = null;
  let unsubscribe: (() => void) | undefined;
  let abortListener: (() => void) | undefined;
  try {
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      // Isolated child context: no discovered/human extensions, skills,
      // prompt templates, themes, context files or MCP servers. The only
      // inline extension is a scrubbed-env bash override for defense in depth.
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      appendSystemPrompt: [profile.systemPrompt],
      extensionFactories: [
        (pi) => {
          pi.registerTool(
            createBashToolDefinition(cwd, {
              spawnHook: (spawnCtx) => ({ ...spawnCtx, env: scrubEnv(spawnCtx.env) }),
            }),
          );
        },
      ],
    });
    await resourceLoader.reload();
    childSessionManager = SessionManager.inMemory(cwd);
    const created = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: opts.modelRuntime,
      model: selection.model ?? ctx.model ?? opts.defaultModel,
      thinkingLevel: selection.thinkingLevel,
      resourceLoader,
      settingsManager,
      sessionManager: childSessionManager,
      tools: profile.tools,
    });
    session = created.session;
    await session.bindExtensions({});

    let streamed = "";
    unsubscribe = session.subscribe((event) => {
      if (!hooks.onOutput) return;
      if (event.type === "message_update" && event.message.role === "assistant") {
        const update = event.assistantMessageEvent as { type?: string; delta?: string };
        if (update.type === "text_delta" && typeof update.delta === "string") {
          streamed += update.delta;
          hooks.onOutput(streamed);
        }
      }
    });

    abortListener = () => {
      void session?.abort().catch(() => undefined);
    };
    if (signal) {
      if (signal.aborted) abortListener();
      else signal.addEventListener("abort", abortListener, { once: true });
    }

    await session.prompt(task);

    const messages = session.state.messages;
    const last = messages[messages.length - 1];
    const stopReason = last?.role === "assistant" ? last.stopReason : undefined;
    const errorMessage = last?.role === "assistant" ? last.errorMessage : undefined;
    const output = session.getLastAssistantText() ?? "";
    if (signal?.aborted || stopReason === "aborted") {
      return { ...base, status: "aborted", output, error: "Subagent was aborted" };
    }
    if (stopReason === "error") {
      return { ...base, status: "failed", output, error: errorMessage ?? "subagent request failed" };
    }
    return { ...base, status: "completed", output };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (signal?.aborted) return { ...base, status: "aborted", output: "", error: "Subagent was aborted" };
    return { ...base, status: "failed", output: "", error: message };
  } finally {
    if (opts.parentSessionManager && childSessionManager) {
      persistSubagentSession(opts.parentSessionManager, childSessionManager, {
        agent: profile.name,
        task,
        ...(resolvedModelRef ? { model: resolvedModelRef } : {}),
      });
    }
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
    unsubscribe?.();
    try {
      session?.dispose();
    } catch {
      // ignore disposal errors
    }
  }
}

function isTaskItem(value: unknown): value is SubagentTaskItem {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { task?: unknown }).task === "string" &&
    (value as { task: string }).task.trim() !== "" &&
    ((value as { agent?: unknown }).agent === undefined || typeof (value as { agent?: unknown }).agent === "string") &&
    ((value as { model?: unknown }).model === undefined ||
      (typeof (value as { model?: unknown }).model === "string" &&
        (value as { model: string }).model.trim() !== ""))
  );
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function publicOutput(result: SubagentChildResult): string {
  if (result.status === "completed") return result.output || "(no output)";
  return result.error || result.output || "(no output)";
}

export function createSubagentExtension(options: SubagentExtensionOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description: [
        "Delegate a task to isolated child Pi agents with separate context windows.",
        "Modes: single ({agent?, task, model?}), parallel ({tasks: [{agent?, task, model?}]}, up to 8 / 4 concurrent),",
        "chain ({chain: [{agent?, task, model?}]}; {previous} is replaced by the prior output).",
        `Built-in agent profiles: ${profileList()}.`,
        "Each call defaults to its profile's model and may override it with the model parameter (isidore whitelist only).",
        "Children run in-process in the same workspace with only the profile's built-in coding tools.",
      ].join(" "),
      promptSnippet: "Delegate isolated sub-tasks to child agents (single, parallel, or chain)",
      promptGuidelines: [
        "Use subagent for independent sub-tasks, codebase scouting, planning, or review where an isolated context window helps.",
      ],
      parameters: SubagentParameters as never,
      async execute(_toolCallId, rawParams, signal, onUpdate, ctx): Promise<AgentToolResult<SubagentDetails>> {
        const params = (rawParams ?? {}) as {
          agent?: unknown;
          task?: unknown;
          model?: unknown;
          tasks?: unknown;
          chain?: unknown;
        };
        const hasSingleTask = typeof params.task === "string" && params.task.trim() !== "";
        const hasSingleAgent = params.agent !== undefined;
        const hasTasks = Array.isArray(params.tasks) && params.tasks.length > 0;
        const hasChain = Array.isArray(params.chain) && params.chain.length > 0;
        const modeCount = Number(hasSingleTask) + Number(hasTasks) + Number(hasChain);

        if (modeCount !== 1) {
          return textResult(
            `Invalid parameters. Provide exactly one mode: {task, agent?}, {tasks: [...]}, or {chain: [...]}. Built-in profiles: ${profileList()}.`,
            { mode: "single", results: [] },
            true,
          );
        }
        // Reject an explicit bad single-mode agent/task combination early.
        if (hasSingleTask && hasSingleAgent && typeof params.agent !== "string") {
          return textResult("agent must be a string profile name.", { mode: "single", results: [] }, true);
        }
        if (
          params.model !== undefined &&
          (typeof params.model !== "string" || params.model.trim() === "")
        ) {
          return textResult("model must be a non-empty model name.", { mode: "single", results: [] }, true);
        }
        if (params.tasks !== undefined && !Array.isArray(params.tasks)) {
          return textResult("tasks must be an array.", { mode: "parallel", results: [] }, true);
        }
        if (params.chain !== undefined && !Array.isArray(params.chain)) {
          return textResult("chain must be an array.", { mode: "chain", results: [] }, true);
        }

        if (hasChain) {
          const chain = params.chain as unknown[];
          if (chain.length > MAX_CHAIN_STEPS) {
            return textResult(`Too many chain steps (${chain.length}). Max is ${MAX_CHAIN_STEPS}.`, { mode: "chain", results: [] }, true);
          }
          const results: SubagentChildResult[] = [];
          let previous = "";
          for (let index = 0; index < chain.length; index++) {
            const item = chain[index];
            if (!isTaskItem(item)) {
              return textResult(`Invalid chain item at step ${index + 1}: expected {agent?, task, model?}.`, { mode: "chain", results }, true);
            }
            const profile = resolveProfile(item.agent);
            if (!profile) {
              const failed: SubagentChildResult = {
                agent: item.agent ?? DEFAULT_PROFILE,
                task: item.task,
                status: "failed",
                output: "",
                error: `Unknown agent profile "${item.agent}". Built-in profiles: ${profileList()}.`,
              };
              results.push(failed);
              return textResult(`Chain stopped at step ${index + 1}: ${failed.error}`, { mode: "chain", results: detailResults(results) }, true);
            }
            const task = item.task.replace(/\{previous\}/g, previous);
            const result = await runChild(profile, task, item.model, options, ctx, signal, {
              onOutput: onUpdate
                ? (partial) => {
                    onUpdate({
                      content: [{ type: "text", text: `[${profile.name}] ${partial}` }],
                      details: {
                        mode: "chain",
                        results: detailResults([
                          ...results,
                          { ...resultPlaceholder(profile.name, task, item.model ?? profile.model), output: partial },
                        ]),
                      },
                    });
                  }
                : undefined,
            });
            results.push(result);
            if (result.status !== "completed") {
              return textResult(
                `Chain stopped at step ${index + 1} (${profile.name}): ${publicOutput(result)}`,
                { mode: "chain", results: detailResults(results) },
                true,
              );
            }
            previous = result.output;
          }
          const last = results[results.length - 1];
          return textResult(
            truncateUtf8(last.output || "(no output)", MAX_CHILD_OUTPUT_BYTES),
            { mode: "chain", results: detailResults(results) },
          );
        }

        if (hasTasks) {
          const tasks = params.tasks as unknown[];
          if (tasks.length > MAX_PARALLEL_TASKS) {
            return textResult(`Too many parallel tasks (${tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`, { mode: "parallel", results: [] }, true);
          }
          if (tasks.some((item) => !isTaskItem(item))) {
            return textResult("Invalid tasks item: expected {agent?, task, model?}.", { mode: "parallel", results: [] }, true);
          }
          const items = tasks as SubagentTaskItem[];
          const all: SubagentChildResult[] = items.map((item) => ({
            ...resultPlaceholder(
              item.agent ?? DEFAULT_PROFILE,
              item.task,
              item.model ?? resolveProfile(item.agent)?.model,
            ),
            status: "failed",
            error: "pending",
          }));
          const publish = () => {
            if (!onUpdate) return;
            const done = all.filter((result) => result.error !== "pending").length;
            onUpdate({
              content: [{ type: "text", text: `Parallel subagents: ${done}/${all.length} done, ${all.length - done} running…` }],
              details: { mode: "parallel", results: detailResults(all) },
            });
          };
          const results = await mapWithConcurrency(items, MAX_CONCURRENCY, async (item, index) => {
            const profile = resolveProfile(item.agent);
            if (!profile) {
              const failed: SubagentChildResult = {
                agent: item.agent ?? DEFAULT_PROFILE,
                task: item.task,
                status: "failed",
                output: "",
                error: `Unknown agent profile "${item.agent}". Built-in profiles: ${profileList()}.`,
              };
              all[index] = failed;
              publish();
              return failed;
            }
            const result = await runChild(profile, item.task, item.model, options, ctx, signal, {
              onOutput: (partial) => {
                all[index] = { ...all[index], output: partial, error: undefined };
                publish();
              },
            });
            all[index] = result;
            publish();
            return result;
          });
          const succeeded = results.filter((result) => result.status === "completed").length;
          const summaries = results.map((result) => {
            const status = result.status === "completed" ? "completed" : result.status;
            return `### [${result.agent}] ${status}\n\n${truncateUtf8(publicOutput(result), MAX_CHILD_OUTPUT_BYTES)}`;
          });
          return textResult(
            `Parallel: ${succeeded}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
            { mode: "parallel", results: detailResults(results) },
            succeeded === 0,
          );
        }

        // Single mode.
        const task = (params.task as string).trim();
        const agentName = typeof params.agent === "string" ? params.agent : DEFAULT_PROFILE;
        const profile = resolveProfile(agentName);
        if (!profile) {
          return textResult(
            `Unknown agent profile "${agentName}". Built-in profiles: ${profileList()}.`,
            { mode: "single", results: [] },
            true,
          );
        }
        const modelOverride = typeof params.model === "string" ? params.model : undefined;
        const result = await runChild(profile, task, modelOverride, options, ctx, signal, {
          onOutput: onUpdate
            ? (partial) => {
                onUpdate({
                  content: [{ type: "text", text: `[${profile.name}] ${partial}` }],
                  details: {
                    mode: "single",
                    results: detailResults([
                      { ...resultPlaceholder(profile.name, task, modelOverride ?? profile.model), output: partial },
                    ]),
                  },
                });
              }
            : undefined,
        });
        if (result.status !== "completed") {
          return textResult(publicOutput(result), { mode: "single", results: detailResults([result]) }, true);
        }
        return textResult(
          truncateUtf8(result.output || "(no output)", MAX_CHILD_OUTPUT_BYTES),
          { mode: "single", results: detailResults([result]) },
        );
      },
    });
  };
}

function resultPlaceholder(agent: string, task: string, model?: string): SubagentChildResult {
  return { agent, task, ...(model ? { model } : {}), status: "completed", output: "" };
}

export default createSubagentExtension;
