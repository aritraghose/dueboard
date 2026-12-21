import type { DomainBinding, TiboEventJson } from "../domain-client.ts";
import { DORMANT_MS } from "../tibo/proactive-rules.ts";
import { type BgLogSink, consoleLogSink, logBgSweep } from "./log.ts";
import {
  type ClaimTickResult,
  type DueMemoryRun,
  memoryRunDailyIdempotencyKey,
  type ProactiveSchedulerRpc,
  proactiveCheckInIdempotencyKey,
} from "./scheduler-rules.ts";
import { createJobEnvelope, type JobEnvelope } from "./types.ts";

const LAST_ACTIVE_BATCH_MAX = 200;

export interface SchedulerRpc extends ProactiveSchedulerRpc {
  claimTick(scheduledTimeMs: number): ClaimTickResult | Promise<ClaimTickResult>;
  releaseMaintenance(bucketKey: string): void | Promise<void>;
  releaseProactive(bucketKey: string): void | Promise<void>;
  releaseMemory?(bucketKey: string, due?: readonly DueMemoryRun[]): void | Promise<void>;
}

export interface SweepDeps {
  readonly scheduler: SchedulerRpc;
  readonly domain: DomainBinding;
  readonly enqueueBatch: (jobs: readonly JobEnvelope[]) => Promise<void>;
  readonly now?: () => number;
  readonly logSink?: BgLogSink;
}

export interface SweepResult {
  readonly bucket: string;
  readonly neonWoke: boolean;
  readonly enqueued: number;
  readonly sessionsCompleted?: number;
  readonly askPruned?: number;
  readonly error?: string;
}

export async function runScheduledSweep(scheduledTimeMs: number, deps: SweepDeps): Promise<SweepResult> {
  const now = deps.now ?? (() => Date.now());
  const sink = deps.logSink ?? consoleLogSink;
  const startedAt = now();

  const plan = await deps.scheduler.claimTick(scheduledTimeMs);

  // Off the 6-hour maintenance boundaries (and with no due proactive users),
  // never call DomainWorker or wake Neon. Still enqueue any daily memory.run jobs (0 Neon).
  if (!plan.shouldWakeNeon) {
    if (plan.dueMemory.length === 0) {
      logBgSweep(
        {
          neonWoke: false,
          enqueued: 0,
          durationMs: Math.max(0, now() - startedAt),
          bucket: plan.bucket.key,
        },
        sink,
      );
      return {
        bucket: plan.bucket.key,
        neonWoke: false,
        enqueued: 0,
      };
    }

    const enqueuedAt = now();
    const memoryJobs: JobEnvelope[] = plan.dueMemory.map((due) =>
      createJobEnvelope({
        type: "memory.run",
        userId: due.userId,
        payload: { trigger: "daily" },
        idempotencyKey: memoryRunDailyIdempotencyKey(due.userId, due.day),
        enqueuedAt,
      }),
    );

    let enqueued = 0;
    let error: string | undefined;
    try {
      await deps.enqueueBatch(memoryJobs);
      enqueued = memoryJobs.length;
    } catch (err) {
      await deps.scheduler.releaseMemory?.(plan.bucket.key, plan.dueMemory);
      error = `enqueueBatch: ${errorText(err)}`;
    }

    logBgSweep(
      {
        neonWoke: false,
        enqueued,
        durationMs: Math.max(0, now() - startedAt),
        bucket: plan.bucket.key,
        ...(error ? { error } : {}),
      },
      sink,
    );
    return {
      bucket: plan.bucket.key,
      neonWoke: false,
      enqueued,
      ...(error ? { error } : {}),
    };
  }

  const jobs: JobEnvelope[] = [];
  const errors: string[] = [];
  let sessionsCompleted = 0;
  let askPruned = 0;

  if (plan.runMaintenance) {
    const staleIds = plan.staleProactiveUserIds;
    const [maintenanceRes, eventsRes, relaysRes, wipesRes, staleRes] = await Promise.allSettled([
      deps.domain.maintenanceSweep(),
      deps.domain.pendingTiboEvents(),
      deps.domain.relaySweep(),
      deps.domain.pendingWipes(),
      staleIds.length > 0 ? fetchLastActiveBatched(deps.domain, staleIds) : Promise.resolve(null),
    ]);

    const allFailed =
      maintenanceRes.status === "rejected" &&
      eventsRes.status === "rejected" &&
      relaysRes.status === "rejected" &&
      wipesRes.status === "rejected";

    if (allFailed) {
      await deps.scheduler.releaseMaintenance(plan.bucket.key);
    }

    if (maintenanceRes.status === "fulfilled") {
      sessionsCompleted = maintenanceRes.value.sessionsCompleted;
      askPruned = maintenanceRes.value.askPruned;
    } else {
      errors.push(`maintenanceSweep: ${errorText(maintenanceRes.reason)}`);
    }

    const enqueuedAt = now();

    if (eventsRes.status === "fulfilled") {
      const byUser = new Map<string, TiboEventJson[]>();
      for (const event of eventsRes.value.events) {
        const list = byUser.get(event.userId);
        if (list) list.push(event);
        else byUser.set(event.userId, [event]);
      }
      for (const [userId, userEvents] of byUser) {
        jobs.push(
          createJobEnvelope({
            type: "tibo.events",
            userId,
            payload: { events: userEvents },
            idempotencyKey: tiboEventsIdempotencyKey(userId, userEvents),
            enqueuedAt,
          }),
        );
      }
    } else {
      errors.push(`pendingTiboEvents: ${errorText(eventsRes.reason)}`);
    }

    if (relaysRes.status === "fulfilled") {
      for (const relay of relaysRes.value.relays) {
        const sides = [
          ...(relay.recipientSynced ? [] : [relay.toUserId]),
          ...(relay.senderSynced ? [] : [relay.fromUserId]),
        ];
        for (const userId of sides) {
          jobs.push(
            createJobEnvelope({
              type: "relay.sync",
              userId,
              payload: { relayId: relay.id, userId },
              idempotencyKey: `relay.sync:${plan.bucket.key}:${relay.id}:${userId}`,
              enqueuedAt,
            }),
          );
        }
      }
    } else {
      errors.push(`relaySweep: ${errorText(relaysRes.reason)}`);
    }

    if (wipesRes.status === "fulfilled") {
      for (const userId of wipesRes.value.userIds) {
        jobs.push(
          createJobEnvelope({
            type: "tibo.wipe",
            userId,
            payload: { userId },
            idempotencyKey: `tibo.wipe:${userId}`,
            enqueuedAt,
          }),
        );
      }
    } else {
      errors.push(`pendingWipes: ${errorText(wipesRes.reason)}`);
    }

    if (staleRes.status === "fulfilled" && staleRes.value !== null) {
      for (const userId of staleIds) {
        const lastActiveAt = staleRes.value[userId] ?? null;
        if (lastActiveAt !== null && plan.bucket.epochMs - lastActiveAt <= DORMANT_MS) {
          await deps.scheduler.touchProactiveUser(userId, lastActiveAt);
        } else {
          await deps.scheduler.unregisterProactiveUser(userId);
        }
      }
    } else if (staleRes.status === "rejected") {
      errors.push(`tiboLastActiveBatch: ${errorText(staleRes.reason)}`);
    }
  }

  if (plan.dueProactive.length > 0) {
    const enqueuedAt = now();
    for (const due of plan.dueProactive) {
      jobs.push(
        createJobEnvelope({
          type: "proactive.checkin",
          userId: due.userId,
          payload: { kind: due.kind, day: due.day, at: due.at },
          idempotencyKey: proactiveCheckInIdempotencyKey(due.userId, due.kind, due.day),
          enqueuedAt,
        }),
      );
    }
  }

  if (plan.dueMemory.length > 0) {
    const enqueuedAt = now();
    for (const due of plan.dueMemory) {
      jobs.push(
        createJobEnvelope({
          type: "memory.run",
          userId: due.userId,
          payload: { trigger: "daily" },
          idempotencyKey: memoryRunDailyIdempotencyKey(due.userId, due.day),
          enqueuedAt,
        }),
      );
    }
  }

  let enqueued = 0;
  if (jobs.length > 0) {
    try {
      await deps.enqueueBatch(jobs);
      enqueued = jobs.length;
    } catch (error) {
      if (plan.dueProactive.length > 0) {
        await deps.scheduler.releaseProactive(plan.bucket.key);
      }
      if (plan.dueMemory.length > 0) {
        await deps.scheduler.releaseMemory?.(plan.bucket.key, plan.dueMemory);
      }
      errors.push(`enqueueBatch: ${errorText(error)}`);
    }
  }

  const error = errors.length > 0 ? errors.join("; ") : undefined;
  logBgSweep(
    {
      neonWoke: true,
      enqueued,
      durationMs: Math.max(0, now() - startedAt),
      bucket: plan.bucket.key,
      sessionsCompleted,
      askPruned,
      ...(error ? { error } : {}),
    },
    sink,
  );

  return {
    bucket: plan.bucket.key,
    neonWoke: true,
    enqueued,
    sessionsCompleted,
    askPruned,
    ...(error ? { error } : {}),
  };
}

export function tiboEventsIdempotencyKey(userId: string, events: readonly TiboEventJson[]): string {
  const sortedIds = events.map((event) => event.id).sort();
  const raw = `tibo.events:${userId}:${sortedIds.join(",")}`;
  if (raw.length <= 256) return raw;
  return `tibo.events:${userId}:${sortedIds[0]}:${sortedIds.at(-1)}:${sortedIds.length}`.slice(0, 256);
}

async function fetchLastActiveBatched(
  domain: DomainBinding,
  userIds: readonly string[],
): Promise<Record<string, number | null>> {
  const result: Record<string, number | null> = {};
  for (let i = 0; i < userIds.length; i += LAST_ACTIVE_BATCH_MAX) {
    const slice = userIds.slice(i, i + LAST_ACTIVE_BATCH_MAX);
    const { lastActiveByUser } = await domain.tiboLastActiveBatch(slice);
    Object.assign(result, lastActiveByUser);
  }
  return result;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
