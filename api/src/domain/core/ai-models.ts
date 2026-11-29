// ─── What users can pick ────────────────────────────────────────────────────────────────────────
// Edit this block to change Tibo's default model family or which families users can choose.
// It's shared by the API and the website, so deploy both after a change. A user whose saved family
// is turned off gets the default from their next message, and Settings shows the default for them.
// Before turning a family on: add its provider key to each stage's AI Gateway, then try it with
// `POST …/dev/model-probe?model=<its model id>&tools` under `alchemy dev`.

export const DEFAULT_MODEL_FAMILY: ModelFamily = "gemini";

export const MODEL_FAMILY_AVAILABLE: Record<ModelFamily, boolean> = {
  gemini: true,
  claude: false, // no Anthropic credit yet
  gpt: false, // no OpenAI credit yet
  muse: false, // Meta credit kept for pictures only
  "thinking-machines": false, // extra Workers AI charges
};

// The model behind memory work, file notes and the Ask page, whatever the user picked.
export const BACKGROUND_MODEL: AiModel = "google/gemini-3.5-flash-lite";

// ─── The catalog ────────────────────────────────────────────────────────────────────────────────

export const AI_MODELS = [
  "google/gemini-4-hydrogen",
  "google/gemini-3.5-flash-lite",
  "anthropic/claude-opus-5.5",
  "openai/gpt-5.5",
  "meta/muse-spark-1.3",
  "@cf/thinkingmachines/inkling-2-small",
] as const;
export type AiModel = (typeof AI_MODELS)[number];

export const MODEL_FAMILIES = ["gemini", "claude", "gpt", "muse", "thinking-machines"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export interface ModelFamilyInfo {
  readonly label: string;
  readonly model: AiModel;
  readonly modelLabel: string;
}

export const MODEL_FAMILY_INFO: Record<ModelFamily, ModelFamilyInfo> = {
  gemini: { label: "Gemini Model Family", model: "google/gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen" },
  claude: { label: "Claude Model Family", model: "anthropic/claude-opus-5.5", modelLabel: "Claude Opus 5.5" },
  gpt: { label: "GPT Model Family", model: "openai/gpt-5.5", modelLabel: "GPT-5.5" },
  muse: { label: "Muse Model Family", model: "meta/muse-spark-1.3", modelLabel: "Muse Spark 1.3" },
  "thinking-machines": {
    label: "Thinking Machines Models",
    model: "@cf/thinkingmachines/inkling-2-small",
    modelLabel: "Inkling 2 Small",
  },
};

export const isFamilyAvailable = (family: ModelFamily) => MODEL_FAMILY_AVAILABLE[family];

export const effectiveFamily = (family: ModelFamily | null | undefined): ModelFamily =>
  family && isFamilyAvailable(family) ? family : DEFAULT_MODEL_FAMILY;

export const modelForFamily = (family: ModelFamily | null | undefined): AiModel =>
  MODEL_FAMILY_INFO[effectiveFamily(family)].model;
