export const BUCKET_MS = 30 * 60_000;
export const MAINTENANCE_INTERVAL_HOURS = 6;

export interface TickBucket {
  readonly key: string; // e.g. "2026-12-20T06:00Z"
  readonly epochMs: number;
  readonly utcHour: number;
  readonly utcMinute: 0 | 30;
  readonly isMaintenanceBoundary: boolean;
}

export interface TickDecisionInput {
  readonly bucket: TickBucket;
  readonly lastMaintenanceBucket: string | null;
  readonly dueProactiveCount: number;
}

export interface TickPlan {
  readonly bucket: TickBucket;
  readonly runMaintenance: boolean;
  readonly shouldWakeNeon: boolean;
}

export function tickBucketAt(epochMs: number): TickBucket {
  const floored = Math.floor(epochMs / BUCKET_MS) * BUCKET_MS;
  const date = new Date(floored);
  const utcHour = date.getUTCHours();
  const utcMinute = (date.getUTCMinutes() >= 30 ? 30 : 0) as 0 | 30;
  const key = `${date.toISOString().slice(0, 16)}Z`;
  const isMaintenanceBoundary = utcMinute === 0 && utcHour % MAINTENANCE_INTERVAL_HOURS === 0;
  return {
    key,
    epochMs: floored,
    utcHour,
    utcMinute,
    isMaintenanceBoundary,
  };
}

export function decideTick(input: TickDecisionInput): TickPlan {
  const runMaintenance = input.bucket.isMaintenanceBoundary && input.lastMaintenanceBucket !== input.bucket.key;
  const shouldWakeNeon = runMaintenance || input.dueProactiveCount > 0;
  return {
    bucket: input.bucket,
    runMaintenance,
    shouldWakeNeon,
  };
}
