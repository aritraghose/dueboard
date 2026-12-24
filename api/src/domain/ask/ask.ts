import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import {
  AskDocuments,
  AskQuestions,
  type AskSettingsRow,
  AskSettingsTable,
  AskUsage,
  Blocks,
  UserSettings,
} from "../../schema.ts";
import { AuthUsers } from "../core/auth-users.ts";
import { Database, type Executor, newId, orDieOnDbError, transaction } from "../core/database.ts";
import { decodeInput, InvalidInput, UserNotFound } from "../core/model.ts";
import { Person, UsernameRef } from "../social/model.ts";
import { normalizeUsername } from "../social/social-rules.ts";
import { timeZoneOf } from "../usage/usage.ts";
import { nextResetAt, periodOf } from "../usage/usage-rules.ts";
import {
  ASK_ANSWER_MAX_LENGTH,
  ASK_DOCUMENTS_MAX,
  ASK_MONTHLY_ANSWER_CAP_DEFAULT,
  ASK_QUESTION_MAX_LENGTH,
  ASK_QUESTIONS_LIST_LIMIT,
  ASK_SIGNED_IN_MONTHLY_ANSWERS,
} from "./ask-constants.ts";
import { type AskGate, askGate, askRetentionCutoff, cleanAskText, groupAskThreads } from "./ask-rules.ts";
import {
  AddAskDocumentInput,
  AskConversation,
  AskDocument,
  AskDocumentLimit,
  AskDocumentNotFound,
  AskDocumentRef,
  AskPage,
  AskSettings,
  AskSettingsPatch,
} from "./model.ts";

const findOwner = (db: Executor, input: string) =>
  Effect.gen(function* () {
    const username = normalizeUsername(input);
    if (!username) return null;
    const [row] = yield* db
      .select({ id: AuthUsers.id, name: AuthUsers.name, image: AuthUsers.image, username: AuthUsers.username })
      .from(AuthUsers)
      .where(eq(AuthUsers.username, username))
      .pipe(orDieOnDbError);
    return row ?? null;
  });

const blocksBetween = (db: Executor, a: string, b: string) =>
  db
    .select({ blockerId: Blocks.blockerId })
    .from(Blocks)
    .where(
      or(and(eq(Blocks.blockerId, a), eq(Blocks.blockedId, b)), and(eq(Blocks.blockerId, b), eq(Blocks.blockedId, a))),
    )
    .pipe(
      orDieOnDbError,
      Effect.map((rows) => ({
        aBlockedB: rows.some((row) => row.blockerId === a),
        bBlockedA: rows.some((row) => row.blockerId === b),
      })),
    );

const settingsRow = (db: Executor, userId: string) =>
  db
    .select()
    .from(AskSettingsTable)
    .where(eq(AskSettingsTable.userId, userId))
    .pipe(
      orDieOnDbError,
      Effect.map(([row]): AskSettingsRow | null => row ?? null),
    );

const answersThisMonth = (db: Executor, userId: string, now: Date) =>
  Effect.gen(function* () {
    const timeZone = yield* timeZoneOf(db, userId);
    const period = periodOf(now, timeZone);
    const [row] = yield* db
      .select({ loggedOut: AskUsage.answers, signedIn: AskUsage.signedInAnswers })
      .from(AskUsage)
      .where(and(eq(AskUsage.userId, userId), eq(AskUsage.period, period)))
      .pipe(orDieOnDbError);
    return { loggedOut: row?.loggedOut ?? 0, signedIn: row?.signedIn ?? 0, resetsAt: nextResetAt(now, timeZone) };
  });

const documentsOf = (db: Executor, userId: string) =>
  db
    .select()
    .from(AskDocuments)
    .where(eq(AskDocuments.userId, userId))
    .orderBy(AskDocuments.createdAt, AskDocuments.id)
    .pipe(orDieOnDbError);

export const getAskSettings = Effect.fn("getAskSettings")(function* (userId: string) {
  const db = yield* Database;
  const row = yield* settingsRow(db, userId);
  const usage = yield* answersThisMonth(db, userId, new Date());
  return new AskSettings({
    enabled: row?.enabled ?? false,
    instructions: row?.instructions ?? "",
    sharedContext: row?.sharedContext ?? "",
    monthlyAnswerCap: row?.monthlyAnswerCap ?? ASK_MONTHLY_ANSWER_CAP_DEFAULT,
    poolUsed: usage.loggedOut,
    signedInUsed: usage.signedIn,
    resetsAt: usage.resetsAt,
    documents: (yield* documentsOf(db, userId)).map(
      (row) => new AskDocument({ id: row.id, name: row.name, text: row.text, createdAt: row.createdAt }),
    ),
  });
});

export const updateAskSettings = Effect.fn("updateAskSettings")(function* (userId: string, patch: AskSettingsPatch) {
  const decoded = yield* decodeInput(AskSettingsPatch)(patch);
  const values = {
    ...decoded,
    ...(decoded.instructions === undefined ? {} : { instructions: cleanAskText(decoded.instructions) }),
    ...(decoded.sharedContext === undefined ? {} : { sharedContext: cleanAskText(decoded.sharedContext) }),
  };
  if (Object.keys(values).length > 0) {
    const db = yield* Database;
    yield* db
      .insert(AskSettingsTable)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: AskSettingsTable.userId, set: values })
      .pipe(orDieOnDbError);
  }
  return yield* getAskSettings(userId);
});

export const addAskDocument = Effect.fn("addAskDocument")(function* (userId: string, input: AddAskDocumentInput) {
  const { name, text } = yield* decodeInput(AddAskDocumentInput)(input);
  const clean = cleanAskText(text);
  if (clean.length === 0) return yield* new InvalidInput({ message: "That file has no text to keep." });
  const db = yield* Database;
  yield* transaction(db, (tx) =>
    Effect.gen(function* () {
      yield* tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ask-documents:${userId}`}))`);
      const existing = yield* documentsOf(tx, userId);
      if (existing.length >= ASK_DOCUMENTS_MAX) {
        return yield* new AskDocumentLimit({
          message: `Your Ask page can keep ${ASK_DOCUMENTS_MAX} files. Remove one to add another.`,
        });
      }
      yield* tx.insert(AskDocuments).values({ id: newId(), userId, name, text: clean });
    }),
  );
  return yield* getAskSettings(userId);
});

export const deleteAskDocument = Effect.fn("deleteAskDocument")(function* (userId: string, input: AskDocumentRef) {
  const { id } = yield* decodeInput(AskDocumentRef)(input);
  const db = yield* Database;
  const deleted = yield* db
    .delete(AskDocuments)
    .where(and(eq(AskDocuments.id, id), eq(AskDocuments.userId, userId)))
    .returning({ id: AskDocuments.id })
    .pipe(orDieOnDbError);
  if (deleted.length === 0) return yield* new AskDocumentNotFound({ message: "That file is already gone." });
  return yield* getAskSettings(userId);
});

export const listAskConversations = Effect.fn("listAskConversations")(function* (userId: string) {
  const db = yield* Database;
  const kept = and(eq(AskQuestions.userId, userId), gte(AskQuestions.createdAt, askRetentionCutoff(new Date())));
  const select = () =>
    db
      .select({
        id: AskQuestions.id,
        threadId: AskQuestions.threadId,
        askerId: AskQuestions.askerId,
        question: AskQuestions.question,
        answer: AskQuestions.answer,
        createdAt: AskQuestions.createdAt,
        askerUsername: AuthUsers.username,
        askerName: AuthUsers.name,
        askerImage: AuthUsers.image,
      })
      .from(AskQuestions)
      .leftJoin(AuthUsers, eq(AuthUsers.id, AskQuestions.askerId));
  const newestFirst = [desc(AskQuestions.createdAt), desc(AskQuestions.id)] as const;
  const recent = yield* select()
    .where(kept)
    .orderBy(...newestFirst)
    .limit(ASK_QUESTIONS_LIST_LIMIT)
    .pipe(orDieOnDbError);

  // The limit can cut a thread in half, so the threads it reached are read whole.
  let rows = recent;
  const threadIds = [...new Set(recent.flatMap((row) => row.threadId ?? []))];
  if (recent.length === ASK_QUESTIONS_LIST_LIMIT && threadIds.length > 0) {
    const whole = yield* select()
      .where(and(kept, inArray(AskQuestions.threadId, threadIds)))
      .orderBy(...newestFirst)
      .pipe(orDieOnDbError);
    const seen = new Set(recent.map((row) => row.id));
    rows = [...recent, ...whole.filter((row) => !seen.has(row.id))];
  }

  return groupAskThreads(rows).map(({ id, rows: thread }) => {
    const [first] = thread;
    return new AskConversation({
      id,
      asker:
        first?.askerUsername && first.askerName !== null
          ? new Person({ username: first.askerUsername, name: first.askerName, image: first.askerImage })
          : null,
      exchanges: thread.map(({ id, question, answer, createdAt }) => ({ id, question, answer, createdAt })),
    });
  });
});

export const getAskPage = Effect.fn("getAskPage")(function* (viewerId: string | null, input: UsernameRef) {
  const { username } = yield* decodeInput(UsernameRef)(input);
  const db = yield* Database;
  const owner = yield* findOwner(db, username);
  const notFound = new UserNotFound({ message: `There's no one called @${username.replace(/^@/, "")}.`, username });
  if (!owner?.username) return yield* notFound;
  const blocks = viewerId !== null && viewerId !== owner.id ? yield* blocksBetween(db, viewerId, owner.id) : null;
  if (blocks?.bBlockedA) return yield* notFound;
  const blocked = blocks?.aBlockedB ?? false;
  const row = yield* settingsRow(db, owner.id);
  const [colorRow] = yield* db
    .select({ color: UserSettings.color })
    .from(UserSettings)
    .where(eq(UserSettings.userId, owner.id))
    .pipe(orDieOnDbError);
  return new AskPage({
    person: new Person({ username: owner.username, name: owner.name, image: owner.image }),
    color: colorRow?.color ?? null,
    available: viewerId === owner.id || ((row?.enabled ?? false) && !blocked),
    enabled: row?.enabled ?? false,
    self: viewerId === owner.id,
  });
});

export interface AskOwnerContext {
  readonly name: string;
  readonly username: string;
  readonly instructions: string;
  readonly sharedContext: string;
  readonly documents: readonly { readonly name: string; readonly text: string }[];
}

export type AskPrepared =
  | { readonly ok: true; readonly owner: AskOwnerContext }
  | { readonly ok: false; readonly gate: Exclude<AskGate, "ok"> };

export const prepareAsk = Effect.fn("prepareAsk")(function* (username: string, visitorUserId: string | null) {
  const db = yield* Database;
  const owner = yield* findOwner(db, username);
  if (!owner?.username) return { ok: false, gate: "off" } as AskPrepared;
  const row = yield* settingsRow(db, owner.id);
  const blocks = visitorUserId !== null ? yield* blocksBetween(db, visitorUserId, owner.id) : null;
  const blocked = blocks !== null && (blocks.aBlockedB || blocks.bBlockedA);
  const usage = yield* answersThisMonth(db, owner.id, new Date());
  const gate = askGate({
    found: true,
    enabled: row?.enabled ?? false,
    blocked,
    self: visitorUserId === owner.id,
    ...(visitorUserId !== null
      ? { used: usage.signedIn, cap: ASK_SIGNED_IN_MONTHLY_ANSWERS }
      : { used: usage.loggedOut, cap: row?.monthlyAnswerCap ?? ASK_MONTHLY_ANSWER_CAP_DEFAULT }),
  });
  if (gate !== "ok") return { ok: false, gate } as AskPrepared;
  const documents = yield* documentsOf(db, owner.id);
  return {
    ok: true,
    owner: {
      name: owner.name,
      username: owner.username,
      // The owner can preview before saving any settings, so there may be no row yet.
      instructions: row?.instructions ?? "",
      sharedContext: row?.sharedContext ?? "",
      documents: documents.map((document) => ({ name: document.name, text: document.text })),
    },
  } as AskPrepared;
});

export const recordAsk = Effect.fn("recordAsk")(function* (
  username: string,
  visitorUserId: string | null,
  question: string,
  answer: string,
  threadId: string | null,
) {
  const db = yield* Database;
  const owner = yield* findOwner(db, username);
  if (!owner) return;
  const id = newId();
  yield* transaction(db, (tx) =>
    Effect.gen(function* () {
      // Ask answers never touch anyone's AI allowance. They count against the owner's Ask page, signed-in apart.
      const timeZone = yield* timeZoneOf(tx, owner.id);
      const added = visitorUserId === null ? { answers: 1, signedInAnswers: 0 } : { answers: 0, signedInAnswers: 1 };
      yield* tx
        .insert(AskUsage)
        .values({ userId: owner.id, period: periodOf(new Date(), timeZone), ...added })
        .onConflictDoUpdate({
          target: [AskUsage.userId, AskUsage.period],
          set: {
            answers: sql`${AskUsage.answers} + ${added.answers}`,
            signedInAnswers: sql`${AskUsage.signedInAnswers} + ${added.signedInAnswers}`,
            updatedAt: new Date(),
          },
        });
      const cleanQuestion = cleanAskText(question).slice(0, ASK_QUESTION_MAX_LENGTH);
      if (cleanQuestion.length === 0) return;
      yield* tx.insert(AskQuestions).values({
        id,
        userId: owner.id,
        askerId: visitorUserId,
        threadId,
        question: cleanQuestion,
        answer: answer.slice(0, ASK_ANSWER_MAX_LENGTH),
      });
    }),
  );
});

export const pruneAskQuestions = Effect.fn("pruneAskQuestions")(function* () {
  const db = yield* Database;
  const deleted = yield* db
    .delete(AskQuestions)
    .where(lt(AskQuestions.createdAt, askRetentionCutoff(new Date())))
    .returning({ id: AskQuestions.id })
    .pipe(orDieOnDbError);
  return deleted.length;
});

export const deleteAskQuestionsBetween = (tx: Executor, a: string, b: string) =>
  tx
    .delete(AskQuestions)
    .where(
      or(
        and(eq(AskQuestions.userId, a), eq(AskQuestions.askerId, b)),
        and(eq(AskQuestions.userId, b), eq(AskQuestions.askerId, a)),
      ),
    );
