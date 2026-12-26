import { and, eq, lt } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { TiboChanges } from "../../schema.ts";
import { Database, type Executor, orDieOnDbError, transaction } from "../core/database.ts";

/** Long enough for any restart to be picked up; after that nobody asks for a change again. */
const KEEP_MS = 2 * 24 * 60 * 60_000;

const at = (userId: string, key: string) => and(eq(TiboChanges.userId, userId), eq(TiboChanges.key, key));

/**
 * Makes a change once per key. The key is saved in the change's own transaction, so either both exist or
 * neither does: a repeat gets the first answer back, and waits for it when the first is still running.
 * A change that fails leaves no key, so it can be tried again. The answer must be plain JSON.
 */
export const makeOnce = Effect.fn("makeOnce")(function* <A, E, R>(
  userId: string,
  key: string,
  body: (tx: Executor) => Effect.Effect<A, E, R>,
) {
  const db = yield* Database;
  return yield* transaction(db, (tx) =>
    Effect.gen(function* () {
      const claimed = yield* tx
        .insert(TiboChanges)
        .values({ userId, key })
        .onConflictDoNothing()
        .returning({ key: TiboChanges.key });
      if (claimed.length === 0) {
        const [made] = yield* tx.select({ result: TiboChanges.result }).from(TiboChanges).where(at(userId, key));
        return (made?.result ?? null) as A;
      }
      const result = yield* body(tx);
      yield* tx.update(TiboChanges).set({ result }).where(at(userId, key));
      return result;
    }),
  );
});

/** What a change answered, or null when it was never made. */
export const findChange = Effect.fn("findChange")(function* (userId: string, key: string) {
  const db = yield* Database;
  const [row] = yield* db
    .select({ result: TiboChanges.result })
    .from(TiboChanges)
    .where(at(userId, key))
    .pipe(orDieOnDbError);
  return row ? { result: row.result ?? null } : null;
});

export const pruneChanges = Effect.fn("pruneChanges")(function* () {
  const db = yield* Database;
  const rows = yield* db
    .delete(TiboChanges)
    .where(lt(TiboChanges.createdAt, new Date(Date.now() - KEEP_MS)))
    .returning({ key: TiboChanges.key })
    .pipe(orDieOnDbError);
  return rows.length;
});
