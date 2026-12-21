/// <reference types="@cloudflare/workers-types" />

import { type AnthropicLanguageModelOptions, createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle, type GoogleLanguageModelOptions } from "@ai-sdk/google";
import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import { type CloudflareLanguageModelId, createAI } from "agents/models/ai-sdk";
import type { LanguageModelUsage } from "ai";
import { type AiModel, type ModelPurpose, modelInfo } from "./domain/core/ai-models.ts";

export { type AiModel, BACKGROUND_MODEL, type ModelPurpose } from "./domain/core/ai-models.ts";

// Whether PDFs go to the model as files; otherwise they go as their extracted text.
export const readsPdfs = (model: AiModel) => modelInfo(model).pdfs;

export function modelOptions(
  model: AiModel,
  purpose: ModelPurpose,
  { summary = false }: { summary?: boolean } = {},
): SharedV4ProviderOptions {
  const { api, effort } = modelInfo(model);
  if (api.kind === "google") {
    // Thought summaries come back as reasoning parts only when asked for (Tibo's "Thinking" step).
    return {
      google: {
        thinkingConfig: { thinkingLevel: effort[purpose], includeThoughts: summary },
      } satisfies GoogleLanguageModelOptions,
    };
  }
  if (api.kind === "anthropic") {
    return {
      anthropic: {
        thinking: { type: "adaptive", display: summary ? "summarized" : "omitted" },
        effort: effort[purpose],
      } satisfies AnthropicLanguageModelOptions,
    };
  }
  if (api.kind === "openai") {
    const openai: OpenAIResponsesProviderOptions = {
      reasoningEffort: effort[purpose],
      reasoningSummary: summary ? "auto" : null,
    };
    return { openai };
  }
  // A model id reads its effort from `createAI`'s `reasoningEffort`, set in `languageModel`.
  return {};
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

export function languageModel(
  env: { AI: Ai; AI_GATEWAY_ID: string },
  model: AiModel,
  userId: string,
  purpose: ModelPurpose = "reply",
) {
  const { api, provider, requestModel, effort } = modelInfo(model);
  if (api.kind === "google") {
    // Cloudflare's provider routes the native request through the binding to the gateway's
    // `google-ai-studio` endpoint, dropping the placeholder key so the gateway adds our stored one.
    // `cf-aig-no-wholesale` makes a missing key an error instead of Unified Billing.
    const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
    return ai(createGoogle({ apiKey: "gateway" })(requestModel), {
      byokAlias: "default",
      metadata: { userId, purpose },
      headers: { "cf-aig-no-wholesale": "true" },
    });
  }
  if (api.kind === "anthropic") {
    // Anthropic's own Messages API through the gateway's `anthropic` route.
    const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
    return ai(createAnthropic({ apiKey: "gateway" })(requestModel), {
      byokAlias: "default",
      metadata: { userId, purpose },
      headers: { "cf-aig-no-wholesale": "true" },
    });
  }
  if (api.kind === "openai") {
    // OpenAI's own Responses API through the gateway's `openai` route, the stored key standing in
    // for the placeholder one.
    const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
    return ai(createOpenAI({ apiKey: "gateway" }).responses(requestModel), {
      byokAlias: "default",
      metadata: { userId, purpose },
      headers: { "cf-aig-no-wholesale": "true" },
    });
  }
  // Everything else is a model id that `createAI` sends to `env.AI.run`: an AI Gateway catalog id
  // (`<author>/<model>`) or a Workers AI id (`@cf/…`). Both answer in the chat-completions format,
  // which carries images but no PDFs, and read reasoning effort from `reasoningEffort`, not from
  // `providerOptions.openai`.
  const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
  const id = requestModel as CloudflareLanguageModelId;
  const options = { metadata: { userId, purpose }, reasoningEffort: effort[purpose] };
  if (provider === "workers-ai") return ai(id, options);
  // A catalog model bills through our stored key; `cf-aig-no-wholesale` makes a missing key an
  // error instead of Unified Billing.
  return ai(id, { ...options, byokAlias: "default", headers: { "cf-aig-no-wholesale": "true" } });
}
