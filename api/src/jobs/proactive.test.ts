import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { modelForFamily } from "../domain/core/ai-models.ts";
import { TIBO_DEADLINE_NUDGE_TIME } from "../domain/tibo/tibo-constants.ts";
import type { DomainBinding, TiboProactiveContext, TiboProactiveSettings } from "../domain-client.ts";
import { ProactiveStore } from "../tibo/proactive.ts";
import { DORMANT_MS } from "../tibo/proactive-rules.ts";
import { dispatchJobBatch, type QueueMessageLike } from "./dispatch.ts";
import { createDefaultJobRegistry, PROACTIVE_CHECKIN_DAILY_CAP } from "./handlers.ts";
import type { BgLogEntry, BgLogSink } from "./log.ts";
import {
  BUCKET_MS,
  dueSlotsForUser,
  type ProactiveUserRegistration,
  proactiveCheckInIdempotencyKey,
  proactiveRegistrationOf,
  tickBucketAt,
} from "./scheduler-rules.ts";
import {
  createSchedulerDispatchStores,
  JobSchedulerStore,
  type SqlStorageLike,
  type SqlValue,
} from "./scheduler-store.ts";
import { runScheduledSweep } from "./sweep.ts";
import { createJobEnvelope, type JobEnvelope, type TiboJobTarget } from "./types.ts";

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

function makeProactiveStore(): ProactiveStore {
  const db = new Database(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (bindings.length === 0 && query.includes("CREATE TABLE")) {
        db.exec(query);
        return { toArray: () => [], one: () => undefined, rowsWritten: 0 };
      }
      const stmt = db.query(query);
      const trimmed = query.trimStart().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(...(bindings as never[]));
        return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
      }
      const res = stmt.run(...(bindings as never[]));
      return { toArray: () => [], one: () => undefined, rowsWritten: res.changes };
    },
  } as unknown as SqlStorage;
  const store = new ProactiveStore(sql);
  store.migrate();
  return store;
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

const defaultSettings = (patch: Partial<TiboProactiveSettings> = {}): TiboProactiveSettings => ({
  enabled: true,
  morningPlan: true,
  morningTime: "08:00",
  deadlineNudges: true,
  habitCheck: true,
  eveningTime: "20:00",
  ...patch,
});

describe("proactive bucket matching across time zones and DST", () => {
  test("matches whole-hour, half-hour, and quarter-hour time zones once per 24h day at their local slot times", () => {
    const dayBase = Date.parse("2026-12-20T00:00:00.000Z");
    const active = dayBase;
    const users: ProactiveUserRegistration[] = [
      {
        userId: "u-utc",
        timeZone: "UTC",
        morningTime: "08:00",
        deadlineTime: TIBO_DEADLINE_NUDGE_TIME,
        eveningTime: "20:00",
        lastActiveAt: active,
      },
      {
        userId: "u-kolkata",
        timeZone: "Asia/Kolkata", // UTC+5:30
        morningTime: "08:00", // 02:30Z
        deadlineTime: TIBO_DEADLINE_NUDGE_TIME, // 09:30Z
        eveningTime: "20:30", // 15:00Z
        lastActiveAt: active,
      },
      {
        userId: "u-honolulu",
        timeZone: "Pacific/Honolulu", // UTC-10:00 (20:00 local Dec 19 = 06:00Z Dec 20)
        morningTime: "08:00", // 18:00Z
        deadlineTime: null,
        eveningTime: "20:00", // 06:00Z (day 2026-12-19)
        lastActiveAt: active,
      },
      {
        userId: "u-kathmandu",
        timeZone: "Asia/Kathmandu", // UTC+5:45 (08:00 local = 02:15Z -> falls in 02:30Z bucket)
        morningTime: "08:00",
        deadlineTime: null,
        eveningTime: null,
        lastActiveAt: active,
      },
    ];

    const fired = new Map<string, { bucket: string; kind: string; day: string; at: number }[]>();
    for (let i = 0; i < 48; i++) {
      const bucket = tickBucketAt(dayBase + i * BUCKET_MS);
      for (const user of users) {
        for (const slot of dueSlotsForUser(user, bucket)) {
          const list = fired.get(user.userId) ?? [];
          list.push({ bucket: bucket.key, kind: slot.kind, day: slot.day, at: slot.at });
          fired.set(user.userId, list);
        }
      }
    }

    expect(fired.get("u-utc")).toEqual([
      {
        bucket: "2026-12-20T08:00Z",
        kind: "morning_plan",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T08:00:00Z"),
      },
      {
        bucket: "2026-12-20T15:00Z",
        kind: "deadline_nudge",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T15:00:00Z"),
      },
      {
        bucket: "2026-12-20T20:00Z",
        kind: "habit_check",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T20:00:00Z"),
      },
    ]);

    expect(fired.get("u-kolkata")).toEqual([
      {
        bucket: "2026-12-20T02:30Z",
        kind: "morning_plan",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T02:30:00Z"),
      },
      {
        bucket: "2026-12-20T09:30Z",
        kind: "deadline_nudge",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T09:30:00Z"),
      },
      {
        bucket: "2026-12-20T15:00Z",
        kind: "habit_check",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T15:00:00Z"),
      },
    ]);

    expect(fired.get("u-honolulu")).toEqual([
      {
        bucket: "2026-12-20T06:00Z",
        kind: "habit_check",
        day: "2026-12-19",
        at: Date.parse("2026-12-20T06:00:00Z"),
      },
      {
        bucket: "2026-12-20T18:00Z",
        kind: "morning_plan",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T18:00:00Z"),
      },
    ]);

    expect(fired.get("u-kathmandu")).toEqual([
      {
        bucket: "2026-12-20T02:30Z",
        kind: "morning_plan",
        day: "2026-12-20",
        at: Date.parse("2026-12-20T02:15:00Z"),
      },
    ]);
  });

  test("preserves local slot times across DST spring-forward, fall-back, and half-hour DST zones", () => {
    // America/New_York springs forward on 2026-03-08 (EST UTC-5 -> EDT UTC-4).
    const nyUser = (lastActiveAt: number): ProactiveUserRegistration => ({
      userId: "u-ny",
      timeZone: "America/New_York",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt,
    });

    // Day before spring forward: 08:00 EST = 13:00Z
    const preSpring = Date.parse("2026-03-07T13:00:00Z");
    expect(dueSlotsForUser(nyUser(preSpring), tickBucketAt(preSpring))).toEqual([
      { userId: "u-ny", kind: "morning_plan", day: "2026-03-07", at: preSpring },
    ]);
    expect(dueSlotsForUser(nyUser(preSpring), tickBucketAt(Date.parse("2026-03-07T12:00:00Z")))).toEqual([]);

    // Day of spring forward: 08:00 EDT = 12:00Z (NOT 13:00Z)
    const springDay = Date.parse("2026-03-08T12:00:00Z");
    expect(dueSlotsForUser(nyUser(springDay), tickBucketAt(springDay))).toEqual([
      { userId: "u-ny", kind: "morning_plan", day: "2026-03-08", at: springDay },
    ]);
    expect(dueSlotsForUser(nyUser(springDay), tickBucketAt(Date.parse("2026-03-08T13:00:00Z")))).toEqual([]);

    // America/New_York falls back on 2026-11-01 (EDT UTC-4 -> EST UTC-5).
    const preFall = Date.parse("2026-10-31T12:00:00Z");
    expect(dueSlotsForUser(nyUser(preFall), tickBucketAt(preFall))).toEqual([
      { userId: "u-ny", kind: "morning_plan", day: "2026-10-31", at: preFall },
    ]);
    const fallDay = Date.parse("2026-11-01T13:00:00Z");
    expect(dueSlotsForUser(nyUser(fallDay), tickBucketAt(fallDay))).toEqual([
      { userId: "u-ny", kind: "morning_plan", day: "2026-11-01", at: fallDay },
    ]);
    expect(dueSlotsForUser(nyUser(fallDay), tickBucketAt(Date.parse("2026-11-01T12:00:00Z")))).toEqual([]);

    // Australia/Adelaide has half-hour offset AND DST (ACDT UTC+10:30 in Dec, ACST UTC+9:30 in Jun).
    const adelaide = (lastActiveAt: number): ProactiveUserRegistration => ({
      userId: "u-adl",
      timeZone: "Australia/Adelaide",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt,
    });
    const summerSlot = Date.parse("2026-12-19T21:30:00Z"); // 2026-12-20 08:00 ACDT
    expect(dueSlotsForUser(adelaide(summerSlot), tickBucketAt(summerSlot))).toEqual([
      { userId: "u-adl", kind: "morning_plan", day: "2026-12-20", at: summerSlot },
    ]);
    const winterSlot = Date.parse("2026-06-19T22:30:00Z"); // 2026-06-20 08:00 ACST
    expect(dueSlotsForUser(adelaide(winterSlot), tickBucketAt(winterSlot))).toEqual([
      { userId: "u-adl", kind: "morning_plan", day: "2026-06-20", at: winterSlot },
    ]);
    expect(dueSlotsForUser(adelaide(winterSlot), tickBucketAt(Date.parse("2026-06-19T21:30:00Z")))).toEqual([]);
  });
});

describe("dormant users, registration, and scheduled sweep", () => {
  test("dormant users are never counted as due or enqueued, and do not wake Neon off maintenance boundaries", async () => {
    const store = makeSchedulerStore();
    const tickMs = Date.parse("2026-12-20T02:30:00Z"); // 08:00 Asia/Kolkata, non-6h tick
    store.registerProactiveUser(
      {
        userId: "u-dormant",
        timeZone: "Asia/Kolkata",
        morningTime: "08:00",
        deadlineTime: TIBO_DEADLINE_NUDGE_TIME,
        eveningTime: "20:00",
        lastActiveAt: tickMs - DORMANT_MS - 1,
      },
      tickMs - DORMANT_MS - 1,
    );

    let domainCalls = 0;
    const forbiddenDomain = new Proxy({} as DomainBinding, {
      get() {
        domainCalls++;
        throw new Error("DomainWorker must not be called for dormant users off maintenance boundary");
      },
    });
    const enqueued: JobEnvelope[] = [];
    const logs = makeLogCollector();

    const res = await runScheduledSweep(tickMs, {
      scheduler: store,
      domain: forbiddenDomain,
      enqueueBatch: async (jobs) => {
        enqueued.push(...jobs);
      },
      now: () => tickMs + 5,
      logSink: logs.sink,
    });

    expect(res).toEqual({ bucket: "2026-12-20T02:30Z", neonWoke: false, enqueued: 0 });
    expect(domainCalls).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("enqueues one proactive.checkin per due active user in a bucket and deduplicates repeat ticks", async () => {
    const store = makeSchedulerStore();
    const tickMs = Date.parse("2026-12-20T02:30:00Z"); // 08:00 Asia/Kolkata, non-6h tick

    store.registerProactiveUser({
      userId: "u-active-1",
      timeZone: "Asia/Kolkata",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: tickMs - 60_000,
    });
    store.registerProactiveUser({
      userId: "u-active-2",
      timeZone: "Asia/Kolkata",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: tickMs - DORMANT_MS, // exact 7d boundary is still active
    });
    store.registerProactiveUser({
      userId: "u-dormant",
      timeZone: "Asia/Kolkata",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: tickMs - DORMANT_MS - 1,
    });
    store.registerProactiveUser({
      userId: "u-other-tz",
      timeZone: "UTC",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: tickMs - 60_000,
    });

    const enqueued: JobEnvelope[] = [];
    const logs = makeLogCollector();
    const domain = {} as DomainBinding;

    const first = await runScheduledSweep(tickMs, {
      scheduler: store,
      domain,
      enqueueBatch: async (jobs) => {
        enqueued.push(...jobs);
      },
      now: () => tickMs + 10,
      logSink: logs.sink,
    });

    expect(first.neonWoke).toBe(true);
    expect(first.enqueued).toBe(2);
    expect(enqueued).toHaveLength(2);
    expect(
      enqueued.map((j) => ({ type: j.type, userId: j.userId, payload: j.payload, key: j.idempotencyKey })),
    ).toEqual([
      {
        type: "proactive.checkin",
        userId: "u-active-1",
        payload: { kind: "morning_plan", day: "2026-12-20", at: tickMs },
        key: "proactive.checkin:u-active-1:morning_plan:2026-12-20",
      },
      {
        type: "proactive.checkin",
        userId: "u-active-2",
        payload: { kind: "morning_plan", day: "2026-12-20", at: tickMs },
        key: "proactive.checkin:u-active-2:morning_plan:2026-12-20",
      },
    ]);

    // Repeat cron delivery in the same 30-min bucket does not re-enqueue or wake Neon.
    const second = await runScheduledSweep(tickMs + 5_000, {
      scheduler: store,
      domain,
      enqueueBatch: async (jobs) => {
        enqueued.push(...jobs);
      },
      now: () => tickMs + 5_010,
      logSink: logs.sink,
    });
    expect(second).toEqual({ bucket: "2026-12-20T02:30Z", neonWoke: false, enqueued: 0 });
    expect(enqueued).toHaveLength(2);
  });

  test("maintenance tick verifies stale users via Neon last_active_at: refreshes active web users and evicts dormant ones", async () => {
    const store = makeSchedulerStore();
    const boundaryMs = Date.parse("2026-12-20T06:00:00Z");

    store.registerProactiveUser({
      userId: "u-web-active",
      timeZone: "UTC",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: boundaryMs - DORMANT_MS - 3600_000,
    });
    store.registerProactiveUser({
      userId: "u-truly-dormant",
      timeZone: "UTC",
      morningTime: "08:00",
      deadlineTime: null,
      eveningTime: null,
      lastActiveAt: boundaryMs - DORMANT_MS - 3600_000,
    });

    const refreshedAt = boundaryMs - 2 * 60 * 60_000;
    const domain = {
      maintenanceSweep: async () => ({ sessionsCompleted: 0, askPruned: 0 }),
      pendingTiboEvents: async () => ({ events: [] }),
      relaySweep: async () => ({ relays: [] }),
      pendingWipes: async () => ({ userIds: [] }),
      tiboLastActiveBatch: async (userIds: readonly string[]) => {
        expect([...userIds].sort()).toEqual(["u-truly-dormant", "u-web-active"]);
        return {
          lastActiveByUser: {
            "u-web-active": refreshedAt,
            "u-truly-dormant": boundaryMs - DORMANT_MS - 86_400_000,
          },
        };
      },
    } as unknown as DomainBinding;

    const res = await runScheduledSweep(boundaryMs, {
      scheduler: store,
      domain,
      enqueueBatch: async () => {},
      now: () => boundaryMs + 10,
      logSink: makeLogCollector().sink,
    });

    expect(res.neonWoke).toBe(true);
    expect(store.getProactiveUser("u-web-active")?.lastActiveAt).toBe(refreshedAt);
    expect(store.getProactiveUser("u-truly-dormant")).toBeNull();
  });

  test("tibo.events settings_changed registers opted-in active users and unregisters on opt-out or dormancy", async () => {
    const store = makeSchedulerStore();
    const nowMs = Date.parse("2026-12-20T10:00:00Z");
    const registry = createDefaultJobRegistry();

    let currentContext: TiboProactiveContext = {
      firstName: "Sam",
      timeZone: "Asia/Kolkata",
      model: modelForFamily(null),
      lastActiveAt: nowMs - 3600_000,
      proactive: defaultSettings({ morningTime: "07:30", eveningTime: "21:00" }),
    };

    const domain = {
      tiboProactive: async () => currentContext,
      tiboEventsDone: async () => ({ ok: true as const }),
    } as unknown as DomainBinding;

    const deliverCalls: TiboProactiveContext[] = [];
    const getTiboAgent = async (): Promise<TiboJobTarget> => ({
      deliverEvents: async (_events, ctx) => {
        if (ctx) deliverCalls.push(ctx);
        return { ok: true as const };
      },
      relaySync: async () => ({ ok: true }),
      wipe: async () => {},
      proactiveCheckIn: async () => ({ status: "done" }),
    });

    const runSettingsEvent = async (eventId: string) => {
      const msg = makeMessage(
        createJobEnvelope({
          type: "tibo.events",
          userId: "u1",
          payload: {
            events: [
              { id: eventId, userId: "u1", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T09:00:00Z" },
            ],
          },
          idempotencyKey: `tibo.events:u1:${eventId}`,
          enqueuedAt: nowMs - 1000,
        }),
      );
      await dispatchJobBatch(
        { queue: "jobs", messages: [msg] },
        {
          registry,
          enqueue: async () => {},
          getTiboAgent,
          domain,
          scheduler: store,
          logSink: makeLogCollector().sink,
          now: () => nowMs,
        },
      );
      expect(msg.acked).toBe(true);
    };

    // 1. Active, opted-in user gets registered with slot times from tibo-constants.
    await runSettingsEvent("e1");
    expect(store.getProactiveUser("u1")).toEqual({
      userId: "u1",
      timeZone: "Asia/Kolkata",
      morningTime: "07:30",
      deadlineTime: TIBO_DEADLINE_NUDGE_TIME,
      eveningTime: "21:00",
      lastActiveAt: nowMs - 3600_000,
    });
    expect(deliverCalls).toHaveLength(1);

    // 2. Opting out unregisters the user.
    currentContext = { ...currentContext, proactive: defaultSettings({ enabled: false }) };
    await runSettingsEvent("e2");
    expect(store.getProactiveUser("u1")).toBeNull();

    // 3. Re-enabling while dormant does not register the user.
    currentContext = {
      ...currentContext,
      proactive: defaultSettings(),
      lastActiveAt: nowMs - DORMANT_MS - 1,
    };
    await runSettingsEvent("e3");
    expect(store.getProactiveUser("u1")).toBeNull();

    expect(
      proactiveRegistrationOf({
        userId: "u1",
        timeZone: "UTC",
        settings: defaultSettings({ morningPlan: false, deadlineNudges: false, habitCheck: false }),
        lastActiveAt: nowMs,
        nowMs,
      }),
    ).toEqual({ action: "unregister", reason: "opt_out" });
  });
});

describe("proactive.checkin handler caps and duplicate delivery", () => {
  test("enforces cap of 3 proactive check-ins per day per user across separate dispatch calls", async () => {
    const store = makeSchedulerStore();
    const registry = createDefaultJobRegistry();
    expect(registry.get("proactive.checkin")?.maxPerUserPerDay).toBe(PROACTIVE_CHECKIN_DAILY_CAP);
    expect(PROACTIVE_CHECKIN_DAILY_CAP).toBe(3);

    const ran: string[] = [];
    const getTiboAgent = async (): Promise<TiboJobTarget> => ({
      deliverEvents: async () => ({ ok: true as const }),
      relaySync: async () => ({ ok: true }),
      wipe: async () => {},
      proactiveCheckIn: async (input) => {
        ran.push(`${input.kind}:${input.day}:${input.at}`);
        return { status: "done", aiCalls: 1 };
      },
    });

    const dayBase = Date.parse("2026-12-20T08:00:00Z");
    const logs = makeLogCollector();

    const dispatchOne = async (kind: "morning_plan" | "deadline_nudge" | "habit_check", suffix: string, at: number) => {
      const msg = makeMessage(
        createJobEnvelope({
          type: "proactive.checkin",
          userId: "u1",
          payload: { kind, day: "2026-12-20", at },
          idempotencyKey: `proactive.checkin:u1:${kind}:2026-12-20:${suffix}`,
          enqueuedAt: at,
        }),
      );
      const { capStore, idempotencyStore } = createSchedulerDispatchStores(store);
      const res = await dispatchJobBatch(
        { queue: "jobs", messages: [msg] },
        {
          registry,
          enqueue: async () => {},
          getTiboAgent,
          capStore,
          idempotencyStore,
          logSink: logs.sink,
          now: () => at + 1000,
        },
      );
      expect(msg.acked).toBe(true);
      return res.results[0]!;
    };

    expect((await dispatchOne("morning_plan", "1", dayBase)).outcome).toBe("done");
    expect((await dispatchOne("deadline_nudge", "2", dayBase + 7 * 3600_000)).outcome).toBe("done");
    expect((await dispatchOne("habit_check", "3", dayBase + 12 * 3600_000)).outcome).toBe("done");

    // 4th check-in on the same day is blocked by the daily cap of 3.
    const fourth = await dispatchOne("habit_check", "4", dayBase + 13 * 3600_000);
    expect(fourth.outcome).toBe("skipped");
    expect(ran).toHaveLength(3);
    expect(logs.entries.at(-1)?.entry).toMatchObject({
      event: "bg.job",
      type: "proactive.checkin",
      outcome: "skipped",
      reason: "daily_cap",
    });
  });

  test("duplicate delivery runs only one check-in via both scheduler idempotency and proactive_log claim", async () => {
    const schedulerStore = makeSchedulerStore();
    const proactiveStore = makeProactiveStore();
    const registry = createDefaultJobRegistry();

    let executedCheckIns = 0;
    const getTiboAgent = async (): Promise<TiboJobTarget> => ({
      deliverEvents: async () => ({ ok: true as const }),
      relaySync: async () => ({ ok: true }),
      wipe: async () => {},
      proactiveCheckIn: async (input) => {
        const claimId = `${input.kind}:${input.day}`;
        if (!proactiveStore.claim(claimId, input.kind, input.day, input.at)) {
          return { status: "skipped", reason: "duplicate" };
        }
        executedCheckIns += 1;
        proactiveStore.finish(claimId, "sent", `turn-${executedCheckIns}`);
        return { status: "done", aiCalls: 1 };
      },
    });

    const at = Date.parse("2026-12-20T08:00:00Z");
    const job = createJobEnvelope({
      type: "proactive.checkin",
      userId: "u1",
      payload: { kind: "morning_plan", day: "2026-12-20", at },
      idempotencyKey: proactiveCheckInIdempotencyKey("u1", "morning_plan", "2026-12-20"),
      enqueuedAt: at,
    });
    const logs = makeLogCollector();

    // 1. First delivery runs the check-in once.
    const m1 = makeMessage(job, 1);
    const s1 = createSchedulerDispatchStores(schedulerStore);
    const r1 = await dispatchJobBatch(
      { queue: "jobs", messages: [m1] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent,
        capStore: s1.capStore,
        idempotencyStore: s1.idempotencyStore,
        logSink: logs.sink,
        now: () => at + 500,
      },
    );
    expect(r1.results[0]?.outcome).toBe("done");
    expect(executedCheckIns).toBe(1);

    // 2. Duplicate queue redelivery with same idempotencyKey is skipped by JobScheduler store.
    const m2 = makeMessage(job, 2);
    const s2 = createSchedulerDispatchStores(schedulerStore);
    const r2 = await dispatchJobBatch(
      { queue: "jobs", messages: [m2] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent,
        capStore: s2.capStore,
        idempotencyStore: s2.idempotencyStore,
        logSink: logs.sink,
        now: () => at + 1500,
      },
    );
    expect(r2.results[0]?.outcome).toBe("skipped");
    expect(executedCheckIns).toBe(1);

    // 3. Even a second job with a different idempotencyKey for the same kind+day is stopped by proactive_log.claim.
    const m3 = makeMessage({ ...job, id: crypto.randomUUID(), idempotencyKey: `${job.idempotencyKey}:alt` }, 1);
    const s3 = createSchedulerDispatchStores(schedulerStore);
    const r3 = await dispatchJobBatch(
      { queue: "jobs", messages: [m3] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent,
        capStore: s3.capStore,
        idempotencyStore: s3.idempotencyStore,
        logSink: logs.sink,
        now: () => at + 2500,
      },
    );
    expect(r3.results[0]?.outcome).toBe("skipped");
    expect(executedCheckIns).toBe(1);
    expect(proactiveStore.sentOn("2026-12-20")).toBe(1);
  });
});
