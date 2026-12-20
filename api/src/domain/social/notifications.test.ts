import { describe, expect, test } from "bun:test";
import { PgClient } from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { relations } from "../../schema.ts";
import { Database } from "../core/database.ts";
import { NotificationsUnseen } from "./model.ts";
import { countUnseenNotifications } from "./notifications.ts";

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[] | undefined;
}

const runCount = async (rows: readonly unknown[][]) => {
  const queries: RecordedQuery[] = [];
  const fakePg = {
    unsafe(sql: string, params?: readonly unknown[]) {
      queries.push({ sql, params });
      return {
        values: Effect.succeed(rows),
        withoutTransform: Effect.succeed(rows),
        raw: Effect.succeed(rows),
      };
    },
  } as unknown as Context.Service.Shape<typeof PgClient>;

  const dbLayer = Layer.effect(Database, PgDrizzle.make({ relations })).pipe(
    Layer.provide(PgDrizzle.DefaultServices),
    Layer.provide(Layer.succeed(PgClient, fakePg)),
  );

  const result = await Effect.runPromise(countUnseenNotifications("user-1").pipe(Effect.provide(dbLayer)));
  return { result, queries };
};

describe("countUnseenNotifications", () => {
  test("reads unseen count and tibo_unread in a single SQL query", async () => {
    const { result, queries } = await runCount([[true, 4]]);
    expect(queries).toHaveLength(1);
    const sql = queries[0]!.sql.toLowerCase();
    expect(sql).toContain("coalesce");
    expect(sql).toContain('"user_settings"');
    expect(sql).toContain('"tibo_unread"');
    expect(sql).toContain('"notifications"');
    expect(result).toEqual(new NotificationsUnseen({ count: 4, tiboUnread: true }));
  });

  test("returns count 0 and tiboUnread false without error when user_settings row is missing", async () => {
    // Even if Postgres returns an empty rowset, countUnseenNotifications resolves cleanly to 0 / false.
    const empty = await runCount([]);
    expect(empty.queries).toHaveLength(1);
    expect(empty.result).toEqual(new NotificationsUnseen({ count: 0, tiboUnread: false }));

    // With coalesce + (select 1), a missing user_settings row returns [false, 0].
    const coalesced = await runCount([[false, 0]]);
    expect(coalesced.queries).toHaveLength(1);
    expect(coalesced.result).toEqual(new NotificationsUnseen({ count: 0, tiboUnread: false }));
  });
});
