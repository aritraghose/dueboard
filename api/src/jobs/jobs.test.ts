import { describe, expect, test } from "bun:test";
import type { DomainBinding } from "../domain-client.ts";
import {
  createMemoryDailyCapStore,
  createMemoryIdempotencyStore,
  dispatchJobBatch,
  handleDlqBatch,
  interleaveByUser,
  MAX_JOB_RETRIES,
  type QueueMessageLike,
  RETRY_BACKOFF_SECONDS,
  retryDelayForAttempt,
} from "./dispatch.ts";
import { type BgLogEntry, type BgLogSink, logBgSweep } from "./log.ts";
import { createJobRegistry } from "./registry.ts";
import { createJobEnvelope, type JobEnvelope, type JobHandler, parseJobEnvelope } from "./types.ts";

interface RecordedMessage<T = unknown> extends QueueMessageLike<T> {
  acked: boolean;
  retried: { called: boolean; delaySeconds?: number };
}

function makeMessage<T>(body: T, attempts = 1, id = crypto.randomUUID()): RecordedMessage<T> {
  const msg: RecordedMessage<T> = {
    id,
    body,
    attempts,
    acked: false,
    retried: { called: false },
    ack() {
      msg.acked = true;
    },
    retry(options) {
      msg.retried = {
        called: true,
        ...(options?.delaySeconds !== undefined ? { delaySeconds: options.delaySeconds } : {}),
      };
    },
  };
  return msg;
}

function makeLogCollector() {
  const entries: { level: "log" | "error"; entry: BgLogEntry }[] = [];
  const sink: BgLogSink = (level, line) => {
    entries.push({ level, entry: JSON.parse(line) as BgLogEntry });
  };
  return { entries, sink };
}

const noopAgent = async () => ({
  deliverEvents: async () => ({ ok: true as const }),
  relaySync: async () => ({ ok: true }),
  wipe: async () => ({ ok: true }),
  proactiveCheckIn: async () => ({ status: "done" as const }),
});

describe("job payload validation", () => {
  test("accepts valid envelopes for every job type", () => {
    const valid: JobEnvelope[] = [
      createJobEnvelope({
        type: "tibo.wipe",
        userId: "u1",
        payload: { userId: "u1" },
        idempotencyKey: "wipe:u1",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "relay.sync",
        userId: "u2",
        payload: { relayId: "r1", userId: "u2" },
        idempotencyKey: "relay:r1:u2",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "tibo.events",
        userId: "u3",
        payload: {
          events: [
            { id: "e1", userId: "u3", kind: "settings_changed", payload: {}, createdAt: "2026-12-20T00:00:00.000Z" },
          ],
        },
        idempotencyKey: "events:u3:e1",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "proactive.checkin",
        userId: "u4",
        payload: { kind: "morning_plan", day: "2026-12-20", at: 1_700_000_000_000 },
        idempotencyKey: "proactive:u4:morning_plan:2026-12-20",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "glance.refresh",
        userId: "u5",
        payload: { window: "2026-12-20T06:00Z" },
        idempotencyKey: "glance:u5:2026-12-20T06:00Z",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "memory.run",
        userId: "u6",
        payload: { trigger: "idle" },
        idempotencyKey: "mem:u6:1",
        enqueuedAt: 1000,
      }),
      createJobEnvelope({
        type: "memory.migrate",
        userId: "u7",
        payload: { targetModel: "gemini-embedding-2" },
        idempotencyKey: "mig:u7:1",
        enqueuedAt: 1000,
      }),
    ];

    for (const job of valid) {
      const parsed = parseJobEnvelope(job);
      expect(parsed.ok).toBe(true);
    }
  });

  test("rejects unknown job types, bad payloads, and extra fields", () => {
    expect(parseJobEnvelope(null).ok).toBe(false);
    expect(
      parseJobEnvelope({ id: "1", type: "unknown.job", userId: "u1", payload: {}, idempotencyKey: "k", enqueuedAt: 1 })
        .ok,
    ).toBe(false);
    expect(
      parseJobEnvelope({
        id: "1",
        type: "tibo.wipe",
        userId: "u1",
        payload: { userId: "" },
        idempotencyKey: "k",
        enqueuedAt: 1,
      }).ok,
    ).toBe(false);
    expect(
      parseJobEnvelope({
        id: "1",
        type: "tibo.wipe",
        userId: "u1",
        payload: { userId: "u1", unexpected: true },
        idempotencyKey: "k",
        enqueuedAt: 1,
      }).ok,
    ).toBe(false);
    expect(
      parseJobEnvelope({
        id: "1",
        type: "tibo.events",
        userId: "u1",
        payload: { events: [] },
        idempotencyKey: "k",
        enqueuedAt: 1,
      }).ok,
    ).toBe(false);
    expect(
      parseJobEnvelope({
        id: "1",
        type: "proactive.checkin",
        userId: "u1",
        payload: { kind: "morning_plan", day: "not-a-date", at: 1000 },
        idempotencyKey: "k",
        enqueuedAt: 1,
      }).ok,
    ).toBe(false);
  });

  test("acks invalid queue messages immediately and emits an error bg.job log", async () => {
    const logs = makeLogCollector();
    const msg = makeMessage({
      id: "bad-1",
      type: "tibo.wipe",
      userId: "u1",
      payload: {},
      idempotencyKey: "k",
      enqueuedAt: 1,
    });
    const registry = createJobRegistry();

    const res = await dispatchJobBatch(
      { queue: "jobs", messages: [msg] },
      { registry, enqueue: async () => {}, getTiboAgent: noopAgent, logSink: logs.sink, now: () => 5000 },
    );

    expect(msg.acked).toBe(true);
    expect(msg.retried.called).toBe(false);
    expect(res.results[0]?.outcome).toBe("invalid");
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]?.level).toBe("error");
    expect(logs.entries[0]?.entry).toMatchObject({
      event: "bg.job",
      jobId: "bad-1",
      type: "tibo.wipe",
      userId: "u1",
      outcome: "invalid",
    });
  });
});

describe("backoff and DLQ cutoff", () => {
  test("computes 60s / 300s / 1200s retry backoff across attempts", () => {
    expect(RETRY_BACKOFF_SECONDS).toEqual([60, 300, 1200]);
    expect(MAX_JOB_RETRIES).toBe(5);
    expect(retryDelayForAttempt(1)).toBe(60);
    expect(retryDelayForAttempt(2)).toBe(300);
    expect(retryDelayForAttempt(3)).toBe(1200);
    expect(retryDelayForAttempt(4)).toBe(1200);
    expect(retryDelayForAttempt(5)).toBe(1200);
    expect(retryDelayForAttempt(1, 15)).toBe(15);
    expect(retryDelayForAttempt(1, 999_999)).toBe(86_400);
  });

  test("retries transient failures with backoff up to maxRetries=5, then cuts off to DLQ", async () => {
    const logs = makeLogCollector();
    const failing: JobHandler<"tibo.wipe"> = {
      type: "tibo.wipe",
      touchesNeon: true,
      maxPerUserPerDay: 100,
      run: async () => {
        throw new Error("transient boom");
      },
    };
    const registry = createJobRegistry([failing]);
    const job = createJobEnvelope({
      id: "job-retry-1",
      type: "tibo.wipe",
      userId: "u1",
      payload: { userId: "u1" },
      idempotencyKey: "wipe:u1",
      enqueuedAt: 1000,
    });

    const expectedDelays = [60, 300, 1200, 1200, 1200];
    for (let attempt = 1; attempt <= MAX_JOB_RETRIES; attempt++) {
      const msg = makeMessage(job, attempt);
      const res = await dispatchJobBatch(
        { queue: "jobs", messages: [msg] },
        { registry, enqueue: async () => {}, getTiboAgent: noopAgent, logSink: logs.sink, now: () => 2000 },
      );
      expect(msg.acked).toBe(false);
      expect(msg.retried).toEqual({ called: true, delaySeconds: expectedDelays[attempt - 1] });
      expect(res.results[0]?.action).toBe("retry");
      expect(res.results[0]?.delaySeconds).toBe(expectedDelays[attempt - 1]);
    }

    // Attempt 6 (> maxRetries=5): routes to DLQ immediately (retry() with no delaySeconds).
    const finalMsg = makeMessage(job, MAX_JOB_RETRIES + 1);
    const finalRes = await dispatchJobBatch(
      { queue: "jobs", messages: [finalMsg] },
      { registry, enqueue: async () => {}, getTiboAgent: noopAgent, logSink: logs.sink, now: () => 3000 },
    );
    expect(finalMsg.acked).toBe(false);
    expect(finalMsg.retried).toEqual({ called: true });
    expect(finalRes.results[0]?.action).toBe("dlq");
    expect(finalRes.results[0]?.outcome).toBe("dlq");

    const dlqEntry = logs.entries.at(-1);
    expect(dlqEntry?.level).toBe("error");
    expect(dlqEntry?.entry).toMatchObject({
      event: "bg.job",
      jobId: "job-retry-1",
      outcome: "dlq",
      attempt: 6,
      error: "transient boom",
    });

    // DLQ consumer logs bg.dlq error and acks the message.
    const dlqLogs = makeLogCollector();
    const dlqMsg = makeMessage(job, 6);
    handleDlqBatch({ queue: "jobs-dlq", messages: [dlqMsg] }, dlqLogs.sink);
    expect(dlqMsg.acked).toBe(true);
    expect(dlqLogs.entries).toHaveLength(1);
    expect(dlqLogs.entries[0]?.level).toBe("error");
    expect(dlqLogs.entries[0]?.entry).toEqual({
      event: "bg.dlq",
      jobId: "job-retry-1",
      type: "tibo.wipe",
      userId: "u1",
      attempts: 6,
      idempotencyKey: "wipe:u1",
      error: "dead_lettered",
    });
  });
});

describe("idempotent re-delivery, fairness, caps, and Neon guard", () => {
  test("skips re-delivered messages with the same idempotencyKey after completion", async () => {
    let calls = 0;
    const handler: JobHandler<"tibo.wipe"> = {
      type: "tibo.wipe",
      touchesNeon: true,
      maxPerUserPerDay: 100,
      run: async () => {
        calls++;
        return { status: "done" };
      },
    };
    const registry = createJobRegistry([handler]);
    const idempotencyStore = createMemoryIdempotencyStore();
    const logs = makeLogCollector();
    const job = createJobEnvelope({
      id: "j-idem-1",
      type: "tibo.wipe",
      userId: "u1",
      payload: { userId: "u1" },
      idempotencyKey: "wipe:u1",
      enqueuedAt: 1000,
    });

    // First delivery + duplicate inside the same batch
    const m1 = makeMessage(job, 1);
    const m2 = makeMessage({ ...job, id: "j-idem-2" }, 1);
    await dispatchJobBatch(
      { queue: "jobs", messages: [m1, m2] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent: noopAgent,
        idempotencyStore,
        logSink: logs.sink,
        now: () => 2000,
      },
    );

    // Later redelivery in a second batch
    const m3 = makeMessage(job, 2);
    await dispatchJobBatch(
      { queue: "jobs", messages: [m3] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent: noopAgent,
        idempotencyStore,
        logSink: logs.sink,
        now: () => 3000,
      },
    );

    expect(calls).toBe(1);
    expect(m1.acked).toBe(true);
    expect(m2.acked).toBe(true);
    expect(m3.acked).toBe(true);
    expect(logs.entries.map((l) => (l.entry.event === "bg.job" ? l.entry.outcome : null))).toEqual([
      "done",
      "skipped",
      "skipped",
    ]);
  });

  test("interleaves batches fairly across users", async () => {
    const input = [
      { id: "a1", user: "alice" },
      { id: "a2", user: "alice" },
      { id: "a3", user: "alice" },
      { id: "b1", user: "bob" },
      { id: "b2", user: "bob" },
      { id: "c1", user: "carol" },
    ];
    expect(interleaveByUser(input, (x) => x.user).map((x) => x.id)).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
  });

  test("enforces per-user daily caps", async () => {
    let runs = 0;
    const handler: JobHandler<"glance.refresh"> = {
      type: "glance.refresh",
      touchesNeon: true,
      maxPerUserPerDay: 2,
      run: async () => {
        runs++;
        return { status: "done" };
      },
    };
    const registry = createJobRegistry([handler]);
    const capStore = createMemoryDailyCapStore();
    const logs = makeLogCollector();

    const messages = [1, 2, 3].map((n) =>
      makeMessage(
        createJobEnvelope({
          type: "glance.refresh",
          userId: "u1",
          payload: { window: `2026-12-20T0${n}:00Z` },
          idempotencyKey: `glance:u1:${n}`,
          enqueuedAt: 1000,
        }),
      ),
    );

    await dispatchJobBatch(
      { queue: "jobs", messages },
      { registry, enqueue: async () => {}, getTiboAgent: noopAgent, capStore, logSink: logs.sink, now: () => 5000 },
    );

    expect(runs).toBe(2);
    expect(messages.every((m) => m.acked)).toBe(true);
    const thirdLog = logs.entries[2]?.entry;
    expect(thirdLog).toMatchObject({ event: "bg.job", outcome: "skipped", reason: "daily_cap" });
  });

  test("withholds DomainWorker binding from touchesNeon: false handlers", async () => {
    let observedDomain: unknown = "unset";
    const handler: JobHandler<"memory.run"> = {
      type: "memory.run",
      touchesNeon: false,
      maxPerUserPerDay: 40,
      run: async (_job, ctx) => {
        observedDomain = ctx.domain;
        return { status: "done" };
      },
    };
    const registry = createJobRegistry([handler]);
    const fakeDomain = {} as DomainBinding;
    const msg = makeMessage(
      createJobEnvelope({
        type: "memory.run",
        userId: "u1",
        payload: { trigger: "idle" },
        idempotencyKey: "mem:u1:1",
        enqueuedAt: 1000,
      }),
    );

    await dispatchJobBatch(
      { queue: "jobs", messages: [msg] },
      {
        registry,
        enqueue: async () => {},
        getTiboAgent: noopAgent,
        domain: fakeDomain,
        logSink: makeLogCollector().sink,
      },
    );

    expect(observedDomain).toBeUndefined();
    expect(msg.acked).toBe(true);
  });

  test("re-enqueues follow-up slice on status: more and acks current message", async () => {
    const enqueued: { job: JobEnvelope; delaySeconds?: number }[] = [];
    const handler: JobHandler<"memory.migrate"> = {
      type: "memory.migrate",
      touchesNeon: false,
      maxPerUserPerDay: 100,
      run: async (job) => ({
        status: "more",
        delaySeconds: 10,
        nextPayload: { targetModel: job.payload.targetModel, cursor: "page-2" },
      }),
    };
    const registry = createJobRegistry([handler]);
    const msg = makeMessage(
      createJobEnvelope({
        type: "memory.migrate",
        userId: "u1",
        payload: { targetModel: "gemini-embedding-2" },
        idempotencyKey: "mig:u1:1",
        enqueuedAt: 1000,
      }),
    );

    await dispatchJobBatch(
      { queue: "jobs", messages: [msg] },
      {
        registry,
        enqueue: async (job, opts) => {
          enqueued.push({ job, delaySeconds: opts?.delaySeconds });
        },
        getTiboAgent: noopAgent,
        logSink: makeLogCollector().sink,
        now: () => 5000,
      },
    );

    expect(msg.acked).toBe(true);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.delaySeconds).toBe(10);
    expect(enqueued[0]?.job.payload).toEqual({ targetModel: "gemini-embedding-2", cursor: "page-2" });
  });

  test("emits bg.sweep structured JSON line", () => {
    const logs = makeLogCollector();
    logBgSweep({ neonWoke: false, enqueued: 0, durationMs: 4, bucket: "2026-12-20T06:30Z" }, logs.sink);
    expect(logs.entries).toEqual([
      {
        level: "log",
        entry: {
          event: "bg.sweep",
          neonWoke: false,
          enqueued: 0,
          durationMs: 4,
          bucket: "2026-12-20T06:30Z",
        },
      },
    ]);
  });

  test("registry rejects duplicate handler registrations", () => {
    const handler: JobHandler<"tibo.wipe"> = {
      type: "tibo.wipe",
      touchesNeon: true,
      maxPerUserPerDay: 10,
      run: async () => ({ status: "done" }),
    };
    const registry = createJobRegistry([handler]);
    expect(() => registry.register(handler)).toThrow(/Duplicate job handler/);
    expect(registry.has("tibo.wipe")).toBe(true);
    expect(registry.list()).toHaveLength(1);
  });
});
