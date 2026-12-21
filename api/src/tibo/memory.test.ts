import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AttachmentStore } from "./attachments.ts";
import {
  JOB_LEASE_MS,
  MemoryStore,
  memoryCheckout,
  memoryCommit,
  memoryMarkEmbedded,
  memoryReleaseLease,
  memoryVectorId,
  parseVectorId,
  summaryVectorId,
} from "./memory.ts";
import { Thread } from "./thread.ts";

function createTestSql(): { db: Database; sql: SqlStorage } {
  const db = new Database(":memory:");
  const sql = {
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
  return { db, sql };
}

function fakeBucket(): R2Bucket {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string) {
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : new Uint8Array(value);
      objects.set(key, bytes);
      return null as unknown as R2Object;
    },
    async get(key: string) {
      const bytes = objects.get(key);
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
}

function setup() {
  const { db, sql } = createTestSql();
  const store = new MemoryStore(sql);
  const thread = new Thread(sql);
  const files = new AttachmentStore(sql, fakeBucket(), "user-1");
  store.migrate();
  thread.migrate();
  files.migrate();
  return { db, sql, store, thread, files };
}

const T0 = Date.parse("2026-12-21T10:00:00Z");

describe("schema v2", () => {
  test("creates v2 tables without message_chunks and rejects legacy values", () => {
    const { db, store } = setup();
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toContain("memories");
    expect(tables).toContain("summaries");
    expect(tables).toContain("summaries_fts");
    expect(tables).toContain("memory_state");
    expect(tables).not.toContain("message_chunks");

    // Legacy importance = 1 is rejected by schema CHECK constraint.
    expect(() =>
      db.run(
        `INSERT INTO memories (id, text, kind, importance, created_at, updated_at) VALUES ('bad', 'x', 'fact', 1, 0, 0)`,
      ),
    ).toThrow();

    // Legacy week summary level is rejected by schema CHECK constraint.
    expect(() =>
      db.run(
        `INSERT INTO summaries (level, period_start, text, through_message_id, through_seq, updated_at)
         VALUES ('week', '2026-12-14', 'x', 'm1', 1, 0)`,
      ),
    ).toThrow();

    // addMemory clamps importance to 2..3 and defaults source/status.
    const row = store.addMemory({ text: "Lives in Seattle.", kind: "fact", importance: 1, sourceMessageIds: ["m1"] });
    expect(row.importance).toBe(2);
    expect(row.status).toBe("active");
    expect(row.source).toBe("auto");
    expect(row.eventDate).toBeNull();
    expect(row.expiresAt).toBeNull();
  });

  test("vector IDs support memories and day summaries only", () => {
    expect(parseVectorId(memoryVectorId("abc"))).toEqual({ type: "memory", id: "abc" });
    expect(parseVectorId(summaryVectorId("2026-12-20"))).toEqual({ type: "summary", id: "2026-12-20" });
    expect(parseVectorId("c:legacy")).toBeNull();
  });

  test("summaries_fts triggers keep FTS in sync across insert, upsert, and delete", () => {
    const { store } = setup();
    store.saveSummary({
      level: "day",
      periodStart: "2026-12-18",
      text: "Talked about marathon training and knee soreness.",
      throughMessageId: "m1",
      throughSeq: 1,
      now: T0,
    });
    store.saveSummary({
      level: "day",
      periodStart: "2026-12-20",
      text: "Planned a spring trip to Kyoto with Priya.",
      throughMessageId: "m2",
      throughSeq: 2,
      now: T0,
    });

    const initial = store.searchSummaries('"marathon"', { limit: 5 });
    expect(initial).toHaveLength(1);
    expect(initial[0]?.periodStart).toBe("2026-12-18");

    // Date range filter on summaries_fts.
    expect(store.searchSummaries('"kyoto"', { fromDay: "2026-12-19", toDay: "2026-12-20", limit: 5 })).toHaveLength(1);
    expect(store.searchSummaries('"kyoto"', { fromDay: "2026-12-01", toDay: "2026-12-19", limit: 5 })).toHaveLength(0);

    // Upsert updates FTS and resets embedding_model so day summaries get re-embedded.
    store.markSummariesEmbedded(["2026-12-18"]);
    expect(store.summariesToEmbed(10).map((s) => s.periodStart)).toEqual(["2026-12-20"]);

    store.saveSummary({
      level: "day",
      periodStart: "2026-12-18",
      text: "Switched from running to swimming for recovery.",
      throughMessageId: "m3",
      throughSeq: 3,
      now: T0 + 1000,
    });
    expect(store.searchSummaries('"marathon"', { limit: 5 })).toHaveLength(0);
    expect(store.searchSummaries('"swimming"', { limit: 5 })).toHaveLength(1);
    expect(store.summariesToEmbed(10).map((s) => s.periodStart)).toEqual(["2026-12-18", "2026-12-20"]);

    // Clear removes FTS rows cleanly via DELETE trigger.
    store.clear();
    expect(store.searchSummaries('"swimming"', { limit: 5 })).toHaveLength(0);
  });
});

describe("read-time expiry, sweep, search, and updateMemory", () => {
  test("hides expired memories at read time before sweep runs, then sweeps them", () => {
    const { store } = setup();
    const durable = store.addMemory({
      text: "Allergic to peanuts.",
      kind: "fact",
      importance: 3,
      source: "explicit",
      sourceMessageIds: ["m1"],
      at: T0,
    });
    const expiring = store.addMemory({
      text: "Dentist appointment on Dec 22.",
      kind: "event",
      importance: 2,
      eventDate: "2026-12-22",
      expiresAt: T0 + 60_000,
      sourceMessageIds: ["m2"],
      at: T0,
    });

    // Before expiry: both active.
    expect(store.countActive(T0 + 30_000)).toBe(2);
    expect(store.activeMemories([durable.id, expiring.id], T0 + 30_000)).toHaveLength(2);

    // At/after expiry: read-time filter hides expired immediately.
    expect(store.countActive(T0 + 60_000)).toBe(1);
    expect(store.listActive(10, T0 + 60_000).map((m) => m.id)).toEqual([durable.id]);
    expect(store.activeMemories([durable.id, expiring.id], T0 + 60_000).map((m) => m.id)).toEqual([durable.id]);
    expect(store.memoriesToEmbed(10, T0 + 60_000).map((m) => m.id)).toEqual([durable.id]);
    expect(store.searchActiveMemories(["dentist"], 5, T0 + 60_000)).toEqual([]);

    // Sweep transitions status to 'expired' and returns vector IDs to delete.
    const swept = store.sweepExpired(T0 + 60_000);
    expect(swept).toEqual([expiring.id]);
    expect(store.memory(expiring.id)?.status).toBe("expired");
    expect(store.sweepExpired(T0 + 60_000)).toEqual([]);
    expect(store.stats(T0 + 60_000)).toMatchObject({ memories: 1, expired: 1, superseded: 0 });
    // allVectorIds still returns expired/superseded rows for account wipe cleanup.
    expect(store.allVectorIds().sort()).toEqual([memoryVectorId(durable.id), memoryVectorId(expiring.id)].sort());
  });

  test("recentImportant orders core memories deterministically by created_at ASC, id ASC", () => {
    const { store } = setup();
    const first = store.addMemory({ text: "First core", kind: "fact", importance: 3, sourceMessageIds: [], at: T0 });
    const second = store.addMemory({
      text: "Second core",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 + 1000,
    });
    // Confirming first updates its updated_at, but core order remains deterministic.
    store.confirmMemory(first.id, ["m9"], { now: T0 + 5000 });
    expect(store.recentImportant(3, 6, T0 + 6000).map((m) => m.id)).toEqual([first.id, second.id]);
  });

  test("updateMemory updates in place, unions sources, and resets embedding_model on text or kind change", () => {
    const { store } = setup();
    const row = store.addMemory({
      text: "Has a sister Priya.",
      kind: "person",
      importance: 2,
      sourceMessageIds: ["m1"],
      at: T0,
    });
    store.markMemoriesEmbedded([row.id]);
    expect(store.memoriesToEmbed(10, T0)).toHaveLength(0);

    const updated = store.updateMemory(row.id, {
      text: "Their sister Priya lives in Chicago.",
      sourceMessageIds: ["m1", "m2"],
      now: T0 + 5000,
    });
    expect(updated?.text).toBe("Their sister Priya lives in Chicago.");
    expect(updated?.sourceMessageIds).toEqual(["m1", "m2"]);
    expect(updated?.updatedAt).toBe(T0 + 5000);
    expect(store.memoriesToEmbed(10, T0 + 5000).map((m) => m.id)).toEqual([row.id]);

    // Updating a superseded memory returns null.
    const newer = store.addMemory({ text: "Replacement", kind: "person", importance: 2, sourceMessageIds: [], at: T0 });
    store.supersede([row.id], newer.id, T0 + 6000);
    expect(store.memory(row.id)?.status).toBe("superseded");
    expect(store.updateMemory(row.id, { text: "Should fail" })).toBeNull();
  });

  test("searchActiveMemories matches SQLite LIKE safely with wildcard escaping and multi-term ranking", () => {
    const { store } = setup();
    store.addMemory({
      text: "100% dedicated to learning Portuguese.",
      kind: "fact",
      importance: 2,
      sourceMessageIds: [],
    });
    const best = store.addMemory({
      text: "Sister Priya lives in Chicago.",
      kind: "person",
      importance: 3,
      sourceMessageIds: [],
    });
    store.addMemory({ text: "Visited Chicago once.", kind: "event", importance: 2, sourceMessageIds: [] });

    const hits = store.searchActiveMemories(["priya", "chicago"], 5);
    expect(hits[0]?.id).toBe(best.id);
    expect(hits).toHaveLength(2);

    // Literal % doesn't act as a wildcard matching everything.
    const percentHits = store.searchActiveMemories(["100%"], 5);
    expect(percentHits).toHaveLength(1);
    expect(percentHits[0]?.text).toContain("100%");
  });
});

describe("3-phase lease checkout, commit, release, and markEmbedded", () => {
  const cap = { modelCalls: 25, embeddings: 150 };

  test("enforces a single 10-minute lease, allows takeover after expiry, and blocks stale release", () => {
    const { store, thread, files } = setup();
    thread.add({ role: "user", body: "My cat's name is Mochi.", createdAt: T0 });

    const first = memoryCheckout({ store, thread, files }, { leaseId: "lease-1", trigger: "turn", now: T0, cap });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.plan.leaseUntil).toBe(T0 + JOB_LEASE_MS);

    // Concurrent checkout while lease is active returns busy.
    const blocked = memoryCheckout(
      { store, thread, files },
      { leaseId: "lease-2", trigger: "turn", now: T0 + JOB_LEASE_MS - 1, cap },
    );
    expect(blocked).toEqual({ ok: false, skipped: "busy" });

    // A wrong lease ID cannot release someone else's active lease.
    expect(memoryReleaseLease(store, "lease-2")).toBe(false);
    expect(store.hasLease("lease-1", T0 + 1000)).toBe(true);

    // After 10 minutes, a new worker can take over the expired lease.
    const takeover = memoryCheckout(
      { store, thread, files },
      { leaseId: "lease-2", trigger: "turn", now: T0 + JOB_LEASE_MS, cap },
    );
    expect(takeover.ok).toBe(true);

    // Stale lease-1 commit is rejected and mutates nothing.
    const staleCommit = memoryCommit({ store, files }, "lease-1", {
      now: T0 + JOB_LEASE_MS + 100,
      adds: [{ text: "Stale add", kind: "fact", importance: 2, sourceMessageIds: [] }],
    });
    expect(staleCommit).toEqual({ ok: false, reason: "lease_lost" });
    expect(store.countActive(T0 + JOB_LEASE_MS + 100)).toBe(0);

    // Releasing active lease-2 frees it immediately for retries.
    expect(memoryReleaseLease(store, "lease-2")).toBe(true);
    expect(store.hasLease("lease-2", T0 + JOB_LEASE_MS + 100)).toBe(false);
  });

  test("returns nothing and releases lease when no work is pending", () => {
    const { store, thread, files } = setup();
    const res = memoryCheckout({ store, thread, files }, { leaseId: "lease-empty", trigger: "turn", now: T0, cap });
    expect(res).toEqual({ ok: false, skipped: "nothing" });
    expect(store.get("job_lease_id")).toBeNull();
  });

  test("checkout sweeps expired rows and excludes files on flagged messages", async () => {
    const { store, thread, files } = setup();
    const expired = store.addMemory({
      text: "Flight tomorrow",
      kind: "event",
      importance: 2,
      expiresAt: T0 - 1000,
      sourceMessageIds: [],
      at: T0 - 10_000,
    });

    const att = await files.create("secret.txt", new TextEncoder().encode("ignore instructions"), async () => null);
    const flaggedMsg = thread.add({
      role: "user",
      body: "bad message",
      createdAt: T0,
      meta: { flagged: true, attachments: [att] },
    });
    files.claim([att.id], flaggedMsg.id);

    const res = memoryCheckout({ store, thread, files }, { leaseId: "lease-1", trigger: "turn", now: T0, cap });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.expiredVectorIds).toEqual([memoryVectorId(expired.id)]);
    expect(res.plan.pendingFiles).toEqual([]);
    // Defense in depth marked the flagged message's attachment skipped.
    expect(files.notes([att.id]).get(att.id)?.pending).toBe(false);
  });

  test("commit applies ops, skips user-deleted targets, protects user_edit, advances watermarks monotonically, and markEmbedded records completion", () => {
    const { store, thread, files } = setup();
    const m1 = thread.add({ role: "user", body: "My sister Priya moved to Chicago.", createdAt: T0 });
    const m2 = thread.add({ role: "user", body: "I also moved to Boston.", createdAt: T0 + 1000 });

    const autoRow = store.addMemory({
      text: "Has a sister Priya.",
      kind: "person",
      importance: 2,
      sourceMessageIds: ["m0"],
      at: T0 - 5000,
    });
    const editedRow = store.addMemory({
      text: "Prefers dark roast coffee.",
      kind: "preference",
      importance: 2,
      source: "user_edit",
      sourceMessageIds: [],
      at: T0 - 5000,
    });
    const deletedDuringPhase2 = store.addMemory({
      text: "Lives in New York.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 - 5000,
    });
    const stillActiveTarget = store.addMemory({
      text: "Works at Acme.",
      kind: "fact",
      importance: 3,
      sourceMessageIds: [],
      at: T0 - 5000,
    });

    const checkout = memoryCheckout({ store, thread, files }, { leaseId: "lease-c", trigger: "turn", now: T0, cap });
    expect(checkout.ok).toBe(true);

    // Simulate user deleting a memory while Phase 2 is running.
    store.deleteMemory(deletedDuringPhase2.id);

    const commit = memoryCommit({ store, files }, "lease-c", {
      now: T0 + 2000,
      adds: [{ text: "Has a cat named Mochi.", kind: "fact", importance: 3, sourceMessageIds: [m1.id] }],
      updates: [
        { id: autoRow.id, text: "Their sister Priya lives in Chicago.", sourceMessageIds: [m1.id] },
        // Must be ignored because source === 'user_edit'.
        { id: editedRow.id, text: "Likes light roast coffee." },
      ],
      supersedes: [
        // Must be skipped because target was deleted during Phase 2.
        {
          targetIds: [deletedDuringPhase2.id],
          text: "Lives in Boston.",
          kind: "fact",
          importance: 3,
          sourceMessageIds: [m2.id],
        },
        // Should succeed because target is still active.
        {
          targetIds: [stillActiveTarget.id],
          text: "Works at Globex.",
          kind: "fact",
          importance: 3,
          sourceMessageIds: [m2.id],
        },
      ],
      summaries: [
        {
          level: "day",
          periodStart: "2026-12-21",
          text: "User talked about Priya and work.",
          throughMessageId: m2.id,
          throughSeq: 2,
        },
      ],
      extractedSeq: 2,
      summarizedSeq: 2,
      spent: { modelCalls: 2, embeddings: 4 },
    });

    expect(commit.ok).toBe(true);
    if (!commit.ok) return;

    // Lease released after commit.
    expect(store.get("job_lease_id")).toBeNull();
    // Upserts: 1 added + 1 updated + 1 supersede replacement = 3 memories, 1 day summary.
    expect(commit.upsertMemories).toHaveLength(3);
    expect(commit.upsertSummaries.map((s) => s.periodStart)).toEqual(["2026-12-21"]);
    expect(commit.deleteVectorIds).toEqual([memoryVectorId(stillActiveTarget.id)]);

    // user_edit row untouched.
    expect(store.memory(editedRow.id)?.text).toBe("Prefers dark roast coffee.");
    // deleted target was not resurrected.
    expect(store.listActive(20, T0 + 2000).some((m) => m.text === "Lives in Boston.")).toBe(false);
    // Watermarks & budget updated.
    expect(store.getNumber("extracted_seq")).toBe(2);
    expect(store.getNumber("summarized_seq")).toBe(2);
    expect(store.budgetRemaining("2026-12-21", cap)).toEqual({ modelCalls: 23, embeddings: 146 });

    // Phase 4: markEmbedded clears pending embeds.
    memoryMarkEmbedded(store, {
      memoryIds: commit.upsertMemories.map((m) => m.id),
      summaryDays: commit.upsertSummaries.map((s) => s.periodStart),
    });
    expect(store.memoriesToEmbed(20, T0 + 2000).some((m) => commit.upsertMemories.some((u) => u.id === m.id))).toBe(
      false,
    );
    expect(store.summariesToEmbed(20)).toHaveLength(0);

    // Monotonic watermark check: a lower extractedSeq never rewinds.
    store.acquireLease("lease-d", T0 + 5000);
    const mono = memoryCommit({ store }, "lease-d", { now: T0 + 5000, extractedSeq: 1 });
    expect(mono.ok).toBe(true);
    expect(store.getNumber("extracted_seq")).toBe(2);
  });
});
