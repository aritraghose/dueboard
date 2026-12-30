import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { DecisionRunner } from "../safety.ts";
import { AttachmentStore } from "./attachments.ts";
import { EMBEDDING_DIMENSIONS } from "./embeddings.ts";
import {
  type MemoryJobTrigger,
  MemoryStore,
  memoryCheckout,
  memoryCommit,
  memoryMarkEmbedded,
  memoryReleaseLease,
  memoryVectorId,
  summaryVectorId,
} from "./memory.ts";
import {
  type MemoryAgentRpc,
  type MemoryPipelineEnv,
  type PipelineModels,
  runMemoryPipeline,
} from "./memory-pipeline.ts";
import { handleMemoriesRequest } from "./memory-routes.ts";
import {
  CONSOLIDATION_SOFT_THRESHOLD,
  computeExpiry,
  EXTRACT_USER_MESSAGES,
  INLINE_RECONCILE_LIMIT,
} from "./memory-rules.ts";
import { TIBO_MEMORIES_PATH, TIBO_MEMORY_MAX_LENGTH, type TiboMemory } from "./protocol.ts";
import { Thread } from "./thread.ts";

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

const T0 = Date.parse("2026-12-21T12:00:00Z");

function makeHarness(options?: {
  readonly failEmbed?: () => boolean;
  readonly failUpsert?: () => boolean;
  readonly memoryMatches?: readonly { id: string; score: number }[];
}) {
  const sql = createSql();
  const store = new MemoryStore(sql);
  const thread = new Thread(sql);
  const bucket = {
    async put() {
      return null as unknown as R2Object;
    },
    async get() {
      return null;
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
  const enqueued: {
    readonly delaySeconds: number;
    readonly trigger: MemoryJobTrigger;
    readonly extra?: { readonly scrubDays?: readonly string[]; readonly forgottenText?: string };
  }[] = [];
  let scheduleSyncs = 0;
  let unregistered = 0;
  let embedCalls = 0;

  const env: MemoryPipelineEnv = {
    AI: {} as Ai,
    AI_GATEWAY_ID: "gw-test",
    TIBO_FILES: bucket,
    MEMORY: {
      async query() {
        return { count: options?.memoryMatches?.length ?? 0, matches: options?.memoryMatches ?? [] };
      },
      async upsert(vectors: VectorizeVector[]) {
        if (options?.failUpsert?.()) throw new Error("vectorize upsert failed");
        upserted.push(...vectors);
        return { mutationId: "m" };
      },
      async deleteByIds(ids: string[]) {
        deleted.push(...ids);
        return { mutationId: "m" };
      },
    } as unknown as Vectorize,
  };

  const agent: MemoryAgentRpc = {
    memoryCheckout: async (input) => memoryCheckout({ store, thread, files }, input),
    memoryFetchActive: async (ids, now) => store.activeMemories(ids, now),
    memoryCommit: async (leaseId, delta) => memoryCommit({ store, files }, leaseId, delta),
    memoryMarkEmbedded: async (input) => memoryMarkEmbedded(store, input),
    memoryReleaseLease: async (leaseId) => memoryReleaseLease(store, leaseId),
  };

  let currentNow = T0;

  const call = async (method: string, path: string, body?: unknown, rawBody?: string) => {
    const route = path.split("/").filter(Boolean);
    const request = new Request(`https://example.test/agents/tibo-agent/user-1/${route.join("/")}`, {
      method,
      ...(rawBody !== undefined
        ? { headers: { "content-type": "application/json" }, body: rawBody }
        : body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
    });
    const response = await handleMemoriesRequest(route, request, {
      env,
      userId: "user-1",
      store,
      thread,
      enqueueMemoryRun: async (delaySeconds, trigger, extra) => {
        enqueued.push({ delaySeconds, trigger, extra });
      },
      syncMemorySchedule: async () => {
        scheduleSyncs += 1;
      },
      unregisterMemoryUser: async () => {
        unregistered += 1;
      },
      embed: async (texts) => {
        embedCalls += 1;
        if (options?.failEmbed?.()) throw new Error("embed failed");
        return texts.map((_, i) => unitVector(i));
      },
      now: () => currentNow,
    });
    expect(response).not.toBeNull();
    return response!;
  };

  return {
    store,
    thread,
    files,
    env,
    agent,
    upserted,
    deleted,
    enqueued,
    call,
    setNow: (value: number) => {
      currentNow = value;
    },
    get scheduleSyncs() {
      return scheduleSyncs;
    },
    get unregistered() {
      return unregistered;
    },
    get embedCalls() {
      return embedCalls;
    },
  };
}

function makePipelineModels(overrides: Partial<PipelineModels> = {}): PipelineModels {
  const decide: DecisionRunner = async (_input, questions) => ({
    answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0.9 }])),
  });
  return {
    generateStructured: async () => ({ operations: [], memories: [], decisions: [], merges: [] }) as never,
    generateSummary: async ({ label }) => `Summary for ${label}`,
    embed: async (texts) => texts.map((_, i) => unitVector(i)),
    decide,
    readFileBytes: async () => null,
    transcribe: async () => "",
    logGate: () => {},
    ...overrides,
  };
}

describe("HTTP /memories CRUD routes", () => {
  test("GET /memories returns active non-expired memories with v2 protocol fields only", async () => {
    const h = makeHarness();
    const active = h.store.addMemory({
      text: "Lives in Lisbon.",
      kind: "fact",
      importance: 3,
      source: "explicit",
      sourceMessageIds: ["m1"],
      at: T0 - 10_000,
    });
    const upcoming = h.store.addMemory({
      text: "Trip to Kyoto in January.",
      kind: "plan",
      importance: 2,
      source: "auto",
      eventDate: "2027-01-15",
      expiresAt: computeExpiry("plan", 2, "2027-01-15", null, "UTC", T0),
      sourceMessageIds: ["m2"],
      at: T0 - 5_000,
    });
    const readExpired = h.store.addMemory({
      text: "Dentist yesterday.",
      kind: "event",
      importance: 2,
      eventDate: "2026-12-10",
      expiresAt: T0 - 1,
      sourceMessageIds: ["m3"],
      at: T0 - 20_000,
    });
    const superseded = h.store.addMemory({
      text: "Lives in Madrid.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: ["m0"],
      at: T0 - 30_000,
    });
    h.store.supersede([superseded.id], active.id, T0 - 10_000);

    const response = await h.call("GET", TIBO_MEMORIES_PATH);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { memories: TiboMemory[] };
    expect(body.memories.map((m) => m.id)).toEqual([upcoming.id, active.id]);
    expect(body.memories.map((m) => m.id)).not.toContain(readExpired.id);
    expect(body.memories.map((m) => m.id)).not.toContain(superseded.id);

    const first = body.memories[0]!;
    expect(first).toEqual({
      id: upcoming.id,
      text: "Trip to Kyoto in January.",
      kind: "plan",
      source: "auto",
      eventDate: "2027-01-15",
      expiresAt: upcoming.expiresAt,
      createdAt: upcoming.createdAt,
      updatedAt: upcoming.updatedAt,
    });
    expect("importance" in first).toBe(false);
    expect("sourceMessageIds" in first).toBe(false);
  });

  test("PATCH /memories/:id updates in place, sets source=user_edit, recomputes expiry, and upserts vector inline", async () => {
    const h = makeHarness();
    const row = h.store.addMemory({
      text: "Trip to Kyoto in January.",
      kind: "plan",
      importance: 2,
      source: "auto",
      eventDate: "2027-01-10",
      expiresAt: computeExpiry("plan", 2, "2027-01-10", null, "UTC", T0 - 5_000),
      sourceMessageIds: ["m1"],
      at: T0 - 5_000,
    });
    h.store.markMemoriesEmbedded([row.id]);

    const response = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${row.id}`, {
      text: "  Trip to Kyoto moved to February.  ",
      kind: "plan",
      eventDate: "2027-02-05",
    });
    expect(response.status).toBe(200);
    const { memory } = (await response.json()) as { memory: TiboMemory };

    const expectedExpiry = computeExpiry("plan", 2, "2027-02-05", null, "UTC", T0);
    expect(memory).toEqual({
      id: row.id,
      text: "Trip to Kyoto moved to February.",
      kind: "plan",
      source: "user_edit",
      eventDate: "2027-02-05",
      expiresAt: expectedExpiry,
      createdAt: row.createdAt,
      updatedAt: T0,
    });

    expect(h.embedCalls).toBe(1);
    expect(h.upserted).toHaveLength(1);
    expect(h.upserted[0]?.id).toBe(memoryVectorId(row.id));
    expect(h.upserted[0]?.metadata).toMatchObject({ type: "memory", kind: "plan" });
    expect(h.store.memoriesToEmbed(10, T0)).toEqual([]);
    expect(h.enqueued).toEqual([]);
    expect(h.scheduleSyncs).toBe(1);

    // Changing kind to a durable fact clears expiresAt.
    h.setNow(T0 + 5_000);
    const toFact = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${row.id}`, {
      kind: "fact",
      eventDate: null,
    });
    expect(toFact.status).toBe(200);
    const { memory: factMemory } = (await toFact.json()) as { memory: TiboMemory };
    expect(factMemory.kind).toBe("fact");
    expect(factMemory.eventDate).toBeNull();
    expect(factMemory.expiresAt).toBeNull();
    expect(factMemory.source).toBe("user_edit");
    expect(h.scheduleSyncs).toBe(2);
  });

  test("PATCH /memories/:id returns 200 and enqueues fallback memory.run when inline embed or upsert fails", async () => {
    let failEmbed = true;
    const h = makeHarness({ failEmbed: () => failEmbed });
    const row = h.store.addMemory({
      text: "Prefers black coffee.",
      kind: "preference",
      importance: 2,
      source: "auto",
      sourceMessageIds: ["m1"],
      at: T0 - 10_000,
    });
    h.store.markMemoriesEmbedded([row.id]);

    const response = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${row.id}`, {
      text: "Prefers oat-milk cortados.",
    });
    expect(response.status).toBe(200);
    const { memory } = (await response.json()) as { memory: TiboMemory };
    expect(memory.text).toBe("Prefers oat-milk cortados.");
    expect(memory.source).toBe("user_edit");

    // Left unembedded and fallback memory.run enqueued immediately.
    expect(h.upserted).toEqual([]);
    expect(h.store.memoriesToEmbed(10, T0).map((m) => m.id)).toEqual([row.id]);
    expect(h.enqueued).toEqual([{ delaySeconds: 0, trigger: "turn", extra: undefined }]);

    // Running the fallback memory.run job embeds and upserts the edited memory cleanly.
    failEmbed = false;
    const outcome = await runMemoryPipeline(
      { id: "job-fallback-embed", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 1_000, models: makePipelineModels() },
    );
    expect(outcome).toEqual({ status: "done", metrics: { aiCalls: 0, embeddings: 1 } });
    expect(h.upserted.map((v) => v.id)).toEqual([memoryVectorId(row.id)]);
    expect(h.store.memoriesToEmbed(10, T0 + 1_000)).toEqual([]);
    expect(h.store.memory(row.id)?.source).toBe("user_edit");
  });

  test("PATCH /memories/:id validates payload with Zod and rejects invalid inputs with 400", async () => {
    const h = makeHarness();
    const row = h.store.addMemory({
      text: "Allergic to shellfish.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: ["m1"],
      at: T0 - 5_000,
    });

    const cases: { name: string; body?: unknown; raw?: string }[] = [
      { name: "invalid JSON", raw: "{not json" },
      { name: "empty patch", body: {} },
      { name: "too short", body: { text: "ab" } },
      { name: "whitespace only", body: { text: "     " } },
      { name: "too long", body: { text: "x".repeat(TIBO_MEMORY_MAX_LENGTH + 1) } },
      { name: "invalid kind", body: { kind: "habit" } },
      { name: "malformed date", body: { eventDate: "12/25/2026" } },
      { name: "impossible calendar date", body: { eventDate: "2026-02-30" } },
      { name: "unknown property", body: { text: "Valid text", source: "auto" } },
    ];

    for (const testCase of cases) {
      const response = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${row.id}`, testCase.body, testCase.raw);
      expect(response.status, testCase.name).toBe(400);
    }

    // Original memory untouched.
    expect(h.store.memory(row.id)?.text).toBe("Allergic to shellfish.");
    expect(h.store.memory(row.id)?.source).toBe("auto");
  });

  test("PATCH and DELETE return 404 on unknown, expired, and superseded memories", async () => {
    const h = makeHarness();
    const readExpired = h.store.addMemory({
      text: "Dentist last week.",
      kind: "event",
      importance: 2,
      eventDate: "2026-12-10",
      expiresAt: T0 - 1_000,
      sourceMessageIds: [],
      at: T0 - 10_000,
    });
    const sweptExpired = h.store.addMemory({
      text: "Old plan.",
      kind: "plan",
      importance: 2,
      expiresAt: T0 - 1_000,
      sourceMessageIds: [],
      at: T0 - 10_000,
    });
    h.store.sweepExpired(T0);
    const superseded = h.store.addMemory({
      text: "Lives in Berlin.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 - 20_000,
    });
    const replacement = h.store.addMemory({
      text: "Moved to Lisbon.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 - 5_000,
    });
    h.store.supersede([superseded.id], replacement.id, T0 - 5_000);

    for (const id of ["nonexistent", readExpired.id, sweptExpired.id, superseded.id]) {
      const patchRes = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${id}`, { text: "Updated text" });
      expect(patchRes.status).toBe(404);
      const delRes = await h.call("DELETE", `${TIBO_MEMORIES_PATH}/${id}`);
      expect(delRes.status).toBe(404);
    }
  });

  test("DELETE /memories/:id deletes row and vector, schedules summary scrub, and DELETE /memories clears all", async () => {
    const h = makeHarness();
    const msg = h.thread.add({ role: "user", body: "I have a cat named Mochi.", createdAt: T0 - 86_400_000 });
    h.store.saveSummary({
      level: "day",
      periodStart: "2026-12-20",
      text: "Alex mentioned their cat Mochi and went for a walk.",
      throughMessageId: msg.id,
      throughSeq: 1,
      now: T0 - 10_000,
    });
    const cat = h.store.addMemory({
      text: "Has a cat named Mochi.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [msg.id],
      at: T0 - 86_400_000,
    });
    const coffee = h.store.addMemory({
      text: "Drinks decaf after 2pm.",
      kind: "preference",
      importance: 2,
      sourceMessageIds: [],
      at: T0 - 10_000,
    });

    const delOne = await h.call("DELETE", `${TIBO_MEMORIES_PATH}/${cat.id}`);
    expect(delOne.status).toBe(200);
    expect(h.store.memory(cat.id)).toBeNull();
    expect(h.deleted).toEqual([memoryVectorId(cat.id)]);
    expect(h.enqueued).toEqual([
      {
        delaySeconds: 0,
        trigger: "forget",
        extra: { scrubDays: ["2026-12-20"], forgottenText: "Has a cat named Mochi." },
      },
    ]);
    expect(h.scheduleSyncs).toBe(1);

    const clearAll = await h.call("DELETE", TIBO_MEMORIES_PATH);
    expect(clearAll.status).toBe(200);
    expect(h.store.listActive(10, T0)).toEqual([]);
    expect(h.store.summary("day", "2026-12-20")).toBeNull();
    expect(h.deleted).toContain(memoryVectorId(coffee.id));
    expect(h.deleted).toContain(summaryVectorId("2026-12-20"));
    expect(h.store.getNumber("extracted_seq")).toBe(1);
    expect(h.store.getNumber("summarized_seq")).toBe(1);
    expect(h.unregistered).toBe(1);
  });
});

describe("user_edit survival across later memory.run", () => {
  test("user_edit memory survives inline extraction update attempts in memory.run", async () => {
    const h = makeHarness();
    const row = h.store.addMemory({
      text: "Sister Priya lives in New York.",
      kind: "person",
      importance: 2,
      source: "auto",
      sourceMessageIds: ["m0"],
      at: T0 - 3 * 3600_000,
    });
    h.store.markMemoriesEmbedded([row.id]);

    // User edits the memory via PATCH -> source becomes 'user_edit'.
    const patchRes = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${row.id}`, {
      text: "Sister Priya lives in Chicago and works in architecture.",
    });
    expect(patchRes.status).toBe(200);
    expect(h.store.memory(row.id)?.source).toBe("user_edit");

    // Seed enough user messages to trigger inline extraction (activeCount <= 40).
    for (let i = 0; i < EXTRACT_USER_MESSAGES; i += 1) {
      h.thread.add({ role: "user", body: `Chatting about Priya message ${i + 1}`, createdAt: T0 - 2 * 3600_000 + i });
    }

    const models = makePipelineModels({
      generateStructured: async () =>
        ({
          operations: [
            {
              action: "update",
              text: "Sister Priya is an architect.",
              kind: "person",
              importance: 2,
              sources: [1],
              targets: ["E1"],
            },
          ],
        }) as never,
    });

    const outcome = await runMemoryPipeline(
      { id: "job-inline-protect", userId: "user-1", trigger: "turn" },
      { env: h.env, agent: h.agent, now: () => T0 + 10_000, models },
    );
    expect(outcome.status).toBe("done");

    const after = h.store.memory(row.id);
    expect(after?.text).toBe("Sister Priya lives in Chicago and works in architecture.");
    expect(after?.source).toBe("user_edit");
    expect(after?.status).toBe("active");
  });

  test("user_edit memory survives two-step (>40) extraction update and daily consolidation pruning/merging", async () => {
    const h = makeHarness();
    const edited = h.store.addMemory({
      text: "Runs marathons every autumn.",
      kind: "fact",
      importance: 2,
      source: "auto",
      sourceMessageIds: [],
      at: T0 - 10 * 86_400_000,
    });
    const patchRes = await h.call("PATCH", `${TIBO_MEMORIES_PATH}/${edited.id}`, {
      text: "Runs half-marathons every spring.",
    });
    expect(patchRes.status).toBe(200);

    // Seed enough auto memories to exceed BOTH INLINE_RECONCILE_LIMIT (40) and CONSOLIDATION_SOFT_THRESHOLD (150).
    const extraCount = Math.max(INLINE_RECONCILE_LIMIT, CONSOLIDATION_SOFT_THRESHOLD) + 2;
    const autoIds: string[] = [];
    for (let i = 0; i < extraCount; i += 1) {
      const m = h.store.addMemory({
        text: `Auto fact number ${i + 1}.`,
        kind: "fact",
        importance: 2,
        source: "auto",
        sourceMessageIds: [],
        at: T0 - (extraCount - i) * 1000,
      });
      autoIds.push(m.id);
    }
    h.store.markMemoriesEmbedded([edited.id, ...autoIds]);

    for (let i = 0; i < EXTRACT_USER_MESSAGES; i += 1) {
      h.thread.add({ role: "user", body: `Training log ${i + 1}`, createdAt: T0 - 2 * 3600_000 + i });
    }

    // Make sure the edited memory is in recentMemories (it has the newest updatedAt from PATCH)
    // and have reconcile propose an 'update' targeting it, while consolidation tries to prune everything.
    const models = makePipelineModels({
      decide: async (_input, questions) => {
        if ("memorable" in questions) {
          return { answers: { memorable: { noul: 0.9 } } };
        }
        // Score every consolidation candidate low (< 0.35) to verify user_edit is excluded from pruning.
        return { answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { noul: 0.1 }])) };
      },
      generateStructured: async ({ label, prompt }) => {
        if (label === "extract-candidates") {
          return {
            memories: [{ text: "Likes running 5Ks.", kind: "fact", importance: 2, sources: [1] }],
          } as never;
        }
        if (label === "reconcile") {
          // Find which E# corresponds to the edited memory in the prompt.
          const line = String(prompt)
            .split("\n")
            .find((l) => l.includes("Runs half-marathons every spring."));
          const ref = line?.match(/^(E\d+)/)?.[1] ?? "E1";
          return {
            decisions: [{ new: "N1", action: "update", text: "Overwritten by auto", existing: [ref] }],
          } as never;
        }
        if (label === "consolidate") {
          // Verify the user_edit memory was never even sent to consolidation.
          expect(String(prompt)).not.toContain("Runs half-marathons every spring.");
          return { merges: [] } as never;
        }
        return {} as never;
      },
    });

    const outcome = await runMemoryPipeline(
      { id: "job-two-step-and-consolidate", userId: "user-1", trigger: "daily" },
      { env: h.env, agent: h.agent, now: () => T0 + 10_000, models },
    );
    expect(outcome.status).toBe("done");

    const after = h.store.memory(edited.id);
    expect(after?.text).toBe("Runs half-marathons every spring.");
    expect(after?.source).toBe("user_edit");
    expect(after?.status).toBe("active");
    // Meanwhile low-scoring auto memories WERE pruned.
    expect(h.store.memory(autoIds[0]!)?.status).toBe("expired");
  });
});
