import { FALLBACK_TIME_ZONE, isValidTimeZone } from "../domain/core/dates.ts";
import type { TiboProactiveSettings } from "../domain-client.ts";
import { dayIn, instantIn, startOfDayIn } from "../tibo/dates.ts";
import { DORMANT_MS, type ProactiveKind, slotTime } from "../tibo/proactive-rules.ts";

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

export interface ProactiveUserRegistration {
  readonly userId: string;
  readonly timeZone: string;
  readonly morningTime: string | null;
  readonly deadlineTime: string | null;
  readonly eveningTime: string | null;
  readonly lastActiveAt: number;
}

export interface ProactiveSchedulerRpc {
  registerProactiveUser(user: ProactiveUserRegistration): void | Promise<void>;
  unregisterProactiveUser(userId: string): void | Promise<void>;
  touchProactiveUser(userId: string, lastActiveAt: number): void | Promise<void>;
}

export interface MemoryUserRegistration {
  readonly userId: string;
  readonly timeZone: string;
  readonly needsDaily: boolean;
  readonly nextExpiryAt: number | null;
}

export interface MemorySchedulerRpc {
  registerMemoryUser(user: MemoryUserRegistration): void | Promise<void>;
  unregisterMemoryUser(userId: string): void | Promise<void>;
}

export interface DueMemoryRun {
  readonly userId: string;
  readonly day: string;
}

export interface DueProactiveSlot {
  readonly userId: string;
  readonly kind: ProactiveKind;
  readonly day: string;
  readonly at: number;
}

export interface ClaimTickResult extends TickPlan {
  readonly dueProactiveCount: number;
  readonly dueProactive: readonly DueProactiveSlot[];
  readonly staleProactiveUserIds: readonly string[];
  readonly dueMemory: readonly DueMemoryRun[];
}

export type ProactiveRegistrationDecision =
  | { readonly action: "register"; readonly user: ProactiveUserRegistration }
  | { readonly action: "unregister"; readonly reason: "opt_out" | "dormant" };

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

export function proactiveRegistrationOf(input: {
  readonly userId: string;
  readonly timeZone: string;
  readonly settings: TiboProactiveSettings;
  readonly lastActiveAt: number | null;
  readonly nowMs: number;
}): ProactiveRegistrationDecision {
  const morningTime = slotTime("morning_plan", input.settings);
  const deadlineTime = slotTime("deadline_nudge", input.settings);
  const eveningTime = slotTime("habit_check", input.settings);
  if (!morningTime && !deadlineTime && !eveningTime) {
    return { action: "unregister", reason: "opt_out" };
  }
  if (input.lastActiveAt === null || input.nowMs - input.lastActiveAt > DORMANT_MS) {
    return { action: "unregister", reason: "dormant" };
  }
  return {
    action: "register",
    user: {
      userId: input.userId,
      timeZone: isValidTimeZone(input.timeZone) ? input.timeZone : FALLBACK_TIME_ZONE,
      morningTime,
      deadlineTime,
      eveningTime,
      lastActiveAt: input.lastActiveAt,
    },
  };
}

const SLOT_FIELDS: readonly {
  readonly kind: ProactiveKind;
  readonly field: "morningTime" | "deadlineTime" | "eveningTime";
}[] = [
  { kind: "morning_plan", field: "morningTime" },
  { kind: "deadline_nudge", field: "deadlineTime" },
  { kind: "habit_check", field: "eveningTime" },
];

export function dueSlotsForUser(user: ProactiveUserRegistration, bucket: TickBucket): DueProactiveSlot[] {
  const windowEnd = bucket.epochMs;
  const windowStart = windowEnd - BUCKET_MS;
  if (windowEnd - user.lastActiveAt > DORMANT_MS) return [];

  const timeZone = isValidTimeZone(user.timeZone) ? user.timeZone : FALLBACK_TIME_ZONE;
  const dayStart = dayIn(timeZone, new Date(windowStart + 1));
  const dayEnd = dayIn(timeZone, new Date(windowEnd));
  const days = dayStart === dayEnd ? [dayEnd] : [dayStart, dayEnd];

  const due: DueProactiveSlot[] = [];
  for (const { kind, field } of SLOT_FIELDS) {
    const time = user[field];
    if (!time) continue;
    for (const day of days) {
      const at = instantIn(timeZone, day, time);
      if (at > windowStart && at <= windowEnd) {
        due.push({ userId: user.userId, kind, day, at });
        break;
      }
    }
  }
  return due;
}

export function proactiveCheckInIdempotencyKey(userId: string, kind: ProactiveKind, day: string): string {
  return `proactive.checkin:${userId}:${kind}:${day}`;
}

/**
 * Decides whether a registered user needs a daily `memory.run` on this 30-minute tick
 * (for past-day summaries, consolidation, or sweeping expired plans/events).
 * Pure DO SQLite — never wakes Neon, and dormant users with no pending work return null.
 */
export function dueMemoryRunForUser(
  user: MemoryUserRegistration & { readonly lastDailyDay: string | null },
  bucket: TickBucket,
): DueMemoryRun | null {
  const timeZone = isValidTimeZone(user.timeZone) ? user.timeZone : FALLBACK_TIME_ZONE;
  const localDay = dayIn(timeZone, new Date(bucket.epochMs));
  if (user.lastDailyDay === localDay) return null;
  const hasDueExpiry = user.nextExpiryAt !== null && user.nextExpiryAt <= bucket.epochMs;
  if (!user.needsDaily && !hasDueExpiry) return null;
  const midnight = startOfDayIn(timeZone, localDay);
  if (bucket.epochMs < midnight) return null;
  return { userId: user.userId, day: localDay };
}

export function memoryRunDailyIdempotencyKey(userId: string, day: string): string {
  return `memory.run:${userId}:daily:${day}`;
}
