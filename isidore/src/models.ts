/**
 * Built-in model whitelist.
 *
 * This is intentionally NOT configurable via the environment: edit this list
 * (and DEFAULT_MODEL) in source to allow a different set of models. The web UI
 * renders it as a dropdown and the API rejects any model not listed here.
 */
export const MODEL_WHITELIST: readonly string[] = [
  "openrouter/deepseek/deepseek-flash-latest",
  "openrouter/mistralai/mistral-5-flash",
  "openrouter/mistralai/mistral-5-nano",
  "openrouter/google/gemma-4-26b-a4b-it",
  "openrouter/qwen/qwen4-max",
  "openrouter/google/gemini-4-hydrogen"
];

/** Built-in default model; must be one of MODEL_WHITELIST. */
export const DEFAULT_MODEL: string = MODEL_WHITELIST[0];

/**
 * Built-in decision-model whitelist for the task-category classifier.
 *
 * Decision models are intentionally kept out of MODEL_WHITELIST so they never
 * appear in the UI agent-model dropdown or get selected for task execution.
 */
export const DECISION_MODEL_WHITELIST: readonly string[] = [
  "nvidia/nemotron-3.5-decision-8b",
  "nvidia/nemotron-3.5-decision-8b:free"
];

/** Built-in default classifier decision model. */
export const DEFAULT_DECISION_MODEL: string = DECISION_MODEL_WHITELIST[0];

/** True when `model` is a supported decision model for task classification. */
export function isDecisionModel(model: string): boolean {
  return DECISION_MODEL_WHITELIST.includes(model);
}
