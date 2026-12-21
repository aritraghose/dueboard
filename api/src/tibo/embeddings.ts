/// <reference types="@cloudflare/workers-types" />

import { createGoogle, type GoogleEmbeddingModelOptions } from "@ai-sdk/google";
import { createAI } from "agents/models/ai-sdk";
import { embed, embedMany } from "ai";

// ─── Gemini Embedding 2 (via AI Gateway) ────────────────────────────────────────────────────────

export const GEMINI_EMBEDDING_MODEL = "gemini-embedding-2";
export const GEMINI_EMBEDDING_DIMENSIONS = 768;
export const GEMINI_EMBEDDING_BATCH_SIZE = 100;

export type DocumentInput = string | { readonly text: string; readonly title?: string };

export interface GeminiEmbedEnv {
  readonly AI: Ai;
  readonly AI_GATEWAY_ID: string;
}

export interface EmbedCallUsage {
  readonly model: typeof GEMINI_EMBEDDING_MODEL;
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
    outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS,
  } satisfies GoogleEmbeddingModelOptions,
};

function geminiEmbeddingModel(env: GeminiEmbedEnv, options: EmbedOptions) {
  const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
  const metadata: Record<string, string> = {
    purpose: options.purpose ?? "memory",
    ...(options.userId ? { userId: options.userId } : {}),
  };
  return ai.routed(createGoogle({ apiKey: "gateway" }).embedding(GEMINI_EMBEDDING_MODEL), {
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
    if (!vector || vector.length !== GEMINI_EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector ${index} has length ${vector?.length ?? 0}, expected ${GEMINI_EMBEDDING_DIMENSIONS}`,
      );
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
  env: GeminiEmbedEnv,
  texts: readonly DocumentInput[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const model = geminiEmbeddingModel(env, options);
  const purpose = options.purpose ?? "memory";
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += GEMINI_EMBEDDING_BATCH_SIZE) {
    const values = texts.slice(start, start + GEMINI_EMBEDDING_BATCH_SIZE).map(formatDocumentPrompt);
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
        model: GEMINI_EMBEDDING_MODEL,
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
export async function embedQuery(env: GeminiEmbedEnv, text: string, options: EmbedOptions = {}): Promise<number[]> {
  const model = geminiEmbeddingModel(env, options);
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
      model: GEMINI_EMBEDDING_MODEL,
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

// ─── Legacy Qwen3 embeddings (kept until dual-read migration completes) ─────────────────────────

export const EMBEDDING_MODEL = "@cf/qwen/qwen3-embedding-0.6b";
export const EMBEDDING_DIMENSIONS = 1024;

const QUERY_INSTRUCTION =
  "Given a message or question from a user, retrieve facts about them and parts of their past conversations that help answer it";

const LEGACY_BATCH = 24;
const LEGACY_MAX_CHARS = 6000;

type LegacyEmbedEnv = { readonly AI: Ai };

type EmbeddingRun = (
  model: typeof EMBEDDING_MODEL,
  inputs: { documents?: string[]; queries?: string[]; instruction?: string },
) => Promise<{ data?: number[][]; shape?: number[] }>;

const runLegacy = async (env: LegacyEmbedEnv, inputs: Parameters<EmbeddingRun>[1], count: number) => {
  const result = await (env.AI.run.bind(env.AI) as unknown as EmbeddingRun)(EMBEDDING_MODEL, inputs);
  const vectors = result.data ?? [];
  if (vectors.length !== count || vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)) {
    throw new Error(`Embedding returned ${vectors.length} vectors for ${count} texts`);
  }
  return vectors;
};

export async function embedDocumentsLegacy(env: LegacyEmbedEnv, texts: readonly string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += LEGACY_BATCH) {
    const documents = texts.slice(start, start + LEGACY_BATCH).map((text) => text.slice(0, LEGACY_MAX_CHARS));
    out.push(...(await runLegacy(env, { documents }, documents.length)));
  }
  return out;
}

export async function embedQueryLegacy(env: LegacyEmbedEnv, text: string): Promise<number[]> {
  const [vector] = await runLegacy(
    env,
    { queries: [text.slice(0, LEGACY_MAX_CHARS)], instruction: QUERY_INSTRUCTION },
    1,
  );
  return vector!;
}
