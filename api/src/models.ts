/// <reference types="@cloudflare/workers-types" />

import { createOpenAI, type OpenAILanguageModelChatOptions, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { LanguageModelUsage } from "ai";
import type { AiModel } from "./domain/core/ai-models.ts";
import { fixStream, prepareRequest, type Signatures } from "./gemini-compat.ts";

export { type AiModel, BACKGROUND_MODEL } from "./domain/core/ai-models.ts";

export type ModelPurpose = "reply" | "memory" | "ask";

export const REASONING_EFFORT: Record<ModelPurpose, "low"> = {
  reply: "low",
  memory: "low",
  ask: "low",
};

const BINDING_ORIGIN = "https://workers-binding.ai";

// How each model is reached, always through the stage's AI Gateway.
// - "catalog": `env.AI.run(<catalog id>)` in the Responses format (Muse; BYOK via `cf-aig-no-wholesale`).
// - "provider": the gateway's provider-native endpoint through the binding; the gateway adds the stored
//   provider key (or bills Workers AI). `api` is the OpenAI format that endpoint speaks.
type ModelRoute =
  | { readonly via: "catalog"; readonly pdfs: true }
  | {
      readonly via: "provider";
      readonly path: string;
      readonly requestModel: string;
      readonly api: "chat" | "responses";
      readonly pdfs: boolean;
      readonly gemini?: true;
    };

const gemini = (requestModel: string): ModelRoute => ({
  via: "provider",
  path: "google-ai-studio/v1beta/openai",
  requestModel,
  api: "chat",
  pdfs: true,
  gemini: true,
});

const ROUTES: Record<AiModel, ModelRoute> = {
  "google/gemini-4-hydrogen": gemini("gemini-4-hydrogen"),
  "google/gemini-3.5-flash-lite": gemini("gemini-3.5-flash-lite"),
  // Not tried yet (no credit): Anthropic's OpenAI-compatible chat endpoint, which takes no PDFs.
  "anthropic/claude-opus-5.5": {
    via: "provider",
    path: "anthropic/v1",
    requestModel: "claude-opus-5-5",
    api: "chat",
    pdfs: false,
  },
  // Not tried yet (no credit): OpenAI's own Responses endpoint.
  "openai/gpt-5.5": { via: "provider", path: "openai", requestModel: "gpt-5.5", api: "responses", pdfs: true },
  "meta/muse-spark-1.3": { via: "catalog", pdfs: true },
  "@cf/thinkingmachines/inkling-2-small": {
    via: "provider",
    path: "workers-ai/v1",
    requestModel: "@cf/thinkingmachines/inkling-2-small",
    api: "chat",
    pdfs: false,
  },
};

// Whether PDFs go to the model as files; otherwise they go as their extracted text.
export const readsPdfs = (model: AiModel) => ROUTES[model].pdfs;

const speaksResponses = (route: ModelRoute) => route.via === "catalog" || route.api === "responses";

export function modelOptions(model: AiModel, purpose: ModelPurpose, { summary = false }: { summary?: boolean } = {}) {
  if (speaksResponses(ROUTES[model])) {
    const openai: OpenAIResponsesProviderOptions = {
      forceReasoning: true,
      systemMessageMode: "system",
      reasoningEffort: REASONING_EFFORT[purpose],
      reasoningSummary: summary ? "auto" : null,
    };
    return { openai };
  }
  const openai: OpenAILanguageModelChatOptions = {
    forceReasoning: true,
    systemMessageMode: "system",
    reasoningEffort: REASONING_EFFORT[purpose],
  };
  return { openai };
}

export function logModelUsage(
  model: AiModel,
  purpose: ModelPurpose,
  usage: LanguageModelUsage,
  ms: number,
  step?: number,
) {
  const input = usage.inputTokens ?? 0;
  const cached = usage.inputTokenDetails.cacheReadTokens ?? 0;
  console.log("Model usage", {
    model,
    purpose,
    ...(step !== undefined ? { step } : {}),
    effort: REASONING_EFFORT[purpose],
    input,
    cached,
    cachedPct: input > 0 ? Math.round((cached / input) * 100) : 0,
    output: usage.outputTokens ?? 0,
    reasoning: usage.outputTokenDetails.reasoningTokens ?? 0,
    ms,
  });
}

type AiRun = (
  model: string,
  inputs: unknown,
  options: {
    gateway: { id: string; metadata?: Record<string, string> };
    extraHeaders?: Record<string, string>;
    openaiEndpoint: "/v1/responses";
    returnRawResponse: true;
    signal?: AbortSignal | null;
  },
) => Promise<Response>;

export function languageModel(
  env: { AI: Ai; AI_GATEWAY_ID: string },
  model: AiModel,
  userId: string,
  purpose: ModelPurpose = "reply",
) {
  const route = ROUTES[model];
  if (route.via === "catalog") {
    const run = env.AI.run.bind(env.AI) as unknown as AiRun;
    const meta = createOpenAI({
      apiKey: "byok",
      fetch: (async (_url: unknown, init?: RequestInit) =>
        run(model, JSON.parse(String(init?.body)), {
          gateway: { id: env.AI_GATEWAY_ID, metadata: { userId, purpose } },
          extraHeaders: { "cf-aig-no-wholesale": "true" },
          openaiEndpoint: "/v1/responses",
          returnRawResponse: true,
          signal: init?.signal,
        })) as typeof fetch,
    });
    return meta.responses(model);
  }
  const binding = env.AI as unknown as { fetch: typeof fetch };
  const signatures: Signatures = new Map();
  const provider = createOpenAI({
    baseURL: `${BINDING_ORIGIN}/ai-gateway/gateways/${encodeURIComponent(env.AI_GATEWAY_ID)}/${route.path}`,
    apiKey: "byok",
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.delete("authorization");
      headers.set("cf-aig-metadata", JSON.stringify({ userId, purpose }));
      if (!route.gemini) return binding.fetch(url, { ...init, headers });
      const body = typeof init?.body === "string" ? prepareRequest(init.body, signatures) : init?.body;
      return fixStream(await binding.fetch(url, { ...init, headers, body }), signatures);
    }) as typeof fetch,
  });
  return route.api === "responses" ? provider.responses(route.requestModel) : provider.chat(route.requestModel);
}
