import { eq, type SQL, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { Activity, HabitCheckins, UserSettings } from "../../schema.ts";
import { AuthUsers } from "../core/auth-users.ts";
import { Database, type Executor, orDieOnDbError } from "../core/database.ts";
import { FALLBACK_TIME_ZONE, type LocalDate, todayIn } from "../core/dates.ts";
import { decodeInput } from "../core/model.ts";
import { Person } from "../social/model.ts";
import { connectedSql, notBlockedSql } from "../social/visibility.ts";
import { GetLeaderboardInput, LEADERBOARD_SIZE, Leaderboard, LeaderboardEntry } from "./model.ts";
import { periodStart } from "./points-rules.ts";

type ScoreFilter = { readonly userId: string } | { readonly connectionsOf: string } | null;

const scores = (from: LocalDate | null, filter: ScoreFilter): SQL => {
  const activityFrom = from ? sql` and ${Activity.localDate} >= ${from}` : sql``;
  const checkinFrom = from ? sql` and ${HabitCheckins.localDate} >= ${from}` : sql``;
  const activityUser =
    filter === null
      ? sql``
      : "userId" in filter
        ? sql` and ${Activity.userId} = ${filter.userId}`
        : sql` and (${Activity.userId} = ${filter.connectionsOf} or ${connectedSql(filter.connectionsOf, Activity.userId)})`;
  const checkinUser =
    filter === null
      ? sql``
      : "userId" in filter
        ? sql` and ${HabitCheckins.userId} = ${filter.userId}`
        : sql` and (${HabitCheckins.userId} = ${filter.connectionsOf} or ${connectedSql(filter.connectionsOf, HabitCheckins.userId)})`;
  return sql`select earned.user_id, count(*)::int as points from (
    select ${Activity.userId} as user_id from ${Activity}
      where ${Activity.kind} in ('task_settled', 'goal_progressed', 'session_completed')${activityFrom}${activityUser}
    union all
    select ${HabitCheckins.userId} as user_id from ${HabitCheckins}
      where ${HabitCheckins.count} > 0${checkinFrom}${checkinUser}
  ) earned group by earned.user_id`;
};

export const pointsOf = (tx: Executor, userId: string) =>
  Effect.gen(function* () {
    const rows = yield* tx.execute<{ points: number }>(scores(null, { userId }), "objects");
    return rows[0]?.points ?? 0;
  });

type RankedRow = {
  rank: number;
  points: number;
  user_id: string;
  username: string;
  name: string;
  image: string | null;
};

export const getLeaderboard = Effect.fn("getLeaderboard")(function* (viewerId: string, input: GetLeaderboardInput) {
  const { scope, period } = yield* decodeInput(GetLeaderboardInput)(input);
  const db = yield* Database;
  const [settings] = yield* db
    .select({ timeZone: UserSettings.timeZone })
    .from(UserSettings)
    .where(eq(UserSettings.userId, viewerId))
    .pipe(orDieOnDbError);
  const from = periodStart(period, todayIn(settings?.timeZone ?? FALLBACK_TIME_ZONE));

  const owner = sql`s.user_id`;
  const filter: ScoreFilter = scope === "connections" ? { connectionsOf: viewerId } : null;
  const rows = yield* db
    .execute<RankedRow>(
      sql`with scores as (${scores(from, filter)}),
      ranked as (
        select s.user_id, s.points, (rank() over (order by s.points desc))::int as rank
        from scores s
        join ${AuthUsers} u on u.id = s.user_id and u.username is not null
        where ${notBlockedSql(viewerId, owner)}
      )
      select r.rank, r.points, r.user_id, u.username, u.name, u.image
      from ranked r join ${AuthUsers} u on u.id = r.user_id
      where r.rank <= ${LEADERBOARD_SIZE} or r.user_id = ${viewerId}
      order by r.rank, u.username`,
      "objects",
    )
    .pipe(orDieOnDbError);

  const toEntry = (row: RankedRow) =>
    new LeaderboardEntry({
      rank: row.rank,
      points: row.points,
      person: new Person({ username: row.username, name: row.name, image: row.image }),
    });
  const mine = rows.find((row) => row.user_id === viewerId);
  return new Leaderboard({
    entries: rows.filter((row) => row.rank <= LEADERBOARD_SIZE).map(toEntry),
    me: mine ? toEntry(mine) : null,
    from,
  });
});
