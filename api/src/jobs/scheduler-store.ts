import { type DailyCapStore, type IdempotencyStore, utcDayOf } from "./dispatch.ts";
import { decideTick, type TickPlan, tickBucketAt } from "./scheduler-rules.ts";
import type { JobType } from "./types.ts";

export const DAILY_CAP_RETENTION_DAYS = 2;
export const COMPLETED_JOBS_RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scheduler_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS job_daily_caps (
  user_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (user_id, job_type, day)
);
CREATE INDEX IF NOT EXISTS job_daily_caps_day_idx ON job_daily_caps (day);
CREATE TABLE IF NOT EXISTS completed_jobs (
  idempotency_key TEXT PRIMARY KEY,
  completed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS completed_jobs_at_idx ON completed_jobs (completed_at);
`;

const STATE_LAST_MAINTENANCE = "last_maintenance_bucket";
const STATE_LAST_TICK_BUCKET = "last_tick_bucket";
const STATE_LAST_TICK_AT = "last_tick_at";

export type SqlValue = ArrayBuffer | string | number | null;

export interface SqlCursorLike<Row extends Record<string, SqlValue> = Record<string, SqlValue>> {
  toArray(): Row[];
}

export interface SqlStorageLike {
  exec<Row extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): SqlCursorLike<Row>;
}

export interface SchedulerStatus {
  readonly lastMaintenanceBucket: string | null;
  readonly lastTickBucket: string | null;
  readonly lastTickAt: number | null;
}

export class JobSchedulerStore {
  constructor(private readonly sql: SqlStorageLike) {}

  migrate(): void {
    this.sql.exec(SCHEMA);
  }

  claimTick(scheduledTimeMs: number, nowMs: number = scheduledTimeMs): TickPlan {
    const bucket = tickBucketAt(scheduledTimeMs);
    const lastMaintenanceBucket = this.getState(STATE_LAST_MAINTENANCE);
    const plan = decideTick({
      bucket,
      lastMaintenanceBucket,
      dueProactiveCount: 0,
    });

    this.setState(STATE_LAST_TICK_BUCKET, bucket.key);
    this.setState(STATE_LAST_TICK_AT, String(nowMs));

    if (plan.runMaintenance) {
      this.setState(STATE_LAST_MAINTENANCE, bucket.key);
      this.prune(nowMs);
    }

    return plan;
  }

  releaseMaintenance(bucketKey: string): void {
    if (this.getState(STATE_LAST_MAINTENANCE) === bucketKey) {
      this.sql.exec("DELETE FROM scheduler_state WHERE key = ?", STATE_LAST_MAINTENANCE);
    }
  }

  getDailyCapCount(userId: string, jobType: JobType, day: string): number {
    const rows = this.sql
      .exec<{ count: number }>(
        "SELECT count FROM job_daily_caps WHERE user_id = ? AND job_type = ? AND day = ?",
        userId,
        jobType,
        day,
      )
      .toArray();
    return rows[0]?.count ?? 0;
  }

  incrementDailyCap(userId: string, jobType: JobType, day: string): void {
    this.sql.exec(
      "INSERT INTO job_daily_caps (user_id, job_type, day, count) VALUES (?, ?, ?, 1) ON CONFLICT (user_id, job_type, day) DO UPDATE SET count = count + 1",
      userId,
      jobType,
      day,
    );
  }

  hasCompletedJob(idempotencyKey: string): boolean {
    const rows = this.sql
      .exec<{ found: number }>(
        "SELECT 1 AS found FROM completed_jobs WHERE idempotency_key = ? LIMIT 1",
        idempotencyKey,
      )
      .toArray();
    return rows.length > 0;
  }

  markJobCompleted(idempotencyKey: string, completedAtMs: number): void {
    this.sql.exec(
      "INSERT INTO completed_jobs (idempotency_key, completed_at) VALUES (?, ?) ON CONFLICT (idempotency_key) DO NOTHING",
      idempotencyKey,
      completedAtMs,
    );
  }

  prune(nowMs: number): void {
    const capCutoffDay = utcDayOf(nowMs - DAILY_CAP_RETENTION_DAYS * DAY_MS);
    const completedCutoffMs = nowMs - COMPLETED_JOBS_RETENTION_DAYS * DAY_MS;
    this.sql.exec("DELETE FROM job_daily_caps WHERE day < ?", capCutoffDay);
    this.sql.exec("DELETE FROM completed_jobs WHERE completed_at < ?", completedCutoffMs);
  }

  getStatus(): SchedulerStatus {
    const lastTickAtRaw = this.getState(STATE_LAST_TICK_AT);
    const lastTickAt = lastTickAtRaw ? Number(lastTickAtRaw) : null;
    return {
      lastMaintenanceBucket: this.getState(STATE_LAST_MAINTENANCE),
      lastTickBucket: this.getState(STATE_LAST_TICK_BUCKET),
      lastTickAt: lastTickAt !== null && Number.isFinite(lastTickAt) ? lastTickAt : null,
    };
  }

  private getState(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM scheduler_state WHERE key = ?", key).toArray();
    return rows[0]?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO scheduler_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}

export interface JobSchedulerStoreRpc {
  getDailyCapCount(userId: string, jobType: JobType, day: string): number | Promise<number>;
  incrementDailyCap(userId: string, jobType: JobType, day: string): void | Promise<void>;
  hasCompletedJob(idempotencyKey: string): boolean | Promise<boolean>;
  markJobCompleted(idempotencyKey: string, completedAtMs: number): void | Promise<void>;
}

export function createSchedulerDispatchStores(scheduler: JobSchedulerStoreRpc): {
  readonly capStore: DailyCapStore;
  readonly idempotencyStore: IdempotencyStore;
} {
  return {
    capStore: {
      count: (userId, type, day) => scheduler.getDailyCapCount(userId, type, day),
      increment: (userId, type, day) => scheduler.incrementDailyCap(userId, type, day),
    },
    idempotencyStore: {
      has: (key) => scheduler.hasCompletedJob(key),
      markDone: (key, nowMs) => scheduler.markJobCompleted(key, nowMs),
    },
  };
}
