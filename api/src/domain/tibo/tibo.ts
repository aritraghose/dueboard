import { and, asc, eq, inArray, lt, ne } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { AiUsageTotals, TiboEvents, TiboWipes, UserSettings } from "../../schema.ts";
import { type AiModel, modelForFamily } from "../core/ai-models.ts";
import { AuthUsers } from "../core/auth-users.ts";
import { Database, type Executor, newId, orDieOnDbError } from "../core/database.ts";
import { FALLBACK_TIME_ZONE, isValidTimeZone } from "../core/dates.ts";
import { AiQuota } from "../usage/usage.ts";
import { fits, limitFor, periodOf, toAiUsage } from "../usage/usage-rules.ts";
import {
  TIBO_EVENING_TIME_DEFAULT,
  TIBO_MORNING_TIME_DEFAULT,
  type TiboEveningTime,
  type TiboEventKind,
  type TiboMorningTime,
} from "./tibo-constants.ts";

export interface TiboProfile {
  readonly firstName: string;
  readonly timeZone: string;
  readonly model: AiModel;
}

export const firstNameOf = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] || "there";

export const getTiboProfile = Effect.fn("getTiboProfile")(function* (userId: string) {
  const db = yield* Database;
  const [row] = yield* db
    .select({ name: AuthUsers.name, timeZone: UserSettings.timeZone, family: UserSettings.tiboModelFamily })
    .from(AuthUsers)
    .leftJoin(UserSettings, eq(UserSettings.userId, AuthUsers.id))
    .where(eq(AuthUsers.id, userId))
    .pipe(orDieOnDbError);
  return {
    firstName: firstNameOf(row?.name),
    timeZone: row?.timeZone ?? FALLBACK_TIME_ZONE,
    model: modelForFamily(row?.family),
  } satisfies TiboProfile;
});

export const getTiboTurnContext = Effect.fn("getTiboTurnContext")(function* (userId: string, units: number) {
  const db = yield* Database;
  const now = new Date();
  const [row] = yield* db
    .select({
      name: AuthUsers.name,
      timeZone: UserSettings.timeZone,
      family: UserSettings.tiboModelFamily,
      override: UserSettings.aiQuotaOverride,
    })
    .from(AuthUsers)
    .leftJoin(UserSettings, eq(UserSettings.userId, AuthUsers.id))
    .where(eq(AuthUsers.id, userId))
    .pipe(orDieOnDbError);
  const timeZone = row?.timeZone && isValidTimeZone(row.timeZone) ? row.timeZone : FALLBACK_TIME_ZONE;
  const quota = yield* AiQuota;
  const limit = limitFor(row?.override ?? null, quota.monthlyMessages);
  const [total] = yield* db
    .select({ units: AiUsageTotals.units })
    .from(AiUsageTotals)
    .where(and(eq(AiUsageTotals.userId, userId), eq(AiUsageTotals.period, periodOf(now, timeZone))))
    .pipe(orDieOnDbError);
  const used = total?.units ?? 0;
  return {
    allowed: fits(used, limit, units),
    usage: toAiUsage(used, limit, now, timeZone),
    profile: {
      firstName: firstNameOf(row?.name),
      timeZone: row?.timeZone ?? FALLBACK_TIME_ZONE,
      model: modelForFamily(row?.family),
    } satisfies TiboProfile,
  };
});

export const queueTiboWipe = (tx: Executor, userId: string) =>
  tx.insert(TiboWipes).values({ userId }).onConflictDoNothing();

export const pendingTiboWipes = Effect.fn("pendingTiboWipes")(function* (limit: number) {
  const db = yield* Database;
  const rows = yield* db
    .select({ userId: TiboWipes.userId })
    .from(TiboWipes)
    .orderBy(TiboWipes.requestedAt)
    .limit(limit)
    .pipe(orDieOnDbError);
  return rows.map((row) => row.userId);
});

export const clearTiboWipes = Effect.fn("clearTiboWipes")(function* (userIds: readonly string[]) {
  if (userIds.length === 0) return;
  const db = yield* Database;
  yield* db
    .delete(TiboWipes)
    .where(inArray(TiboWipes.userId, [...userIds]))
    .pipe(orDieOnDbError);
});

export interface TiboProactiveSettings {
  readonly enabled: boolean;
  readonly morningPlan: boolean;
  readonly morningTime: TiboMorningTime;
  readonly deadlineNudges: boolean;
  readonly habitCheck: boolean;
  readonly eveningTime: TiboEveningTime;
}

export interface TiboProactiveContext extends TiboProfile {
  readonly proactive: TiboProactiveSettings;
  readonly lastActiveAt: number | null;
}

export const getTiboProactive = Effect.fn("getTiboProactive")(function* (userId: string) {
  const db = yield* Database;
  const [row] = yield* db
    .select({ name: AuthUsers.name, settings: UserSettings })
    .from(AuthUsers)
    .leftJoin(UserSettings, eq(UserSettings.userId, AuthUsers.id))
    .where(eq(AuthUsers.id, userId))
    .pipe(orDieOnDbError);
  const settings = row?.settings;
  return {
    firstName: firstNameOf(row?.name),
    timeZone: settings?.timeZone ?? FALLBACK_TIME_ZONE,
    model: modelForFamily(settings?.tiboModelFamily),
    lastActiveAt: settings?.lastActiveAt?.getTime() ?? null,
    proactive: {
      enabled: settings?.tiboProactive ?? false,
      morningPlan: settings?.tiboMorningPlan ?? true,
      morningTime: settings?.tiboMorningTime ?? TIBO_MORNING_TIME_DEFAULT,
      deadlineNudges: settings?.tiboDeadlineNudges ?? true,
      habitCheck: settings?.tiboHabitCheck ?? true,
      eveningTime: settings?.tiboEveningTime ?? TIBO_EVENING_TIME_DEFAULT,
    },
  } satisfies TiboProactiveContext;
});

export interface TiboEventJson {
  readonly id: string;
  readonly userId: string;
  readonly kind: TiboEventKind;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

const TIBO_EVENT_MAX_AGE_MS = 24 * 60 * 60_000;

export const queueTiboEvent = (
  tx: Executor,
  userId: string,
  kind: TiboEventKind,
  payload: Record<string, unknown> = {},
) => tx.insert(TiboEvents).values({ id: newId(), userId, kind, payload });

export const pendingTiboEvents = Effect.fn("pendingTiboEvents")(function* (limit: number) {
  const db = yield* Database;
  yield* db
    .delete(TiboEvents)
    .where(lt(TiboEvents.createdAt, new Date(Date.now() - TIBO_EVENT_MAX_AGE_MS)))
    .pipe(orDieOnDbError);
  const rows = yield* db.select().from(TiboEvents).orderBy(asc(TiboEvents.createdAt)).limit(limit).pipe(orDieOnDbError);
  return rows.map(
    (row): TiboEventJson => ({
      id: row.id,
      userId: row.userId,
      kind: row.kind,
      payload: row.payload,
      createdAt: row.createdAt.toISOString(),
    }),
  );
});

export const clearTiboEvents = Effect.fn("clearTiboEvents")(function* (ids: readonly string[]) {
  if (ids.length === 0) return;
  const db = yield* Database;
  yield* db
    .delete(TiboEvents)
    .where(inArray(TiboEvents.id, [...ids]))
    .pipe(orDieOnDbError);
});

export const setTiboUnread = Effect.fn("setTiboUnread")(function* (userId: string, unread: boolean) {
  const db = yield* Database;
  yield* db
    .update(UserSettings)
    .set({ tiboUnread: unread })
    .where(and(eq(UserSettings.userId, userId), ne(UserSettings.tiboUnread, unread)))
    .pipe(orDieOnDbError);
});

export const getLastActiveAt = Effect.fn("getLastActiveAt")(function* (userId: string) {
  const db = yield* Database;
  const [row] = yield* db
    .select({ lastActiveAt: UserSettings.lastActiveAt })
    .from(UserSettings)
    .where(eq(UserSettings.userId, userId))
    .pipe(orDieOnDbError);
  return row?.lastActiveAt?.getTime() ?? null;
});

export const getLastActiveAtBatch = Effect.fn("getLastActiveAtBatch")(function* (userIds: readonly string[]) {
  if (userIds.length === 0) return {} as Record<string, number | null>;
  const db = yield* Database;
  const rows = yield* db
    .select({ userId: UserSettings.userId, lastActiveAt: UserSettings.lastActiveAt })
    .from(UserSettings)
    .where(inArray(UserSettings.userId, [...userIds]))
    .pipe(orDieOnDbError);
  const lastActiveByUser: Record<string, number | null> = {};
  for (const userId of userIds) lastActiveByUser[userId] = null;
  for (const row of rows) lastActiveByUser[row.userId] = row.lastActiveAt?.getTime() ?? null;
  return lastActiveByUser;
});
