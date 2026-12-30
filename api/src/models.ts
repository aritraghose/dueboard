/// <reference types="@cloudflare/workers-types" />

import { type AnthropicLanguageModelOptions, createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle, type GoogleLanguageModelOptions } from "@ai-sdk/google";
import { createMeta, type MetaLanguageModelResponsesOptions } from "@ai-sdk/meta";
import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import { type CloudflareLanguageModelId, createAI } from "agents/models/ai-sdk";
import type { LanguageModelUsage } from "ai";
import { type AiModel, type DecisionModel, type ModelPurpose, modelInfo } from "./domain/core/ai-models.ts";

export { type AiModel, BACKGROUND_MODEL, type ModelPurpose } from "./domain/core/ai-models.ts";

// Whether PDFs go to the model as files; otherwise they go as their extracted text.
export const readsPdfs = (model: AiModel) => modelInfo(model).pdfs;

// Whether voice notes go to the model as sound; otherwise only their transcript goes.
export const hearsAudio = (model: AiModel) => modelInfo(model).audio;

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
  if (api.kind === "meta") {
    return {
      meta: {
        reasoningEffort: effort[purpose],
        reasoningSummary: summary ? "auto" : null,
      } satisfies MetaLanguageModelResponsesOptions,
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

/** A decision model's token count: input only, since it writes nothing. */
export interface DecisionUsage {
  readonly inputTokens: number;
}

export function logModelUsage(
  model: AiModel,
  purpose: ModelPurpose,
  usage: LanguageModelUsage,
  ms: number,
  step?: number,
): void;
export function logModelUsage(model: DecisionModel, purpose: "safety", usage: DecisionUsage, ms: number): void;
export function logModelUsage(
  model: AiModel | DecisionModel,
  purpose: ModelPurpose | "safety",
  usage: LanguageModelUsage | DecisionUsage,
  ms: number,
  step?: number,
) {
  const input = usage.inputTokens ?? 0;
  const full = "inputTokenDetails" in usage ? usage : null;
  const cached = full?.inputTokenDetails.cacheReadTokens ?? 0;
  console.log("Model usage", {
    model,
    purpose,
    ...(step !== undefined ? { step } : {}),
    ...(purpose !== "safety" ? { effort: modelInfo(model as AiModel).effort[purpose] } : {}),
    input,
    cached,
    cachedPct: input > 0 ? Math.round((cached / input) * 100) : 0,
    output: full?.outputTokens ?? 0,
    reasoning: full?.outputTokenDetails.reasoningTokens ?? 0,
    ms,
  });
}

export function languageModel(
  env: { AI: Ai; AI_GATEWAY_ID: string },
  model: AiModel,
  userId: string,
  purpose: ModelPurpose = "reply",
) {
  const { api, requestModel, effort } = modelInfo(model);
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
  if (api.kind === "meta") {
    return createMeta({ apiKey: "gateway", fetch: metaThroughRun(env, { userId, purpose }) })(requestModel);
  }
  // A Workers AI id (`@cf/…`), Cloudflare's recommended form for its own models: `createAI` runs it on
  // `env.AI.run` in the chat-completions format, which carries images but no PDFs, with the effort
  // from `reasoningEffort`. Workers AI bills Cloudflare's own account, so there is no key to choose.
  const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
  return ai(requestModel as CloudflareLanguageModelId, {
    metadata: { userId, purpose },
    reasoningEffort: effort[purpose],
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

// Meta's provider builds Muse's Responses request, but AI Gateway has no provider-native route for
// Meta yet, so `createAI` cannot carry it. This `fetch` sends that request to the gateway catalog's
// `meta/<model>` on `env.AI.run` instead, in the Responses format, and hands back the raw answer for
// Meta's own parser. `cf-aig-no-wholesale` makes a missing key an error instead of Unified Billing.
// Once the gateway has a Meta route, drop this and use
// `createAI(...)(createMeta({ apiKey: "gateway" })(requestModel), { byokAlias: "default", … })`.
function metaThroughRun(env: { AI: Ai; AI_GATEWAY_ID: string }, metadata: Record<string, string>): typeof fetch {
  const run = env.AI.run.bind(env.AI) as unknown as AiRun;
  return (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    const model = `meta/${body.model}`;
    return run(
      model,
      { ...body, model },
      {
        gateway: { id: env.AI_GATEWAY_ID, metadata },
        extraHeaders: { "cf-aig-no-wholesale": "true" },
        openaiEndpoint: "/v1/responses",
        returnRawResponse: true,
        signal: init?.signal,
      },
    );
  }) as typeof fetch;
}
