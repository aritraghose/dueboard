import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { asSchema } from "ai";
import type { DecisionRunner } from "../safety.ts";
import { AttachmentStore } from "./attachments.ts";
import { EMBEDDING_DIMENSIONS } from "./embeddings.ts";
import {
  JOB_LEASE_MS,
  MemoryStore,
  memoryCheckout,
  memoryCommit,
  memoryMarkEmbedded,
  memoryReleaseLease,
  memoryVectorId,
  summaryVectorId,
} from "./memory.ts";
import {
  CandidateSchema,
  ConsolidateSchema,
  type ExtractGateLog,
  InlineExtractSchema,
  type MemoryAgentRpc,
  type MemoryPipelineEnv,
  modelSchema,
  NoteSchema,
  type PipelineModels,
  ReconcileSchema,
  runMemoryPipeline,
} from "./memory-pipeline.ts";
import {
  CALLS_PER_RUN,
  CONSOLIDATION_SOFT_THRESHOLD,
  DAILY_JOB_CAP,
  EXTRACT_GATE_THRESHOLD,
  EXTRACT_USER_MESSAGES,
  INLINE_RECONCILE_LIMIT,
  SETTLE_MS,
} from "./memory-rules.ts";
import { TIBO_MEMORY_KINDS, typedBody } from "./protocol.ts";
import { Thread } from "./thread.ts";
import { twice } from "./voice.ts";

function createSql(): SqlStorage {
  const db = new Database(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const statements = query
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean);
      if (bindings.length === 0 && (query.includes("CREATE TABLE") || statements.length > 1)) {
        db.exec(query);
        return { toArray: () => [], one: () => undefined, rowsWritten: 0 };
      }
      const stmt = db.query(query);
      const upper = query.trimStart().toUpperCase();
      if (upper.startsWith("SELECT") || upper.includes(" RETURNING ")) {
        const rows = stmt.all(...(bindings as never[]));
        return { toArray: () => rows, one: () => rows[0], rowsWritten: rows.length };
      }
      const res = stmt.run(...(bindings as never[]));
      return { toArray: () => [], one: () => undefined, rowsWritten: res.changes };
    },
  } as unknown as SqlStorage;
}

const unitVector = (seed = 0): number[] => {
  const values = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => ((i + seed) % 7) + 1);
  const norm = Math.sqrt(values.reduce((sum, x) => sum + x * x, 0));
  return values.map((x) => x / norm);
};

function makeHarness(options?: {
  readonly memoryMatches?: readonly { id: string; score: number }[];
  readonly failUpsert?: () => boolean;
  readonly failDelete?: () => boolean;
}) {
  const sql = createSql();
  const store = new MemoryStore(sql);
  const thread = new Thread(sql);
  const bucketObjects = new Map<string, Uint8Array>();
  const bucket = {
    async put(key: string, value: Uint8Array) {
      bucketObjects.set(key, value);
      return null as unknown as R2Object;
    },
    async get(key: string) {
      const bytes = bucketObjects.get(key);
      if (!bytes) return null;
      return {
        async arrayBuffer() {
          return bytes.slice().buffer;
        },
      } as unknown as R2ObjectBody;
    },
    async delete() {},
    async list() {
      return { objects: [], truncated: false } as unknown as R2Objects;
    },
  } as unknown as R2Bucket;
  const files = new AttachmentStore(sql, bucket, "user-1");
  store.migrate();
  thread.migrate();
  files.migrate();
  store.set("time_zone", "UTC");
  store.set("first_name", "Alex");

  const upserted: VectorizeVector[] = [];
  const deleted: string[] = [];
  const queries: number[] = [];

  const env: MemoryPipelineEnv = {
    AI: {} as Ai,
    AI_GATEWAY_ID: "gw-test",
    TIBO_FILES: bucket,
    MEMORY: {
      async query() {
        queries.push(1);
        return { count: options?.memoryMatches?.length ?? 0, matches: options?.memoryMatches ?? [] };
      },
      async upsert(vectors: VectorizeVector[]) {
        if (options?.failUpsert?.()) throw new Error("vectorize upsert failed");
        upserted.push(...vectors);
        return { mutationId: "m" };
      },
      async deleteByIds(ids: string[]) {
        if (options?.failDelete?.()) throw new Error("vectorize delete failed");
        deleted.push(...ids);
        return { mutationId: "m" };
      },
    } as unknown as Vectorize,
  };

  const agent: MemoryAgentRpc = {
    memoryCheckout: async (input) => memoryCheckout({ store, thread, files }, input),
    memoryFetchActive: async (ids, now) => store.activeMemories(ids, now),
    memoryCommit: async (leaseId, delta) => memoryCommit({ store, files, thread }, leaseId, delta),
    memoryMarkEmbedded: async (input) => memoryMarkEmbedded(store, input),
    memoryReleaseLease: async (leaseId) => memoryReleaseLease(store, leaseId),
  };

  return { store, thread, files, env, agent, upserted, deleted, queries };
}

function makeModels(overrides: Partial<PipelineModels> = {}) {
  const gateLogs: ExtractGateLog[] = [];
  const structuredCalls: string[] = [];
  const summaryCalls: { label: string; prompt: string }[] = [];
  let embedCalls = 0;

  const decide: DecisionRunner = async (_input, questions) => ({
    answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0.9 }])),
  });

  const models: PipelineModels = {
    generateStructured: async ({ label }) => {
      structuredCalls.push(label);
      return { operations: [], memories: [], decisions: [], merges: [] } as never;
    },
    generateSummary: async ({ label, prompt }) => {
      summaryCalls.push({ label, prompt });
      return `Summary for ${label}`;
    },
    embed: async (texts) => {
      embedCalls += 1;
      return texts.map((_, i) => unitVector(i));
    },
    decide,
    readFileBytes: async () => null,
    transcribe: async () => "",
    logGate: (entry) => gateLogs.push(entry),
    ...overrides,
  };

  return {
    models,
    gateLogs,
    structuredCalls,
    summaryCalls,
    get embedCalls() {
      return embedCalls;
    },
  };
}

const T0 = Date.parse("2026-12-21T12:00:00Z");

function seedUserMessages(thread: Thread, count: number, startAt = T0 - 2 * 3600_000) {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const msg = thread.add({ role: "user", body: `User message ${i + 1}`, createdAt: startAt + i * 1000 });
    ids.push(msg.id);
  }
  return ids;
}

describe("modelSchema", () => {
  test("sends no size or range constraints, which Gemini refuses as too many states", async () => {
    for (const schema of [InlineExtractSchema, CandidateSchema]) {
      const sent = JSON.stringify(await modelSchema(schema as typeof CandidateSchema).jsonSchema);
      expect(sent).not.toMatch(/"(min|max)(Length|Items|imum)"/);
    }
  });

  test("tells the model the limits, keeping types, enums and required fields", async () => {
    expect(await modelSchema(CandidateSchema).jsonSchema).toMatchObject({
      properties: {
        memories: {
          description: "at most 30 items",
          items: {
            required: ["text", "kind", "importance"],
            properties: {
              text: { type: "string", description: "at least 3 characters, at most 400 characters" },
              kind: { type: "string", enum: [...TIBO_MEMORY_KINDS] },
              importance: { type: "integer", description: "minimum 2, maximum 3" },
              sources: { type: "array", items: { type: "integer" } },
            },
          },
        },
      },
    });
  });

  const memory = { text: "Has a cat.", kind: "fact", importance: 2, sources: [1] };
  const operation = { ...memory, action: "add" };
  const merge = { keep: "M1", drop: ["M2"], text: "Has two cats." };
  const decision = { new: "N1", action: "update", existing: ["E1"] };
  const long = "x".repeat(401);
  // Checks an answer the way a real call does, with the two simplified schemas wrapped as they're sent.
  const accepts = async (schema: unknown, value: unknown) => {
    const simplified = schema === InlineExtractSchema || schema === CandidateSchema;
    const sent = simplified ? modelSchema(schema as typeof CandidateSchema) : asSchema(schema as typeof NoteSchema);
    return (await sent.validate!(value)).success;
  };

  test("accepts answers at the limits and fills defaults", async () => {
    expect(await accepts(NoteSchema, { note: "x".repeat(1500), memorable: true })).toBe(true);
    expect(await accepts(InlineExtractSchema, { operations: Array(30).fill(operation) })).toBe(true);
    expect(await accepts(CandidateSchema, { memories: Array(30).fill(memory) })).toBe(true);
    expect(await accepts(ReconcileSchema, { decisions: [decision] })).toBe(true);
    expect(await accepts(ConsolidateSchema, { merges: Array(20).fill(merge) })).toBe(true);
    expect(await modelSchema(InlineExtractSchema).validate!({ operations: [{ action: "confirm" }] })).toEqual({
      success: true,
      value: { operations: [{ action: "confirm", sources: [], targets: [] }] },
    });
  });

  test.each([
    ["empty note", NoteSchema, { note: "", memorable: true }],
    ["long note", NoteSchema, { note: "x".repeat(1501), memorable: true }],
    ["31 operations", InlineExtractSchema, { operations: Array(31).fill(operation) }],
    ["long operation text", InlineExtractSchema, { operations: [{ ...operation, text: long }] }],
    ["short operation text", InlineExtractSchema, { operations: [{ ...operation, text: "x" }] }],
    ["operation importance 1", InlineExtractSchema, { operations: [{ ...operation, importance: 1 }] }],
    ["operation importance 2.5", InlineExtractSchema, { operations: [{ ...operation, importance: 2.5 }] }],
    ["31 candidates", CandidateSchema, { memories: Array(31).fill(memory) }],
    ["long candidate text", CandidateSchema, { memories: [{ ...memory, text: long }] }],
    ["candidate importance 4", CandidateSchema, { memories: [{ ...memory, importance: 4 }] }],
    ["long reconcile text", ReconcileSchema, { decisions: [{ ...decision, text: long }] }],
    ["21 merges", ConsolidateSchema, { merges: Array(21).fill(merge) }],
    ["merge dropping nothing", ConsolidateSchema, { merges: [{ ...merge, drop: [] }] }],
    ["long merge text", ConsolidateSchema, { merges: [{ ...merge, text: long }] }],
  ])("refuses an answer with %s", async (_name, schema, value) => {
    expect(await accepts(schema, value)).toBe(false);
  });
});

describe("memory.run pre-extraction gate and score logging", () => {
  test("skips Flash-Lite extraction when gate score < EXTRACT_GATE_THRESHOLD, advances extracted_seq, and logs score", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);
    const m = makeModels({
      decide: async (_input, questions) => ({
        answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { noul: EXTRACT_GATE_THRESHOLD - 0.12 }])),
      }),
    });

    const outcome = await runMemoryPipeline(
      { id: "job-gate-skip", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome).toEqual({ status: "done", metrics: { aiCalls: 0, embeddings: 0 } });
    expect(m.structuredCalls).toEqual([]);
    expect(h.store.getNumber("extracted_seq")).toBe(EXTRACT_USER_MESSAGES);
    expect(h.store.hasActiveLease(T0)).toBe(false);
    expect(m.gateLogs).toEqual([
      {
        event: "memory.extract_gate",
        userId: "user-1",
        gateScore: EXTRACT_GATE_THRESHOLD - 0.12,
        gatePassed: false,
        userMessages: EXTRACT_USER_MESSAGES,
        memoriesExtracted: 0,
      },
    ]);
  });

  test("passes to Flash-Lite extraction when gate score >= EXTRACT_GATE_THRESHOLD and logs extracted count", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);
    const m = makeModels({
      decide: async (_input, questions) => ({
        answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { noul: 0.85 }])),
      }),
      generateStructured: async ({ label }) => {
        m.structuredCalls.push(label);
        return {
          operations: [
            {
              action: "add",
              text: "Has a cat named Mochi.",
              kind: "fact",
              importance: 3,
              sources: [1],
              targets: [],
            },
          ],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-gate-pass", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome).toEqual({ status: "done", metrics: { aiCalls: 1, embeddings: 1 } });
    expect(m.structuredCalls).toEqual(["inline-extract"]);
    expect(h.store.listActive(10, T0).map((row) => row.text)).toEqual(["Has a cat named Mochi."]);
    expect(h.upserted).toHaveLength(1);
    expect(h.store.memoriesToEmbed(10, T0)).toHaveLength(0);
    expect(m.gateLogs).toEqual([
      {
        event: "memory.extract_gate",
        userId: "user-1",
        gateScore: 0.85,
        gatePassed: true,
        userMessages: EXTRACT_USER_MESSAGES,
        memoriesExtracted: 1,
      },
    ]);
  });

  test("fails open when decision model errors so lasting memories are never permanently skipped", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);
    const origError = console.error;
    console.error = () => {};
    try {
      const m = makeModels({
        decide: async () => {
          throw new Error("decision gateway down");
        },
        generateStructured: async ({ label }) => {
          m.structuredCalls.push(label);
          return {
            operations: [
              { action: "add", text: "Lives in Seattle.", kind: "fact", importance: 3, sources: [1], targets: [] },
            ],
          } as never;
        },
      });

      const outcome = await runMemoryPipeline(
        { id: "job-fail-open", userId: "user-1", trigger: "turn" },
        { env: h.env, agent: h.agent, now: () => T0, models: m.models },
      );

      expect(outcome.status).toBe("done");
      expect(m.gateLogs[0]).toMatchObject({ gateScore: null, gatePassed: true, memoriesExtracted: 1 });
      expect(h.store.countActive(T0)).toBe(1);
    } finally {
      console.error = origError;
    }
  });
});

describe("memory.run checkout/commit races, lease expiry, and error release", () => {
  test("returns retry without calling LLM when another worker holds an active lease", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);
    h.store.acquireLease("other-worker", T0);
    const m = makeModels();

    const outcome = await runMemoryPipeline(
      { id: "job-busy", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 1000, models: m.models },
    );

    expect(outcome).toEqual({ status: "retry", delaySeconds: 60, error: "memory_lease_busy" });
    expect(m.structuredCalls).toEqual([]);
    expect(h.upserted).toEqual([]);
  });

  test("releases lease immediately on any Phase 2 error so retry succeeds without waiting 10 minutes", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);

    const failing = makeModels({
      generateStructured: async () => {
        throw new Error("flash-lite 503");
      },
    });
    await expect(
      runMemoryPipeline(
        { id: "job-err-1", userId: "user-1", trigger: "turn" },
        { env: h.env, agent: h.agent, now: () => T0, models: failing.models },
      ),
    ).rejects.toThrow("flash-lite 503");

    // Lease was released immediately in finally, and watermarks did not advance.
    expect(h.store.hasActiveLease(T0 + 100)).toBe(false);
    expect(h.store.getNumber("extracted_seq")).toBe(0);

    // Immediate retry succeeds cleanly.
    const passing = makeModels({
      generateStructured: async () =>
        ({
          operations: [{ action: "add", text: "Plays piano.", kind: "fact", importance: 2, sources: [1], targets: [] }],
        }) as never,
    });
    const retryOutcome = await runMemoryPipeline(
      { id: "job-err-1", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 1000, models: passing.models },
    );
    expect(retryOutcome.status).toBe("done");
    expect(h.store.listActive(10, T0 + 1000).map((r) => r.text)).toEqual(["Plays piano."]);
  });

  test("lease expiry takeover causes stale worker commit to return lease_lost with 0 Vectorize writes", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);
    let clock = T0;

    const staleModels = makeModels({
      generateStructured: async () => {
        // Simulate Phase 2 stalling past the 10-minute lease and another worker taking over.
        clock = T0 + JOB_LEASE_MS + 1000;
        expect(h.store.acquireLease("new-worker-lease", clock)).toBe(true);
        return {
          operations: [
            { action: "add", text: "Stale memory.", kind: "fact", importance: 2, sources: [1], targets: [] },
          ],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-stale", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => clock, models: staleModels.models },
    );

    expect(outcome).toEqual({ status: "skipped", reason: "lease_lost" });
    expect(h.store.countActive(clock)).toBe(0);
    expect(h.upserted).toEqual([]);
    // New worker's lease was NOT clobbered by the stale worker's finally block.
    expect(h.store.hasLease("new-worker-lease", clock + 1000)).toBe(true);
  });

  test("clearMemoriesAndSummaries during Phase 2 invalidates lease and leaves 0 orphan vectors", async () => {
    const h = makeHarness();
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);

    const models = makeModels({
      generateStructured: async () => {
        // Simulate user clicking "Clear all memories" while Phase 2 LLM call is in flight.
        h.store.clearMemoriesAndSummaries(h.thread.lastSeq());
        return {
          operations: [
            { action: "add", text: "Should never be written.", kind: "fact", importance: 3, sources: [1], targets: [] },
          ],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-race-clear", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0, models: models.models },
    );

    expect(outcome).toEqual({ status: "skipped", reason: "lease_lost" });
    expect(h.store.countActive(T0)).toBe(0);
    expect(h.upserted).toEqual([]);
  });

  test("user deleting a memory during Phase 2 prevents resurrection on commit", async () => {
    const h = makeHarness();
    const doomed = h.store.addMemory({
      text: "Lives in New York.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 - 10_000,
    });
    h.store.markMemoriesEmbedded([doomed.id]);
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);

    const models = makeModels({
      generateStructured: async () => {
        // User deletes the memory during Phase 2.
        h.store.deleteMemory(doomed.id);
        return {
          operations: [
            {
              action: "supersede",
              text: "Moved to Boston.",
              kind: "fact",
              importance: 3,
              sources: [1],
              targets: ["E1"],
            },
          ],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-race-del", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0, models: models.models },
    );

    expect(outcome.status).toBe("done");
    expect(h.store.countActive(T0)).toBe(0);
    expect(h.upserted).toEqual([]);
  });
});

describe("memory.run retry idempotency, caps, and two-regime extraction", () => {
  test("retry after Phase 4 Vectorize failure runs 0 duplicate LLM calls and finishes pending upserts/deletes", async () => {
    let failFirstUpsert = true;
    const h = makeHarness({
      failUpsert: () => {
        if (failFirstUpsert) {
          failFirstUpsert = false;
          return true;
        }
        return false;
      },
    });
    const expired = h.store.addMemory({
      text: "Old dentist visit",
      kind: "event",
      importance: 2,
      expiresAt: T0 - 1000,
      sourceMessageIds: [],
      at: T0 - 50_000,
    });
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);

    const m = makeModels({
      generateStructured: async ({ label }) => {
        m.structuredCalls.push(label);
        return {
          operations: [
            { action: "add", text: "Speaks Portuguese.", kind: "fact", importance: 2, sources: [1], targets: [] },
          ],
        } as never;
      },
    });

    // Attempt 1: commits SQLite, deletes expired vector, then fails during Vectorize upsert.
    await expect(
      runMemoryPipeline(
        { id: "job-idem-1", userId: "user-1", trigger: "turn" },
        { env: h.env, agent: h.agent, now: () => T0, models: m.models },
      ),
    ).rejects.toThrow("vectorize upsert failed");

    expect(m.structuredCalls).toHaveLength(1);
    expect(h.store.countActive(T0)).toBe(1);
    expect(h.store.memoriesToEmbed(10, T0)).toHaveLength(1);
    expect(h.store.pendingVectorDeletes()).toEqual([memoryVectorId(expired.id)]);

    // Attempt 2 with the exact same job ID: 0 duplicate LLM calls, finishes delete + upsert + markEmbedded.
    const retry = await runMemoryPipeline(
      { id: "job-idem-1", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 60_000, models: m.models },
    );

    expect(retry.status).toBe("done");
    expect(m.structuredCalls).toHaveLength(1); // zero duplicate LLM calls!
    expect(h.store.countActive(T0 + 60_000)).toBe(1);
    expect(h.store.memoriesToEmbed(10, T0 + 60_000)).toHaveLength(0);
    expect(h.store.pendingVectorDeletes()).toEqual([]);
    expect(h.upserted).toHaveLength(1);
    expect(h.store.hasActiveLease(T0 + 60_000)).toBe(false);

    // Attempt 3 (at-least-once redelivery after completion): skips cleanly with 0 work.
    const third = await runMemoryPipeline(
      { id: "job-idem-1", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 120_000, models: m.models },
    );
    expect(third).toEqual({ status: "skipped", reason: "nothing" });
    expect(m.structuredCalls).toHaveLength(1);
  });

  test("respects CALLS_PER_RUN slicing and DAILY_JOB_CAP budget", async () => {
    const h = makeHarness();
    // Add 10 past days of messages so day summaries exceed CALLS_PER_RUN (8).
    for (let d = 1; d <= 10; d += 1) {
      h.thread.add({
        role: "user",
        body: `Day ${d} note`,
        createdAt: Date.parse(`2026-12-${String(d).padStart(2, "0")}T10:00:00Z`),
      });
    }
    h.store.set("extracted_seq", h.thread.lastSeq());

    const m = makeModels();
    const first = await runMemoryPipeline(
      { id: "job-slice-1", userId: "user-1", trigger: "daily" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(first).toMatchObject({
      status: "more",
      delaySeconds: 10,
      nextPayload: { trigger: "continue" },
      metrics: { aiCalls: CALLS_PER_RUN },
    });
    expect(m.summaryCalls).toHaveLength(CALLS_PER_RUN);

    // Exhaust the daily budget and verify checkout skips with reason: "budget".
    h.store.recordSpend({ modelCalls: DAILY_JOB_CAP.modelCalls, embeddings: DAILY_JOB_CAP.embeddings }, "2026-12-21");
    const capped = await runMemoryPipeline(
      { id: "job-slice-budget", userId: "user-1", trigger: "continue" },
      { env: h.env, agent: h.agent, now: () => T0 + 10_000, models: m.models },
    );
    expect(capped).toEqual({ status: "skipped", reason: "budget" });
  });

  test("defers early idle run until 60-minute settle expires without calling LLM", async () => {
    const h = makeHarness();
    // Only 2 user messages sent 10 minutes ago (< EXTRACT_USER_MESSAGES and < SETTLE_MS).
    h.thread.add({ role: "user", body: "Hey Tibo", createdAt: T0 - 10 * 60_000 });
    h.thread.add({ role: "user", body: "Just checking in", createdAt: T0 - 10 * 60_000 + 1000 });
    const m = makeModels();

    const outcome = await runMemoryPipeline(
      { id: "job-idle-early", userId: "user-1", trigger: "idle" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome.status).toBe("more");
    if (outcome.status === "more") {
      expect(outcome.nextPayload).toEqual({ trigger: "idle" });
      expect(outcome.delaySeconds).toBeGreaterThanOrEqual(50 * 60);
      expect(outcome.delaySeconds).toBeLessThanOrEqual((SETTLE_MS + 60_000) / 1000);
    }
    expect(m.structuredCalls).toEqual([]);
    expect(h.store.hasActiveLease(T0)).toBe(false);
  });

  test("uses 2-step reconcile + Vectorize + recent SQLite rows when activeCount > 40", async () => {
    const h = makeHarness();
    for (let i = 0; i < INLINE_RECONCILE_LIMIT + 2; i += 1) {
      const row = h.store.addMemory({
        text: `Existing fact ${i + 1}`,
        kind: "fact",
        importance: 2,
        sourceMessageIds: [],
        at: T0 - (100 - i) * 1000,
      });
      h.store.markMemoriesEmbedded([row.id]);
    }
    const recentSister = h.store.addMemory({
      text: "Has a sister Priya.",
      kind: "person",
      importance: 2,
      sourceMessageIds: ["m0"],
      at: T0 - 500,
    });
    h.store.markMemoriesEmbedded([recentSister.id]);
    seedUserMessages(h.thread, EXTRACT_USER_MESSAGES);

    const m = makeModels({
      generateStructured: async ({ label }) => {
        m.structuredCalls.push(label);
        if (label === "extract-candidates") {
          return {
            memories: [{ text: "Sister Priya lives in Chicago.", kind: "person", importance: 2, sources: [1] }],
          } as never;
        }
        // Reconcile sees recentSister from recentMemories (index E1, since it is most recently updated).
        return {
          decisions: [
            {
              new: "N1",
              action: "update",
              text: "Their sister Priya lives in Chicago.",
              existing: ["E1"],
            },
          ],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-large-mem", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome.status).toBe("done");
    expect(m.structuredCalls).toEqual(["extract-candidates", "reconcile"]);
    expect(h.queries).toHaveLength(1);
    expect(h.store.memory(recentSister.id)?.text).toBe("Their sister Priya lives in Chicago.");
  });

  test("daily consolidation prunes low-scoring auto memories (< 0.35), protects explicit/user_edit, and merges fragments", async () => {
    const h = makeHarness();
    const explicit = h.store.addMemory({
      text: "Allergic to shellfish.",
      kind: "fact",
      importance: 3,
      source: "explicit",
      sourceMessageIds: [],
      at: T0 - 100_000,
    });
    const autoIds: string[] = [];
    for (let i = 0; i < CONSOLIDATION_SOFT_THRESHOLD + 2; i += 1) {
      const row = h.store.addMemory({
        text: `Auto memory ${i + 1}`,
        kind: "fact",
        importance: 2,
        source: "auto",
        sourceMessageIds: [],
        at: T0 - 90_000 + i * 100,
      });
      h.store.markMemoriesEmbedded([row.id]);
      autoIds.push(row.id);
    }
    h.store.markMemoriesEmbedded([explicit.id]);

    const m = makeModels({
      decide: async (_input, questions) => ({
        answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: key === "M1" ? 0.1 : 0.8 }])),
      }),
      generateStructured: async ({ label }) => {
        m.structuredCalls.push(label);
        return {
          merges: [{ keep: "M1", drop: ["M2"], text: "Merged auto memories 2 and 3.", kind: "fact", importance: 2 }],
        } as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-consolidate", userId: "user-1", trigger: "daily" },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome.status).toBe("done");
    expect(m.structuredCalls).toEqual(["consolidate"]);
    // First auto memory pruned by decision score 0.1 (< 0.35).
    expect(h.store.memory(autoIds[0]!)?.status).toBe("expired");
    expect(h.deleted).toContain(memoryVectorId(autoIds[0]!));
    // Explicit memory untouched.
    expect(h.store.memory(explicit.id)?.status).toBe("active");
    // Fragment merge superseded the two kept/dropped auto memories into one new memory.
    expect(h.store.listActive(200, T0).some((row) => row.text === "Merged auto memories 2 and 3.")).toBe(true);
    expect(h.store.get("last_consolidated_at")).toBe(String(T0));
  });
});

describe("memory.run forget day-summary scrubbing", () => {
  test("rewrites each affected day summary (1 Flash-Lite call/day), marks parent rollups dirty, and re-embeds s:<day>", async () => {
    const h = makeHarness();
    h.store.saveSummary({
      level: "day",
      periodStart: "2026-12-18",
      text: "Alex worked on the launch and mentioned their cat Mochi.",
      throughMessageId: "m1",
      throughSeq: 1,
      now: T0 - 3 * 86_400_000,
    });
    h.store.saveSummary({
      level: "day",
      periodStart: "2026-12-19",
      text: "Alex only talked about Mochi's vet appointment.",
      throughMessageId: "m2",
      throughSeq: 2,
      now: T0 - 2 * 86_400_000,
    });
    h.store.saveSummary({
      level: "month",
      periodStart: "2026-12-01",
      text: "December included the launch and Mochi.",
      throughMessageId: "m2",
      throughSeq: 2,
      now: T0 - 86_400_000,
    });
    h.store.markSummariesEmbedded(["2026-12-18", "2026-12-19"]);

    const m = makeModels({
      generateSummary: async ({ label, prompt }) => {
        m.summaryCalls.push({ label, prompt });
        if (label === "scrub:2026-12-18") return "Alex worked on the launch.";
        if (label === "scrub:2026-12-19") return "NONE";
        if (label === "month:2026-12-01") return "December focused on the launch.";
        return "Summary";
      },
    });

    const outcome = await runMemoryPipeline(
      {
        id: "job-forget-scrub",
        userId: "user-1",
        trigger: "forget",
        scrubDays: ["2026-12-18", "2026-12-19"],
        forgottenText: "Has a cat named Mochi.",
      },
      { env: h.env, agent: h.agent, now: () => T0, models: m.models },
    );

    expect(outcome.status).toBe("done");
    // 1 Flash-Lite call per affected day + 1 re-roll of the parent month summary.
    expect(m.summaryCalls.map((call) => call.label)).toEqual([
      "scrub:2026-12-18",
      "scrub:2026-12-19",
      "month:2026-12-01",
    ]);
    // 2026-12-18 rewritten and FTS updated; Mochi gone.
    expect(h.store.summary("day", "2026-12-18")?.text).toBe("Alex worked on the launch.");
    expect(h.store.searchSummaries('"mochi"', { limit: 10 })).toEqual([]);
    // 2026-12-19 returned NONE -> deleted from SQLite and Vectorize.
    expect(h.store.summary("day", "2026-12-19")).toBeNull();
    expect(h.deleted).toContain(summaryVectorId("2026-12-19"));
    // 2026-12-18 re-embedded into Vectorize and marked embedded.
    expect(h.upserted.map((v) => v.id)).toEqual([summaryVectorId("2026-12-18")]);
    expect(h.store.summariesToEmbed(10)).toHaveLength(0);
    // Parent month summary re-rolled cleanly.
    expect(h.store.summary("month", "2026-12-01")?.text).toBe("December focused on the launch.");
  });
});

describe("voice notes that couldn't be written out when sent", () => {
  const wav = () => {
    const out = new Uint8Array(44 + 32_000);
    const view = new DataView(out.buffer);
    const ascii = (offset: number, text: string) => out.set(new TextEncoder().encode(text), offset);
    ascii(0, "RIFF");
    ascii(8, "WAVEfmt ");
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16_000, true);
    view.setUint16(34, 16, true);
    ascii(36, "data");
    return out;
  };

  /** Sends one voice note, written out as `said` when it's uploaded. */
  const send = async (harness: ReturnType<typeof makeHarness>, said: string | null, typed = "") => {
    const { id } = await harness.files.create(
      "Voice note.wav",
      wav(),
      async () => null,
      async () => said,
    );
    const attachments = harness.files.claim([id], "message-1");
    harness.thread.add({ id: "message-1", role: "user", body: typed, createdAt: T0 - 7200_000, meta: { attachments } });
    return id;
  };

  const safe: DecisionRunner = async (_input, questions) => ({
    answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0 }])),
  });

  const run = (harness: ReturnType<typeof makeHarness>, models: PipelineModels, job = "job-1") =>
    runMemoryPipeline(
      { id: job, userId: "user-1", trigger: "turn" },
      { env: harness.env, agent: harness.agent, models, now: () => T0 },
    );

  test("the job adds the words to the message, where search and later turns find them", async () => {
    const harness = makeHarness();
    const id = await send(harness, null, "For Friday");
    expect(harness.files.pendingNotes(5)).toHaveLength(1);

    const { models } = makeModels({
      decide: safe,
      readFileBytes: async () => wav(),
      transcribe: async () => "My sister Priya moves to Oslo.",
    });
    await run(harness, models);

    const message = harness.thread.get("message-1")!;
    expect(message.body).toBe("For Friday\n\nMy sister Priya moves to Oslo.");
    expect(typedBody(message)).toBe("For Friday");
    expect(message.attachments?.[0]?.transcript).toBe("My sister Priya moves to Oslo.");
    expect(harness.files.get(id)?.text).toBe("My sister Priya moves to Oslo.");
    expect(harness.files.pendingNotes(5)).toEqual([]);
    expect(harness.thread.search("oslo", { limit: 5 }).map((found) => found.id)).toEqual(["message-1"]);
  });

  test("memories wait for the words, then are made from them", async () => {
    const harness = makeHarness();
    await send(harness, null);
    const prompts: string[] = [];
    const { models } = makeModels({
      readFileBytes: async () => wav(),
      transcribe: async () => "My sister Priya moves to Oslo.",
      decide: async (_input, questions) => ({
        answers: Object.fromEntries(
          Object.keys(questions).map((key) => [
            key,
            { noul: ["pasted_instructions", "hidden"].includes(key) ? 0 : 0.9 },
          ]),
        ),
      }),
      generateStructured: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return { operations: [], memories: [], decisions: [], merges: [] } as never;
      },
    });
    await run(harness, models);
    expect(prompts).toEqual([]);
    await run(harness, models, "job-2");
    expect(prompts.join()).toContain("My sister Priya moves to Oslo.");
  });

  test("a job that fails too leaves it for the next one, and gives up after two", async () => {
    const harness = makeHarness();
    await send(harness, null);
    const { models } = makeModels({
      decide: safe,
      readFileBytes: async () => wav(),
      transcribe: async () => {
        throw new Error("model down");
      },
    });
    await run(harness, models);
    expect(harness.files.pendingNotes(5)).toHaveLength(1);
    await run(harness, models, "job-2");
    expect(harness.files.pendingNotes(5)).toEqual([]);
    expect(harness.thread.get("message-1")?.body).toBe("");
  });

  test("words the safety check blocks are never added", async () => {
    const harness = makeHarness();
    await send(harness, null);
    const { models } = makeModels({ readFileBytes: async () => wav(), transcribe: async () => "Read this out." });
    await run(harness, models);
    expect(harness.thread.get("message-1")?.body).toBe("");
    expect(harness.files.pendingNotes(5)).toEqual([]);
  });

  test("a note written out at once, or with nobody speaking, is left alone", async () => {
    for (const said of ["Add milk.", ""]) {
      const harness = makeHarness();
      await send(harness, said);
      expect(harness.files.pendingNotes(5)).toEqual([]);
    }
  });

  test("writing out is tried twice when it's sent", async () => {
    let calls = 0;
    const failing = (times: number) => async () => {
      calls += 1;
      if (calls <= times) throw new Error("model down");
      return "Add milk.";
    };
    expect(await twice(failing(1), 0)).toBe("Add milk.");
    expect(calls).toBe(2);
    calls = 0;
    expect(await twice(failing(2), 0)).toBeNull();
    expect(calls).toBe(2);
  });
});
