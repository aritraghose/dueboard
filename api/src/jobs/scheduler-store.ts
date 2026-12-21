import { FALLBACK_TIME_ZONE, isValidTimeZone } from "../domain/core/dates.ts";
import { dayIn } from "../tibo/dates.ts";
import { DORMANT_MS } from "../tibo/proactive-rules.ts";
import { type DailyCapStore, type IdempotencyStore, utcDayOf } from "./dispatch.ts";
import {
  type ClaimTickResult,
  type DueMemoryRun,
  type DueProactiveSlot,
  decideTick,
  dueMemoryRunForUser,
  dueSlotsForUser,
  type MemoryUserRegistration,
  type ProactiveUserRegistration,
  tickBucketAt,
} from "./scheduler-rules.ts";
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
CREATE TABLE IF NOT EXISTS proactive_users (
  user_id TEXT PRIMARY KEY,
  time_zone TEXT NOT NULL,
  morning_time TEXT,
  deadline_time TEXT,
  evening_time TEXT,
  last_active_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS proactive_users_active_idx ON proactive_users (last_active_at);
CREATE TABLE IF NOT EXISTS memory_users (
  user_id TEXT PRIMARY KEY,
  time_zone TEXT NOT NULL,
  needs_daily INTEGER NOT NULL DEFAULT 0,
  next_expiry_at INTEGER,
  last_daily_day TEXT,
  updated_at INTEGER NOT NULL
);
`;

const STATE_LAST_MAINTENANCE = "last_maintenance_bucket";
const STATE_LAST_PROACTIVE = "last_proactive_bucket";
const STATE_LAST_MEMORY = "last_memory_bucket";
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
  readonly lastProactiveBucket: string | null;
  readonly lastMemoryBucket: string | null;
  readonly lastTickBucket: string | null;
  readonly lastTickAt: number | null;
  readonly registeredProactiveUsers: number;
  readonly registeredMemoryUsers: number;
}

type MemoryUserRow = {
  user_id: string;
  time_zone: string;
  needs_daily: number;
  next_expiry_at: number | null;
  last_daily_day: string | null;
};

function toMemoryUser(row: MemoryUserRow): MemoryUserRegistration & { readonly lastDailyDay: string | null } {
  return {
    userId: row.user_id,
    timeZone: row.time_zone,
    needsDaily: row.needs_daily === 1,
    nextExpiryAt: row.next_expiry_at,
    lastDailyDay: row.last_daily_day,
  };
}

type ProactiveUserRow = {
  user_id: string;
  time_zone: string;
  morning_time: string | null;
  deadline_time: string | null;
  evening_time: string | null;
  last_active_at: number;
};

function toProactiveUser(row: ProactiveUserRow): ProactiveUserRegistration {
  return {
    userId: row.user_id,
    timeZone: row.time_zone,
    morningTime: row.morning_time,
    deadlineTime: row.deadline_time,
    eveningTime: row.evening_time,
    lastActiveAt: row.last_active_at,
  };
}

export class JobSchedulerStore {
  constructor(private readonly sql: SqlStorageLike) {}

  migrate(): void {
    this.sql.exec(SCHEMA);
  }

  registerProactiveUser(user: ProactiveUserRegistration, nowMs: number = Date.now()): void {
    this.sql.exec(
      `INSERT INTO proactive_users (user_id, time_zone, morning_time, deadline_time, evening_time, last_active_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         time_zone = excluded.time_zone,
         morning_time = excluded.morning_time,
         deadline_time = excluded.deadline_time,
         evening_time = excluded.evening_time,
         last_active_at = MAX(proactive_users.last_active_at, excluded.last_active_at),
         updated_at = excluded.updated_at`,
      user.userId,
      user.timeZone,
      user.morningTime,
      user.deadlineTime,
      user.eveningTime,
      user.lastActiveAt,
      nowMs,
    );
  }

  unregisterProactiveUser(userId: string): void {
    this.sql.exec("DELETE FROM proactive_users WHERE user_id = ?", userId);
  }

  touchProactiveUser(userId: string, lastActiveAt: number, nowMs: number = Date.now()): void {
    this.sql.exec(
      "UPDATE proactive_users SET last_active_at = MAX(last_active_at, ?), updated_at = ? WHERE user_id = ?",
      lastActiveAt,
      nowMs,
      userId,
    );
  }

  getProactiveUser(userId: string): ProactiveUserRegistration | null {
    const rows = this.sql
      .exec<ProactiveUserRow>(
        "SELECT user_id, time_zone, morning_time, deadline_time, evening_time, last_active_at FROM proactive_users WHERE user_id = ?",
        userId,
      )
      .toArray();
    return rows[0] ? toProactiveUser(rows[0]) : null;
  }

  listProactiveUsers(): ProactiveUserRegistration[] {
    return this.sql
      .exec<ProactiveUserRow>(
        "SELECT user_id, time_zone, morning_time, deadline_time, evening_time, last_active_at FROM proactive_users ORDER BY user_id ASC",
      )
      .toArray()
      .map(toProactiveUser);
  }

  registerMemoryUser(user: MemoryUserRegistration, nowMs: number = Date.now()): void {
    if (!user.needsDaily && user.nextExpiryAt === null) {
      this.unregisterMemoryUser(user.userId);
      return;
    }
    const timeZone = isValidTimeZone(user.timeZone) ? user.timeZone : FALLBACK_TIME_ZONE;
    const initialDay = dayIn(timeZone, new Date(nowMs));
    this.sql.exec(
      `INSERT INTO memory_users (user_id, time_zone, needs_daily, next_expiry_at, last_daily_day, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         time_zone = excluded.time_zone,
         needs_daily = excluded.needs_daily,
         next_expiry_at = excluded.next_expiry_at,
         updated_at = excluded.updated_at`,
      user.userId,
      timeZone,
      user.needsDaily ? 1 : 0,
      user.nextExpiryAt,
      initialDay,
      nowMs,
    );
  }

  unregisterMemoryUser(userId: string): void {
    this.sql.exec("DELETE FROM memory_users WHERE user_id = ?", userId);
  }

  getMemoryUser(userId: string): (MemoryUserRegistration & { readonly lastDailyDay: string | null }) | null {
    const rows = this.sql
      .exec<MemoryUserRow>(
        "SELECT user_id, time_zone, needs_daily, next_expiry_at, last_daily_day FROM memory_users WHERE user_id = ?",
        userId,
      )
      .toArray();
    return rows[0] ? toMemoryUser(rows[0]) : null;
  }

  listMemoryUsers(): (MemoryUserRegistration & { readonly lastDailyDay: string | null })[] {
    return this.sql
      .exec<MemoryUserRow>(
        "SELECT user_id, time_zone, needs_daily, next_expiry_at, last_daily_day FROM memory_users ORDER BY user_id ASC",
      )
      .toArray()
      .map(toMemoryUser);
  }

  claimTick(scheduledTimeMs: number, nowMs: number = scheduledTimeMs): ClaimTickResult {
    const bucket = tickBucketAt(scheduledTimeMs);
    const lastMaintenanceBucket = this.getState(STATE_LAST_MAINTENANCE);
    const lastProactiveBucket = this.getState(STATE_LAST_PROACTIVE);
    const lastMemoryBucket = this.getState(STATE_LAST_MEMORY);
    const activeCutoff = bucket.epochMs - DORMANT_MS;

    const dueProactive: DueProactiveSlot[] = [];
    if (lastProactiveBucket !== bucket.key) {
      const activeUsers = this.sql
        .exec<ProactiveUserRow>(
          `SELECT user_id, time_zone, morning_time, deadline_time, evening_time, last_active_at
           FROM proactive_users
           WHERE last_active_at >= ?
           ORDER BY user_id ASC`,
          activeCutoff,
        )
        .toArray();
      for (const row of activeUsers) {
        dueProactive.push(...dueSlotsForUser(toProactiveUser(row), bucket));
      }
    }

    const dueMemory: DueMemoryRun[] = [];
    if (lastMemoryBucket !== bucket.key) {
      const candidates = this.sql
        .exec<MemoryUserRow>(
          `SELECT user_id, time_zone, needs_daily, next_expiry_at, last_daily_day
           FROM memory_users
           WHERE needs_daily = 1 OR (next_expiry_at IS NOT NULL AND next_expiry_at <= ?)
           ORDER BY user_id ASC`,
          bucket.epochMs,
        )
        .toArray();
      for (const row of candidates) {
        const due = dueMemoryRunForUser(toMemoryUser(row), bucket);
        if (due) dueMemory.push(due);
      }
    }

    const plan = decideTick({
      bucket,
      lastMaintenanceBucket,
      dueProactiveCount: dueProactive.length,
    });

    const staleProactiveUserIds = plan.runMaintenance
      ? this.sql
          .exec<{ user_id: string }>(
            "SELECT user_id FROM proactive_users WHERE last_active_at < ? ORDER BY user_id ASC",
            activeCutoff,
          )
          .toArray()
          .map((row) => row.user_id)
      : [];

    this.setState(STATE_LAST_TICK_BUCKET, bucket.key);
    this.setState(STATE_LAST_TICK_AT, String(nowMs));

    if (plan.runMaintenance) {
      this.setState(STATE_LAST_MAINTENANCE, bucket.key);
      this.prune(nowMs);
    }

    if (dueProactive.length > 0) {
      this.setState(STATE_LAST_PROACTIVE, bucket.key);
    }

    if (dueMemory.length > 0) {
      this.setState(STATE_LAST_MEMORY, bucket.key);
      for (const due of dueMemory) {
        this.sql.exec(
          "UPDATE memory_users SET last_daily_day = ?, needs_daily = 0, updated_at = ? WHERE user_id = ?",
          due.day,
          nowMs,
          due.userId,
        );
      }
    }

    return {
      ...plan,
      dueProactiveCount: dueProactive.length,
      dueProactive,
      staleProactiveUserIds,
      dueMemory,
    };
  }

  releaseMaintenance(bucketKey: string): void {
    if (this.getState(STATE_LAST_MAINTENANCE) === bucketKey) {
      this.sql.exec("DELETE FROM scheduler_state WHERE key = ?", STATE_LAST_MAINTENANCE);
    }
  }

  releaseProactive(bucketKey: string): void {
    if (this.getState(STATE_LAST_PROACTIVE) === bucketKey) {
      this.sql.exec("DELETE FROM scheduler_state WHERE key = ?", STATE_LAST_PROACTIVE);
    }
  }

  releaseMemory(bucketKey: string, due: readonly DueMemoryRun[] = []): void {
    if (this.getState(STATE_LAST_MEMORY) === bucketKey) {
      this.sql.exec("DELETE FROM scheduler_state WHERE key = ?", STATE_LAST_MEMORY);
      for (const entry of due) {
        this.sql.exec(
          "UPDATE memory_users SET last_daily_day = NULL, needs_daily = 1 WHERE user_id = ? AND last_daily_day = ?",
          entry.userId,
          entry.day,
        );
      }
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
    const countRows = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM proactive_users").toArray();
    const memoryRows = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM memory_users").toArray();
    return {
      lastMaintenanceBucket: this.getState(STATE_LAST_MAINTENANCE),
      lastProactiveBucket: this.getState(STATE_LAST_PROACTIVE),
      lastMemoryBucket: this.getState(STATE_LAST_MEMORY),
      lastTickBucket: this.getState(STATE_LAST_TICK_BUCKET),
      lastTickAt: lastTickAt !== null && Number.isFinite(lastTickAt) ? lastTickAt : null,
      registeredProactiveUsers: countRows[0]?.count ?? 0,
      registeredMemoryUsers: memoryRows[0]?.count ?? 0,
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

export type { ProactiveSchedulerRpc } from "./scheduler-rules.ts";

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
