import { and, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AiUsageEvents, AiUsageTotals, UserSettings } from "../../schema.ts";
import { Database, type Executor, newId, orDieOnDbError, transaction } from "../core/database.ts";
import { FALLBACK_TIME_ZONE, isValidTimeZone } from "../core/dates.ts";
import { AI_UNITS_PER_CHARGE_MAX, type AiUsageReason } from "./model.ts";
import { fits, limitFor, periodOf, toAiUsage } from "./usage-rules.ts";

export class AiQuota extends Context.Service<AiQuota, { readonly monthlyMessages: number }>()("api/AiQuota") {}

const accountOf = Effect.fn("usage.accountOf")(function* (db: Executor, userId: string) {
  const [row] = yield* db
    .select({ timeZone: UserSettings.timeZone, override: UserSettings.aiQuotaOverride })
    .from(UserSettings)
    .where(eq(UserSettings.userId, userId))
    .pipe(orDieOnDbError);
  const quota = yield* AiQuota;
  return {
    timeZone: row && isValidTimeZone(row.timeZone) ? row.timeZone : FALLBACK_TIME_ZONE,
    limit: limitFor(row?.override ?? null, quota.monthlyMessages),
  };
});

const usedUnits = Effect.fn("usage.usedUnits")(function* (db: Executor, userId: string, period: string) {
  const [row] = yield* db
    .select({ units: AiUsageTotals.units })
    .from(AiUsageTotals)
    .where(and(eq(AiUsageTotals.userId, userId), eq(AiUsageTotals.period, period)))
    .pipe(orDieOnDbError);
  return row?.units ?? 0;
});

export const getUsage = Effect.fn("getUsage")(function* (userId: string) {
  const db = yield* Database;
  const now = new Date();
  const { timeZone, limit } = yield* accountOf(db, userId);
  const used = yield* usedUnits(db, userId, periodOf(now, timeZone));
  return toAiUsage(used, limit, now, timeZone);
});

export const timeZoneOf = Effect.fn("usage.timeZoneOf")(function* (db: Executor, userId: string) {
  return (yield* accountOf(db, userId)).timeZone;
});

export const canSpend = Effect.fn("canSpend")(function* (userId: string, units: number) {
  const db = yield* Database;
  const { timeZone, limit } = yield* accountOf(db, userId);
  const used = yield* usedUnits(db, userId, periodOf(new Date(), timeZone));
  return fits(used, limit, units);
});

export const checkUsage = Effect.fn("checkUsage")(function* (userId: string, units: number) {
  const db = yield* Database;
  const now = new Date();
  const { timeZone, limit } = yield* accountOf(db, userId);
  const used = yield* usedUnits(db, userId, periodOf(now, timeZone));
  return { allowed: fits(used, limit, units), usage: toAiUsage(used, limit, now, timeZone) };
});

const checkUnits = (units: number) =>
  Number.isInteger(units) && units > 0 && units <= AI_UNITS_PER_CHARGE_MAX
    ? Effect.void
    : Effect.die(new Error(`Invalid AI usage charge: ${units} units`));

export const charge = Effect.fn("usage.charge")(function* (
  tx: Executor,
  userId: string,
  units: number,
  reason: AiUsageReason,
  ref: string | null,
) {
  yield* checkUnits(units);
  const { timeZone, limit } = yield* accountOf(tx, userId);
  const now = new Date();
  const period = periodOf(now, timeZone);
  const [total] = yield* tx
    .insert(AiUsageTotals)
    .values({ userId, period, units })
    .onConflictDoUpdate({
      target: [AiUsageTotals.userId, AiUsageTotals.period],
      set: { units: sql`${AiUsageTotals.units} + excluded.units`, updatedAt: now },
    })
    .returning({ units: AiUsageTotals.units });
  yield* tx.insert(AiUsageEvents).values({ id: newId(), userId, units, reason, ref });
  return toAiUsage(total!.units, limit, now, timeZone);
});

export const recordUsage = Effect.fn("recordUsage")(function* (
  userId: string,
  units: number,
  reason: AiUsageReason,
  ref: string | null = null,
) {
  const db = yield* Database;
  return yield* transaction(db, (tx) => charge(tx, userId, units, reason, ref));
});

export const chargeSplit = Effect.fn("chargeSplit")(function* (
  userA: string,
  userB: string,
  unitsEach: number,
  reason: AiUsageReason,
  ref: string | null = null,
) {
  yield* checkUnits(unitsEach);
  const db = yield* Database;
  yield* transaction(db, (tx) =>
    Effect.gen(function* () {
      yield* charge(tx, userA, unitsEach, reason, ref);
      yield* charge(tx, userB, unitsEach, reason, ref);
    }),
  );
});
