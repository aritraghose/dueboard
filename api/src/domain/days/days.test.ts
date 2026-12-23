import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { Database } from "../core/database.ts";
import type { LocalDate } from "../core/dates.ts";
import { getDay, getUpcoming } from "./days.ts";

/** Answers every query with no rows, like the database of a user Bootstrap hasn't set up yet. */
const emptyDatabase = (): Database["Service"] => {
  const query: object = new Proxy(Effect.succeed([]), {
    get: (target, key) => (key in target ? Reflect.get(target, key) : () => query),
  });
  return query as Database["Service"];
};

const run = <A, E>(effect: Effect.Effect<A, E, Database>) =>
  Effect.runPromise(Effect.provideService(effect, Database, emptyDatabase()));

describe("a new user without settings", () => {
  test("loads an empty day", async () => {
    const day = await run(getDay("new-user", "2026-12-23" as LocalDate));
    expect(day.habits.due).toEqual([]);
    expect(day.notesCount).toBe(0);
  });

  test("loads upcoming without knowing their time zone", async () => {
    const upcoming = await run(getUpcoming("new-user", { from: "2026-12-23" as LocalDate, days: 7 }));
    expect(upcoming.days).toEqual([]);
  });
});
