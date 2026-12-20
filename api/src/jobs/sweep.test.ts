import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DomainBinding, RelaySyncJson, TiboEventJson } from "../domain-client.ts";
import { dispatchJobBatch, type QueueMessageLike } from "./dispatch.ts";
import { createDefaultJobRegistry } from "./handlers.ts";
import type { BgLogEntry, BgLogSink } from "./log.ts";
import { decideTick, tickBucketAt } from "./scheduler-rules.ts";
import { JobSchedulerStore, type SqlStorageLike, type SqlValue } from "./scheduler-store.ts";
import { runScheduledSweep, tiboEventsIdempotencyKey } from "./sweep.ts";
import type { JobEnvelope, TiboJobTarget } from "./types.ts";

function sqliteAdapter(): SqlStorageLike {
  const db = new Database(":memory:");
  return {
    exec<Row extends Record<string, SqlValue> = Record<string, SqlValue>>(query: string, ...bindings: unknown[]) {
      if (bindings.length === 0 && query.includes("CREATE TABLE")) {
        db.exec(query);
        return { toArray: () => [] as Row[] };
      }
      const stmt = db.query(query);
      const trimmed = query.trimStart().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(...(bindings as never[])) as Row[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] as Row[] };
    },
  };
}

function makeSchedulerStore() {
  const store = new JobSchedulerStore(sqliteAdapter());
  store.migrate();
  return store;
}

function makeLogCollector() {
  const entries: { level: "log" | "error"; entry: BgLogEntry }[] = [];
  const sink: BgLogSink = (level, line) => {
    entries.push({ level, entry: JSON.parse(line) as BgLogEntry });
  };
  return { entries, sink };
}

function makeMessage<T>(body: T, attempts = 1): QueueMessageLike<T> & { acked: boolean; retried: boolean } {
  const msg = {
    id: crypto.randomUUID(),
    body,
    attempts,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry() {
      msg.retried = true;
    },
  };
  return msg;
}

describe("scheduler bucket rules", () => {
  test("marks only 00:00, 06:00, 12:00, and 18:00 UTC as 6-hour maintenance boundaries", () => {
    for (let hour = 0; hour < 24; hour++) {
      for (const minute of [0, 30] as const) {
        const hh = String(hour).padStart(2, "0");
        const mm = String(minute).padStart(2, "0");
        const ms = Date.parse(`2026-12-20T${hh}:${mm}:00.000Z`);
        const bucket = tickBucketAt(ms);
        expect(bucket.key).toBe(`2026-12-20T${hh}:${mm}Z`);
        expect(bucket.isMaintenanceBoundary).toBe(minute === 0 && hour % 6 === 0);
      }
    }
  });

  test("floors jittered cron timestamps onto their 30-minute bucket", () => {
    const jittered = Date.parse("2026-12-20T06:00:14.789Z");
    const bucket = tickBucketAt(jittered);
    expect(bucket.key).toBe("2026-12-20T06:00Z");
    expect(bucket.isMaintenanceBoundary).toBe(true);
  });

  test("decideTick skips maintenance when the bucket was already claimed", () => {
    const bucket = tickBucketAt(Date.parse("2026-12-20T12:00:00.000Z"));
    expect(decideTick({ bucket, lastMaintenanceBucket: null, dueProactiveCount: 0 })).toEqual({
      bucket,
      runMaintenance: true,
      shouldWakeNeon: true,
    });
    expect(decideTick({ bucket, lastMaintenanceBucket: "2026-12-20T12:00Z", dueProactiveCount: 0 })).toEqual({
      bucket,
      runMaintenance: false,
      shouldWakeNeon: false,
    });
  });
});

describe("scheduled sweep", () => {
  test("a tick off the 6-hour boundary makes zero DomainWorker calls and logs neonWoke: false", async () => {
    const store = makeSchedulerStore();
    const logs = makeLogCollector();
    const enqueued: JobEnvelope[] = [];
    let domainTouched = 0;

    const forbiddenDomain = new Proxy({} as DomainBinding, {
      get(_target, prop) {
        domainTouched++;
        throw new Error(`DomainWorker.${String(prop)} must not be called off a 6-hour boundary`);
      },
    });

    const offBoundaryTimes = [
      "2026-12-20T00:30:00.000Z",
      "2026-12-20T01:00:00.000Z",
      "2026-12-20T05:30:00.000Z",
      "2026-12-20T06:30:00.000Z",
      "2026-12-20T09:00:00.000Z",
      "2026-12-20T17:30:00.000Z",
      "2026-12-20T23:30:00.000Z",
    ];

    for (const iso of offBoundaryTimes) {
      const ts = Date.parse(iso);
      const res = await runScheduledSweep(ts, {
        scheduler: store,
        domain: forbiddenDomain,
        enqueueBatch: async (jobs) => {
          enqueued.push(...jobs);
        },
        now: () => ts + 5,
        logSink: logs.sink,
      });
      expect(res.neonWoke).toBe(false);
      expect(res.enqueued).toBe(0);
    }

    expect(domainTouched).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.entries).toHaveLength(offBoundaryTimes.length);
    for (const { level, entry } of logs.entries) {
      expect(level).toBe("log");
      expect(entry).toMatchObject({ event: "bg.sweep", neonWoke: false, enqueued: 0 });
    }
  });

  test("a tick on the 6-hour boundary runs all maintenance once and enqueues jobs", async () => {
    const store = makeSchedulerStore();
    const logs = makeLogCollector();
    const enqueued: JobEnvelope[] = [];
    const domainCalls: string[] = [];

    const events: TiboEventJson[] = [
      { id: "e1", userId: "u1", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T05:00:00.000Z" },
      { id: "e2", userId: "u1", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T05:10:00.000Z" },
      { id: "e3", userId: "u2", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T05:20:00.000Z" },
    ];
    const relays: RelaySyncJson[] = [
      { id: "r1", fromUserId: "u1", toUserId: "u2", senderSynced: false, recipientSynced: false },
      { id: "r2", fromUserId: "u2", toUserId: "u3", senderSynced: true, recipientSynced: false },
    ];
    const wipes = ["u-del-1", "u-del-2"];

    const domain = {
      maintenanceSweep: async () => {
        domainCalls.push("maintenanceSweep");
        return { sessionsCompleted: 3, askPruned: 7 };
      },
      pendingTiboEvents: async () => {
        domainCalls.push("pendingTiboEvents");
        return { events };
      },
      relaySweep: async () => {
        domainCalls.push("relaySweep");
        return { relays };
      },
      pendingWipes: async () => {
        domainCalls.push("pendingWipes");
        return { userIds: wipes };
      },
    } as unknown as DomainBinding;

    const boundaryMs = Date.parse("2026-12-20T06:00:00.000Z");
    const first = await runScheduledSweep(boundaryMs, {
      scheduler: store,
      domain,
      enqueueBatch: async (jobs) => {
        enqueued.push(...jobs);
      },
      now: () => boundaryMs + 10,
      logSink: logs.sink,
    });

    expect(first).toEqual({
      bucket: "2026-12-20T06:00Z",
      neonWoke: true,
      enqueued: 7, // 2 tibo.events (u1, u2) + 3 relay.sync (r1->u2, r1->u1, r2->u3) + 2 tibo.wipe
      sessionsCompleted: 3,
      askPruned: 7,
    });
    expect(domainCalls.sort()).toEqual(["maintenanceSweep", "pendingTiboEvents", "pendingWipes", "relaySweep"]);
    expect(enqueued.filter((j) => j.type === "tibo.events")).toHaveLength(2);
    expect(enqueued.filter((j) => j.type === "relay.sync")).toHaveLength(3);
    expect(enqueued.filter((j) => j.type === "tibo.wipe")).toHaveLength(2);
    expect(store.getStatus().lastMaintenanceBucket).toBe("2026-12-20T06:00Z");

    // Duplicate delivery for the exact same 6-hour boundary must NOT call DomainWorker again.
    domainCalls.length = 0;
    const second = await runScheduledSweep(boundaryMs + 4_000, {
      scheduler: store,
      domain,
      enqueueBatch: async (jobs) => {
        enqueued.push(...jobs);
      },
      now: () => boundaryMs + 4_005,
      logSink: logs.sink,
    });

    expect(second).toEqual({
      bucket: "2026-12-20T06:00Z",
      neonWoke: false,
      enqueued: 0,
    });
    expect(domainCalls).toEqual([]);
    expect(logs.entries[0]?.entry).toMatchObject({
      event: "bg.sweep",
      neonWoke: true,
      enqueued: 7,
      sessionsCompleted: 3,
      askPruned: 7,
    });
    expect(logs.entries[1]?.entry).toMatchObject({
      event: "bg.sweep",
      neonWoke: false,
      enqueued: 0,
    });
  });

  test("releases maintenance claim when all DomainWorker calls fail so a retry can run", async () => {
    const store = makeSchedulerStore();
    const logs = makeLogCollector();
    const failingDomain = {
      maintenanceSweep: async () => {
        throw new Error("db down");
      },
      pendingTiboEvents: async () => {
        throw new Error("db down");
      },
      relaySweep: async () => {
        throw new Error("db down");
      },
      pendingWipes: async () => {
        throw new Error("db down");
      },
    } as unknown as DomainBinding;

    const boundaryMs = Date.parse("2026-12-20T12:00:00.000Z");
    const res = await runScheduledSweep(boundaryMs, {
      scheduler: store,
      domain: failingDomain,
      enqueueBatch: async () => {},
      now: () => boundaryMs + 50,
      logSink: logs.sink,
    });

    expect(res.neonWoke).toBe(true);
    expect(res.error).toContain("maintenanceSweep: db down");
    expect(store.getStatus().lastMaintenanceBucket).toBeNull();
    expect(logs.entries[0]?.level).toBe("error");
  });
});

describe("maintenance job handlers and idempotent re-delivery", () => {
  test("executes tibo.events, relay.sync, and tibo.wipe and tolerates idempotent re-delivery", async () => {
    const delivered: { userId: string; eventIds: string[] }[] = [];
    const clearedEvents: string[] = [];
    const syncedRelays: { userId: string; relayId: string }[] = [];
    const wipedUsers: string[] = [];
    const clearedWipes: string[] = [];

    const domain = {
      tiboEventsDone: async (ids: readonly string[]) => {
        clearedEvents.push(...ids);
        return { ok: true as const };
      },
      wipesDone: async (userIds: readonly string[]) => {
        clearedWipes.push(...userIds);
        return { ok: true as const };
      },
    } as unknown as DomainBinding;

    const getTiboAgent = async (userId: string): Promise<TiboJobTarget> => ({
      deliverEvents: async (events) => {
        delivered.push({ userId, eventIds: events.map((e) => e.id) });
        return { ok: true as const };
      },
      relaySync: async (relayId) => {
        syncedRelays.push({ userId, relayId });
        return { ok: relayId !== "missing-relay" };
      },
      wipe: async () => {
        wipedUsers.push(userId);
      },
    });

    const registry = createDefaultJobRegistry();
    const events: TiboEventJson[] = [
      { id: "e1", userId: "u1", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T05:00:00.000Z" },
    ];
    const jobs: JobEnvelope[] = [
      {
        id: "j1",
        type: "tibo.events",
        userId: "u1",
        payload: { events },
        idempotencyKey: tiboEventsIdempotencyKey("u1", events),
        enqueuedAt: 1000,
      },
      {
        id: "j2",
        type: "relay.sync",
        userId: "u2",
        payload: { relayId: "r1", userId: "u2" },
        idempotencyKey: "relay.sync:2026-12-20T06:00Z:r1:u2",
        enqueuedAt: 1000,
      },
      {
        id: "j3",
        type: "relay.sync",
        userId: "u2",
        payload: { relayId: "missing-relay", userId: "u2" },
        idempotencyKey: "relay.sync:2026-12-20T06:00Z:missing-relay:u2",
        enqueuedAt: 1000,
      },
      {
        id: "j4",
        type: "tibo.wipe",
        userId: "u-del",
        payload: { userId: "u-del" },
        idempotencyKey: "tibo.wipe:u-del",
        enqueuedAt: 1000,
      },
    ];

    const logs = makeLogCollector();

    // Deliver once, then simulate at-least-once re-delivery in a separate batch.
    for (const attempt of [1, 2]) {
      const messages = jobs.map((job) => makeMessage(job, attempt));
      const result = await dispatchJobBatch(
        { queue: "jobs", messages },
        {
          registry,
          enqueue: async () => {},
          getTiboAgent,
          domain,
          logSink: logs.sink,
          now: () => 2000,
        },
      );
      expect(messages.every((m) => m.acked && !m.retried)).toBe(true);
      expect(result.results.map((r) => r.outcome)).toEqual(["done", "done", "done", "skipped"]);
    }

    expect(delivered).toEqual([
      { userId: "u1", eventIds: ["e1"] },
      { userId: "u1", eventIds: ["e1"] },
    ]);
    expect(clearedEvents).toEqual(["e1", "e1"]);
    expect(syncedRelays).toEqual([
      { userId: "u2", relayId: "r1" },
      { userId: "u2", relayId: "missing-relay" },
      { userId: "u2", relayId: "r1" },
      { userId: "u2", relayId: "missing-relay" },
    ]);
    expect(wipedUsers).toEqual(["u-del", "u-del"]);
    expect(clearedWipes).toEqual(["u-del", "u-del"]);
  });

  test("static guard: touchesNeon: false handlers in handlers.ts never reference DomainWorker", () => {
    const source = readFileSync(join(import.meta.dirname, "handlers.ts"), "utf8");
    const registry = createDefaultJobRegistry();
    for (const handler of registry.list()) {
      if (!handler.touchesNeon) {
        const block = source.slice(source.indexOf(`"${handler.type}"`));
        expect(block.includes("ctx.domain")).toBe(false);
        expect(block.includes("DomainWorker")).toBe(false);
      }
    }
  });
});
