import { describe, expect, test } from "bun:test";
import {
  type EmbedCallUsage,
  embedDocuments,
  embedQuery,
  formatDocumentPrompt,
  formatQueryPrompt,
  GEMINI_EMBEDDING_BATCH_SIZE,
  GEMINI_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  type GeminiEmbedEnv,
} from "./embeddings.ts";

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const unitVector = (dims = GEMINI_EMBEDDING_DIMENSIONS, seed = 0): number[] => {
  const values = Array.from({ length: dims }, (_, i) => ((i + seed) % 7) + 1);
  const norm = Math.sqrt(values.reduce((sum, x) => sum + x * x, 0));
  return values.map((x) => x / norm);
};

const quiet = <T>(run: () => Promise<T>) => {
  const { log } = console;
  console.log = () => {};
  return run().finally(() => {
    console.log = log;
  });
};

function mockGatewayEnv(
  options: { dims?: number; overrideCount?: number; promptTokens?: number; logId?: string } = {},
): { env: GeminiEmbedEnv; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const body = bodyText ? JSON.parse(bodyText) : null;
    requests.push({ url, method: init?.method ?? "GET", headers, body });

    const dims = options.dims ?? GEMINI_EMBEDDING_DIMENSIONS;
    const responseHeaders: Record<string, string> = { "content-type": "application/json" };
    if (options.logId) responseHeaders["cf-aig-log-id"] = options.logId;

    if (url.endsWith(":batchEmbedContents")) {
      const count = options.overrideCount ?? (body as { requests: unknown[] }).requests.length;
      const embeddings = Array.from({ length: count }, (_, i) => ({ values: unitVector(dims, i) }));
      return new Response(
        JSON.stringify({
          embeddings,
          ...(options.promptTokens !== undefined ? { usageMetadata: { promptTokenCount: options.promptTokens } } : {}),
        }),
        { status: 200, headers: responseHeaders },
      );
    }

    return new Response(
      JSON.stringify({
        embedding: { values: unitVector(dims, 0) },
        ...(options.promptTokens !== undefined ? { usageMetadata: { promptTokenCount: options.promptTokens } } : {}),
      }),
      { status: 200, headers: responseHeaders },
    );
  };

  return {
    env: {
      AI: { fetch: fetchMock } as unknown as Ai,
      AI_GATEWAY_ID: "gw-test",
    },
    requests,
  };
}

describe("prompt prefixes", () => {
  test("formats plain document text with title: none", () => {
    expect(formatDocumentPrompt("Lives in Seattle.")).toBe("title: none | text: Lives in Seattle.");
  });

  test("formats titled document and trims blank titles back to none", () => {
    expect(formatDocumentPrompt({ title: "Tue Dec 21", text: "Ran 5k in the morning." })).toBe(
      "title: Tue Dec 21 | text: Ran 5k in the morning.",
    );
    expect(formatDocumentPrompt({ title: "   ", text: "No title" })).toBe("title: none | text: No title");
  });

  test("formats query with search result task prefix", () => {
    expect(formatQueryPrompt("where do I live?")).toBe("task: search result | query: where do I live?");
  });
});

describe("gateway routing and options", () => {
  test("embedQuery routes through AI Gateway google-ai-studio with BYOK default, no-wholesale, and 768 dims", async () => {
    const { env, requests } = mockGatewayEnv({ promptTokens: 14, logId: "log-q1" });
    const usages: EmbedCallUsage[] = [];

    const vector = await quiet(() =>
      embedQuery(env, "allergic to peanuts?", {
        userId: "user-42",
        purpose: "recall",
        onUsage: (u) => usages.push(u),
      }),
    );

    expect(vector).toHaveLength(GEMINI_EMBEDDING_DIMENSIONS);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe(
      `https://workers-binding.ai/ai-gateway/gateways/gw-test/google-ai-studio/v1beta/models/${GEMINI_EMBEDDING_MODEL}:embedContent`,
    );
    expect(req.headers["cf-aig-byok-alias"]).toBe("default");
    expect(req.headers["cf-aig-no-wholesale"]).toBe("true");
    expect(JSON.parse(req.headers["cf-aig-metadata"]!)).toEqual({ purpose: "recall", userId: "user-42" });
    expect(req.headers["x-goog-api-key"]).toBeUndefined();
    expect(req.headers.authorization).toBeUndefined();
    expect(req.body).toEqual({
      model: `models/${GEMINI_EMBEDDING_MODEL}`,
      content: { parts: [{ text: "task: search result | query: allergic to peanuts?" }] },
      outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS,
    });
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      model: GEMINI_EMBEDDING_MODEL,
      kind: "query",
      count: 1,
      tokens: 14,
      logId: "log-q1",
    });
  });

  test("embedDocuments sends document prefixes via batchEmbedContents without taskType", async () => {
    const { env, requests } = mockGatewayEnv({ promptTokens: 32, logId: "log-d1" });
    const usages: EmbedCallUsage[] = [];

    const vectors = await quiet(() =>
      embedDocuments(env, ["Lives in Seattle.", { title: "Dec 21", text: "Started marathon training." }], {
        userId: "user-7",
        purpose: "memory",
        onUsage: (u) => usages.push(u),
      }),
    );

    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(GEMINI_EMBEDDING_DIMENSIONS);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe(
      `https://workers-binding.ai/ai-gateway/gateways/gw-test/google-ai-studio/v1beta/models/${GEMINI_EMBEDDING_MODEL}:batchEmbedContents`,
    );
    expect(req.headers["cf-aig-byok-alias"]).toBe("default");
    expect(req.headers["cf-aig-no-wholesale"]).toBe("true");
    expect(JSON.parse(req.headers["cf-aig-metadata"]!)).toEqual({ purpose: "memory", userId: "user-7" });
    const body = req.body as {
      requests: Array<{
        model: string;
        content: { parts: Array<{ text: string }> };
        outputDimensionality: number;
        taskType?: unknown;
      }>;
    };
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0]!.content.parts).toEqual([{ text: "title: none | text: Lives in Seattle." }]);
    expect(body.requests[1]!.content.parts).toEqual([{ text: "title: Dec 21 | text: Started marathon training." }]);
    expect(body.requests[0]!.outputDimensionality).toBe(GEMINI_EMBEDDING_DIMENSIONS);
    expect(body.requests[0]!.taskType).toBeUndefined();
    expect(usages[0]).toMatchObject({ kind: "documents", count: 2, tokens: 32, logId: "log-d1" });
  });
});

describe("batching", () => {
  test("returns empty array with zero requests for empty input", async () => {
    const { env, requests } = mockGatewayEnv();
    const vectors = await quiet(() => embedDocuments(env, []));
    expect(vectors).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  test("splits inputs larger than 100 into batches of at most 100", async () => {
    const { env, requests } = mockGatewayEnv({ promptTokens: 500 });
    const inputs = Array.from({ length: 205 }, (_, i) => `Memory #${i}`);

    const vectors = await quiet(() => embedDocuments(env, inputs));

    expect(vectors).toHaveLength(205);
    expect(requests).toHaveLength(3);
    const sizes = requests.map((req) => (req.body as { requests: unknown[] }).requests.length);
    expect(sizes).toEqual([GEMINI_EMBEDDING_BATCH_SIZE, GEMINI_EMBEDDING_BATCH_SIZE, 5]);
  });

  test("handles a trailing batch of 1 via single embedContent", async () => {
    const { env, requests } = mockGatewayEnv();
    const inputs = Array.from({ length: 101 }, (_, i) => `Item ${i}`);

    const vectors = await quiet(() => embedDocuments(env, inputs));

    expect(vectors).toHaveLength(101);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toEndWith(":batchEmbedContents");
    expect(requests[1]!.url).toEndWith(":embedContent");
  });
});

describe("dimension validation", () => {
  test("rejects vectors whose length is not 768", async () => {
    const { env: env1024 } = mockGatewayEnv({ dims: 1024 });
    await expect(quiet(() => embedQuery(env1024, "hello"))).rejects.toThrow(/length 1024, expected 768/);

    const { env: env512 } = mockGatewayEnv({ dims: 512 });
    await expect(quiet(() => embedDocuments(env512, ["a", "b"]))).rejects.toThrow(/length 512, expected 768/);
  });

  test("rejects responses with mismatched vector count", async () => {
    const { env } = mockGatewayEnv({ overrideCount: 1 });
    await expect(quiet(() => embedDocuments(env, ["a", "b"]))).rejects.toThrow(
      /Expected 2 embeddings|returned 1 vectors/,
    );
  });
});
