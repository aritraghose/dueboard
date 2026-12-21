/// <reference types="@cloudflare/workers-types" />

import { createGoogle, type GoogleEmbeddingModelOptions } from "@ai-sdk/google";
import { createAI } from "agents/models/ai-sdk";
import { embed, embedMany } from "ai";

export const EMBEDDING_MODEL = "gemini-embedding-2";
export const EMBEDDING_DIMENSIONS = 768;
export const EMBEDDING_BATCH_SIZE = 100;

export type DocumentInput = string | { readonly text: string; readonly title?: string };

export interface EmbedEnv {
  readonly AI: Ai;
  readonly AI_GATEWAY_ID: string;
}

export interface EmbedCallUsage {
  readonly model: typeof EMBEDDING_MODEL;
  readonly kind: "documents" | "query";
  readonly count: number;
  readonly tokens: number | null;
  readonly ms: number;
  readonly logId?: string;
}

export interface EmbedOptions {
  readonly userId?: string;
  readonly purpose?: string;
  readonly abortSignal?: AbortSignal;
  readonly onUsage?: (usage: EmbedCallUsage) => void;
}

/** Formats a document for gemini-embedding-2 (prompt prefix replaces deprecated taskType). */
export function formatDocumentPrompt(input: DocumentInput): string {
  const text = typeof input === "string" ? input : input.text;
  const title = (typeof input === "string" ? undefined : input.title)?.trim() || "none";
  return `title: ${title} | text: ${text}`;
}

/** Formats a search query for gemini-embedding-2 (prompt prefix replaces deprecated taskType). */
export function formatQueryPrompt(text: string): string {
  return `task: search result | query: ${text}`;
}

const GOOGLE_EMBEDDING_OPTIONS = {
  google: {
    outputDimensionality: EMBEDDING_DIMENSIONS,
  } satisfies GoogleEmbeddingModelOptions,
};

function embeddingModel(env: EmbedEnv, options: EmbedOptions) {
  const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
  const metadata: Record<string, string> = {
    purpose: options.purpose ?? "memory",
    ...(options.userId ? { userId: options.userId } : {}),
  };
  return ai.routed(createGoogle({ apiKey: "gateway" }).embedding(EMBEDDING_MODEL), {
    byokAlias: "default",
    metadata,
    headers: { "cf-aig-no-wholesale": "true" },
  });
}

function assertEmbeddings(vectors: readonly number[][], expectedCount: number): number[][] {
  if (vectors.length !== expectedCount) {
    throw new Error(`Embedding returned ${vectors.length} vectors for ${expectedCount} texts`);
  }
  for (let index = 0; index < vectors.length; index += 1) {
    const vector = vectors[index];
    if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Embedding vector ${index} has length ${vector?.length ?? 0}, expected ${EMBEDDING_DIMENSIONS}`);
    }
    if (vector.some((value) => !Number.isFinite(value))) {
      throw new Error(`Embedding vector ${index} contains a non-finite number`);
    }
  }
  return vectors as number[][];
}

function readPromptTokens(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const usage = (body as { usageMetadata?: { promptTokenCount?: unknown } }).usageMetadata;
  return typeof usage?.promptTokenCount === "number" && Number.isFinite(usage.promptTokenCount)
    ? usage.promptTokenCount
    : null;
}

function readLogId(providerMetadata: unknown, headers: Record<string, string> | undefined): string | undefined {
  const cloudflare =
    providerMetadata && typeof providerMetadata === "object"
      ? (providerMetadata as { cloudflare?: { logId?: unknown } }).cloudflare
      : undefined;
  if (typeof cloudflare?.logId === "string" && cloudflare.logId) return cloudflare.logId;
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "cf-aig-log-id" && value) return value;
  }
  return undefined;
}

function recordUsage(purpose: string, usage: EmbedCallUsage, onUsage: EmbedOptions["onUsage"]) {
  console.log("Embedding usage", {
    model: usage.model,
    purpose,
    kind: usage.kind,
    count: usage.count,
    tokens: usage.tokens,
    ms: usage.ms,
    ...(usage.logId ? { logId: usage.logId } : {}),
  });
  onUsage?.(usage);
}

/** Embeds one or more documents with gemini-embedding-2 (768d), batching at most 100 per call. */
export async function embedDocuments(
  env: EmbedEnv,
  texts: readonly DocumentInput[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const model = embeddingModel(env, options);
  const purpose = options.purpose ?? "memory";
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const values = texts.slice(start, start + EMBEDDING_BATCH_SIZE).map(formatDocumentPrompt);
    const started = Date.now();
    const result = await embedMany({
      model,
      values,
      providerOptions: GOOGLE_EMBEDDING_OPTIONS,
      abortSignal: options.abortSignal,
    });
    const vectors = assertEmbeddings(result.embeddings, values.length);
    const firstResponse = result.responses?.[0];
    recordUsage(
      purpose,
      {
        model: EMBEDDING_MODEL,
        kind: "documents",
        count: values.length,
        tokens: readPromptTokens(firstResponse?.body),
        ms: Date.now() - started,
        logId: readLogId(result.providerMetadata, firstResponse?.headers),
      },
      options.onUsage,
    );
    out.push(...vectors);
  }
  return out;
}

/** Embeds a single search query with gemini-embedding-2 (768d). */
export async function embedQuery(env: EmbedEnv, text: string, options: EmbedOptions = {}): Promise<number[]> {
  const model = embeddingModel(env, options);
  const purpose = options.purpose ?? "memory";
  const started = Date.now();
  const result = await embed({
    model,
    value: formatQueryPrompt(text),
    providerOptions: GOOGLE_EMBEDDING_OPTIONS,
    abortSignal: options.abortSignal,
  });
  const [vector] = assertEmbeddings([result.embedding], 1);
  recordUsage(
    purpose,
    {
      model: EMBEDDING_MODEL,
      kind: "query",
      count: 1,
      tokens: readPromptTokens(result.response?.body),
      ms: Date.now() - started,
      logId: readLogId(result.providerMetadata, result.response?.headers),
    },
    options.onUsage,
  );
  return vector!;
}
