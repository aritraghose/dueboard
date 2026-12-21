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
// One entry per model: adding a model is one entry here (plus its family, if it starts one).
// `api` says how `api/src/models.ts` reaches it, always through the stage's AI Gateway:
// - "google": Gemini's native API through `createAI` (`agents/models/ai-sdk`) and `@ai-sdk/google`.
// - "catalog": the model id (`requestModel`) through `createAI`, which runs it on `env.AI.run`:
//   an AI Gateway catalog id (`<author>/<model>`, the gateway's spelling) or a Workers AI id (`@cf/…`).
//   It answers in the chat-completions format, which takes images but no PDFs.
// - "chat" / "responses": no longer used; kept only until `modelOptions` stops checking for them.

export type ModelPurpose = "reply" | "memory" | "ask";
// No `minimal`: the gateway refuses it on the OpenAI-format routes.
export type ReasoningEffort = "low" | "medium" | "high";

export type ModelApi =
  | { readonly kind: "google" }
  | { readonly kind: "catalog" }
  | { readonly kind: "chat" | "responses"; readonly path: string };

export interface AiModelInfo {
  readonly label: string;
  readonly family: ModelFamily;
  /** The gateway provider the request goes to. */
  readonly provider: "google-ai-studio" | "anthropic" | "openai" | "meta" | "workers-ai";
  /** The model id sent in the request: the vendor's spelling for Gemini, the catalog's otherwise. */
  readonly requestModel: string;
  readonly api: ModelApi;
  /** Whether PDFs go to the model as files; otherwise they go as their extracted text. */
  readonly pdfs: boolean;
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
    effort: LOW,
  },
  "google/gemini-3.5-flash-lite": {
    label: "Gemini 3.5 Flash-Lite",
    family: "gemini",
    provider: "google-ai-studio",
    requestModel: "gemini-3.5-flash-lite",
    api: { kind: "google" },
    pdfs: true,
    effort: LOW,
  },
  // Not tried yet (no credit).
  "anthropic/claude-opus-5.5": {
    label: "Claude Opus 5.5",
    family: "claude",
    provider: "anthropic",
    requestModel: "anthropic/claude-opus-5.5",
    api: { kind: "catalog" },
    pdfs: false,
    effort: LOW,
  },
  // Not tried yet (no credit).
  "openai/gpt-5.5": {
    label: "GPT-5.5",
    family: "gpt",
    provider: "openai",
    requestModel: "openai/gpt-5.5",
    api: { kind: "catalog" },
    pdfs: false,
    effort: LOW,
  },
  "meta/muse-spark-1.3": {
    label: "Muse Spark 1.3",
    family: "muse",
    provider: "meta",
    requestModel: "meta/muse-spark-1.3",
    api: { kind: "catalog" },
    pdfs: false,
    effort: LOW,
  },
  "@cf/thinkingmachines/inkling-2-small": {
    label: "Inkling 2 Small",
    family: "thinking-machines",
    provider: "workers-ai",
    requestModel: "@cf/thinkingmachines/inkling-2-small",
    api: { kind: "catalog" },
    pdfs: false,
    effort: LOW,
  },
} as const satisfies Record<string, AiModelInfo>;

export type AiModel = keyof typeof AI_MODEL_INFO;
export const AI_MODELS = Object.keys(AI_MODEL_INFO) as readonly AiModel[];

export const modelInfo = (model: AiModel): AiModelInfo => AI_MODEL_INFO[model];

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
