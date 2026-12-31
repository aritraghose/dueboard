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

// The decision model behind the safety checks (`api/src/safety.ts`) and memory gates. Moving to another
// one is one entry in `DECISION_MODEL_INFO` plus this line; re-check its `threshold` and the memory
// cutoffs first, since each model spreads its probabilities differently.
export const DECISION_MODEL: DecisionModel = "google/gemini-decision-2";

// The live model behind voice calls with Tibo: `id` is the gateway catalog's, `requestModel` Google's own.
export const CALL_MODEL = { id: "google/gemini-live-1", requestModel: "gemini-live-1", voice: "Puck" } as const;

// ─── The catalog ────────────────────────────────────────────────────────────────────────────────
// One entry per model: adding a model is one entry here (plus its family, if it starts one).
// `api` says how `api/src/models.ts` reaches it, always through the stage's AI Gateway:
// - "google": Gemini's native API through `createAI` (`agents/models/ai-sdk`) and `@ai-sdk/google`.
// - "anthropic": Anthropic's own Messages API through `createAI` and `@ai-sdk/anthropic`.
// - "openai": OpenAI's own Responses API through `createAI` and `@ai-sdk/openai`.
// - "meta": Meta's Responses API through `@ai-sdk/meta`, sent to the gateway catalog's
//   `meta/<model>` on `env.AI.run`; the gateway has no Meta route for `createAI` yet.
// - "workers-ai": the `@cf/…` id through `createAI`, in the chat-completions format (no PDFs).

export type ModelPurpose = "reply" | "memory" | "ask";
export type ReasoningEffort = "low" | "medium" | "high";

export type ModelApi = { readonly kind: "google" | "anthropic" | "openai" | "meta" | "workers-ai" };

export interface AiModelInfo {
  readonly label: string;
  readonly family: ModelFamily;
  /** The gateway provider the request goes to. */
  readonly provider: "google-ai-studio" | "anthropic" | "openai" | "meta" | "workers-ai";
  /** The model id sent: the vendor's spelling for a provider's own model, the Workers AI id otherwise. */
  readonly requestModel: string;
  readonly api: ModelApi;
  /** Whether PDFs go to the model as files; otherwise they go as their extracted text. */
  readonly pdfs: boolean;
  /** Whether voice notes go to the model as sound; otherwise only their transcript goes. */
  readonly audio: boolean;
  /** Reasoning effort for each kind of call. */
  readonly effort: Readonly<Record<ModelPurpose, ReasoningEffort>>;
}

const LOW: Readonly<Record<ModelPurpose, ReasoningEffort>> = { reply: "low", memory: "low", ask: "low" };

export const AI_MODEL_INFO = {
  "google/gemini-helium": {
    label: "Gemini Helium",
    family: "gemini",
    provider: "google-ai-studio",
    requestModel: "gemini-helium",
    api: { kind: "google" },
    pdfs: true,
    audio: true,
    effort: LOW,
  },
  "google/gemini-3.5-flash-lite": {
    label: "Gemini 3.5 Flash-Lite",
    family: "gemini",
    provider: "google-ai-studio",
    requestModel: "gemini-3.5-flash-lite",
    api: { kind: "google" },
    pdfs: true,
    audio: true,
    effort: LOW,
  },
  // Not tried yet (no credit).
  "anthropic/claude-opus-5.5": {
    label: "Claude Opus 5.5",
    family: "claude",
    provider: "anthropic",
    requestModel: "claude-opus-5-5",
    api: { kind: "anthropic" },
    pdfs: true,
    audio: false,
    effort: LOW,
  },
  // Not tried yet (no credit).
  "openai/gpt-5.5": {
    label: "GPT-5.5",
    family: "gpt",
    provider: "openai",
    requestModel: "gpt-5.5",
    api: { kind: "openai" },
    pdfs: true,
    audio: false,
    effort: LOW,
  },
  "meta/muse-spark-1.3": {
    label: "Muse Spark 1.3",
    family: "muse",
    provider: "meta",
    requestModel: "muse-spark-1.3",
    api: { kind: "meta" },
    pdfs: true,
    audio: false,
    effort: LOW,
  },
  "@cf/thinkingmachines/inkling-2-small": {
    label: "Inkling 2 Small",
    family: "thinking-machines",
    provider: "workers-ai",
    requestModel: "@cf/thinkingmachines/inkling-2-small",
    api: { kind: "workers-ai" },
    pdfs: false,
    audio: false,
    effort: LOW,
  },
} as const satisfies Record<string, AiModelInfo>;

export type AiModel = keyof typeof AI_MODEL_INFO;
export const AI_MODELS = Object.keys(AI_MODEL_INFO) as readonly AiModel[];

export const modelInfo = (model: AiModel): AiModelInfo => AI_MODEL_INFO[model];

// ─── Decision models ────────────────────────────────────────────────────────────────────────────
// Models that answer typed yes/no questions with calibrated probabilities and write no text. They run
// on `env.AI.run(<catalog id>, { input, questions })` through the stage's AI Gateway, with our stored
// key, as Cloudflare's catalog page shows. The id is the gateway catalog's spelling.

export interface DecisionModelInfo {
  readonly label: string;
  /** A yes answer at or above this probability counts. Gemini Decision 2 answers across the full 0–1. */
  readonly threshold: number;
}

export const DECISION_MODEL_INFO = {
  "google/gemini-decision-2": { label: "Gemini Decision 2", threshold: 0.7 },
} as const satisfies Record<string, DecisionModelInfo>;

export type DecisionModel = keyof typeof DECISION_MODEL_INFO;

// ─── Families ───────────────────────────────────────────────────────────────────────────────────

export const MODEL_FAMILIES = ["gemini", "claude", "gpt", "muse", "thinking-machines"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export interface ModelFamilyInfo {
  readonly label: string;
  readonly model: AiModel;
  readonly modelLabel: string;
}

// Each family's label and the one model Tibo uses for it.
const FAMILY_MODELS: Record<ModelFamily, { readonly label: string; readonly model: AiModel }> = {
  gemini: { label: "Gemini Model Family", model: "google/gemini-helium" },
  claude: { label: "Claude Model Family", model: "anthropic/claude-opus-5.5" },
  gpt: { label: "GPT Model Family", model: "openai/gpt-5.5" },
  muse: { label: "Muse Model Family", model: "meta/muse-spark-1.3" },
  "thinking-machines": { label: "Thinking Machines Models", model: "@cf/thinkingmachines/inkling-2-small" },
};

export const MODEL_FAMILY_INFO = Object.fromEntries(
  MODEL_FAMILIES.map((family) => {
    const { label, model } = FAMILY_MODELS[family];
    return [family, { label, model, modelLabel: AI_MODEL_INFO[model].label }];
  }),
) as Record<ModelFamily, ModelFamilyInfo>;

export const isFamilyAvailable = (family: ModelFamily) => MODEL_FAMILY_AVAILABLE[family];

export const effectiveFamily = (family: ModelFamily | null | undefined): ModelFamily =>
  family && isFamilyAvailable(family) ? family : DEFAULT_MODEL_FAMILY;

export const modelForFamily = (family: ModelFamily | null | undefined): AiModel =>
  MODEL_FAMILY_INFO[effectiveFamily(family)].model;
