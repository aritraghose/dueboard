/// <reference types="@cloudflare/workers-types" />

import { createOpenAI, type OpenAILanguageModelChatOptions, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { LanguageModelUsage } from "ai";
import { type AiModel, type ModelPurpose, modelInfo } from "./domain/core/ai-models.ts";
import { fixStream, prepareRequest, type Signatures } from "./gemini-compat.ts";

export { type AiModel, BACKGROUND_MODEL, type ModelPurpose } from "./domain/core/ai-models.ts";

const BINDING_ORIGIN = "https://workers-binding.ai";

// Whether PDFs go to the model as files; otherwise they go as their extracted text.
export const readsPdfs = (model: AiModel) => modelInfo(model).pdfs;

export function modelOptions(model: AiModel, purpose: ModelPurpose, { summary = false }: { summary?: boolean } = {}) {
  const { api, effort } = modelInfo(model);
  if (api.kind !== "chat") {
    const openai: OpenAIResponsesProviderOptions = {
      forceReasoning: true,
      systemMessageMode: "system",
      reasoningEffort: effort[purpose],
      reasoningSummary: summary ? "auto" : null,
    };
    return { openai };
  }
  const openai: OpenAILanguageModelChatOptions = {
    forceReasoning: true,
    systemMessageMode: "system",
    reasoningEffort: effort[purpose],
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
    effort: modelInfo(model).effort[purpose],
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
  const { api, requestModel } = modelInfo(model);
  if (api.kind === "catalog") {
    const run = env.AI.run.bind(env.AI) as unknown as AiRun;
    const meta = createOpenAI({
      apiKey: "byok",
      fetch: (async (_url: unknown, init?: RequestInit) =>
        run(requestModel, JSON.parse(String(init?.body)), {
          gateway: { id: env.AI_GATEWAY_ID, metadata: { userId, purpose } },
          extraHeaders: { "cf-aig-no-wholesale": "true" },
          openaiEndpoint: "/v1/responses",
          returnRawResponse: true,
          signal: init?.signal,
        })) as typeof fetch,
    });
    return meta.responses(requestModel);
  }
  const binding = env.AI as unknown as { fetch: typeof fetch };
  const signatures: Signatures = new Map();
  const provider = createOpenAI({
    baseURL: `${BINDING_ORIGIN}/ai-gateway/gateways/${encodeURIComponent(env.AI_GATEWAY_ID)}/${api.path}`,
    apiKey: "byok",
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.delete("authorization");
      headers.set("cf-aig-metadata", JSON.stringify({ userId, purpose }));
      if (!api.gemini) return binding.fetch(url, { ...init, headers });
      const body = typeof init?.body === "string" ? prepareRequest(init.body, signatures) : init?.body;
      return fixStream(await binding.fetch(url, { ...init, headers, body }), signatures);
    }) as typeof fetch,
  });
  return api.kind === "responses" ? provider.responses(requestModel) : provider.chat(requestModel);
}
