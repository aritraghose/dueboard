import { decideTick, type TickPlan, tickBucketAt } from "./scheduler-rules.ts";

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
    }

    return plan;
  }

  releaseMaintenance(bucketKey: string): void {
    if (this.getState(STATE_LAST_MAINTENANCE) === bucketKey) {
      this.sql.exec("DELETE FROM scheduler_state WHERE key = ?", STATE_LAST_MAINTENANCE);
    }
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
