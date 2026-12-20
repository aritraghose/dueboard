import type { DomainBinding, TiboEventJson } from "../domain-client.ts";
import { type BgLogSink, consoleLogSink, logBgSweep } from "./log.ts";
import type { TickPlan } from "./scheduler-rules.ts";
import { createJobEnvelope, type JobEnvelope } from "./types.ts";

export interface SchedulerRpc {
  claimTick(scheduledTimeMs: number): TickPlan | Promise<TickPlan>;
  releaseMaintenance(bucketKey: string): void | Promise<void>;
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
  // return immediately without calling DomainWorker or waking Neon.
  if (!plan.shouldWakeNeon) {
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

  const jobs: JobEnvelope[] = [];
  const errors: string[] = [];
  let sessionsCompleted = 0;
  let askPruned = 0;

  if (plan.runMaintenance) {
    const [maintenanceRes, eventsRes, relaysRes, wipesRes] = await Promise.allSettled([
      deps.domain.maintenanceSweep(),
      deps.domain.pendingTiboEvents(),
      deps.domain.relaySweep(),
      deps.domain.pendingWipes(),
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
  }

  let enqueued = 0;
  if (jobs.length > 0) {
    try {
      await deps.enqueueBatch(jobs);
      enqueued = jobs.length;
    } catch (error) {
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
