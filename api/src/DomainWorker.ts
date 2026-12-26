import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { RuntimeContext } from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import { Rpc, RpcMessage } from "effect/rpc";
import * as Schema from "effect/Schema";
import { Hyperdrive } from "./database.ts";
import { DEV_PORTS } from "./dev-ports.ts";
import { AuthAccounts } from "./domain/account/account.ts";
import * as AskService from "./domain/ask/ask.ts";
import { ASK_ANSWER_MAX_LENGTH, ASK_QUESTION_MAX_LENGTH } from "./domain/ask/ask-constants.ts";
import { Database, type Executor } from "./domain/core/database.ts";
import { RateLimiter } from "./domain/core/rate-limiter.ts";
import { AI_UNITS_PER_CHARGE_MAX, type AiUsage, AiUsageReason, Id, RelayStatus } from "./domain/model.ts";
import * as RelayService from "./domain/relays/relays.ts";
import * as SessionsService from "./domain/sessions/sessions.ts";
import { findChange, makeOnce, pruneChanges } from "./domain/tibo/changes.ts";
import * as TiboService from "./domain/tibo/tibo.ts";
import { TIBO_CHANGE_KEY_MAX } from "./domain/tibo/tibo-constants.ts";
import * as UsageService from "./domain/usage/usage.ts";
import { AiQuota } from "./domain/usage/usage.ts";
import { type AiUsageJson, type DomainError, type DomainResult, TIBO_RPCS, type TiboRpc } from "./domain-client.ts";
import { apiHandlers } from "./handlers.ts";
import { bindingProps, LIMITS } from "./limits.ts";
import { AI_MONTHLY_MESSAGE_QUOTA_DEFAULT, ApiRpcs, CurrentUser, Viewer } from "./rpc.ts";
import { relations } from "./schema.ts";

const TIBO_WIPE_BATCH = 50;
const TIBO_EVENT_BATCH = 200;
const TIBO_LAST_ACTIVE_BATCH = 200;

const Units = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: AI_UNITS_PER_CHARGE_MAX }));
const Ref = Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)));
const ChangeKey = Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(TIBO_CHANGE_KEY_MAX)));
const UserIds = Schema.Array(Id).check(Schema.isMaxLength(TIBO_WIPE_BATCH));
const LastActiveUserIds = Schema.Array(Id).check(Schema.isMaxLength(TIBO_LAST_ACTIVE_BATCH));
const EventIds = Schema.Array(Id).check(Schema.isMaxLength(TIBO_EVENT_BATCH));
const AskUsername = Schema.String.check(Schema.isMaxLength(64));
const AskVisitor = Schema.NullOr(Id);
const AskQuestionText = Schema.String.check(Schema.isMaxLength(ASK_QUESTION_MAX_LENGTH));
const AskAnswerText = Schema.String.check(Schema.isMaxLength(ASK_ANSWER_MAX_LENGTH));

const usageJson = (usage: AiUsage): AiUsageJson => ({
  used: usage.used,
  limit: usage.limit,
  remaining: usage.remaining,
  period: usage.period,
  resetsAt: usage.resetsAt.toISOString(),
});

export default class DomainWorker extends Cloudflare.Worker<DomainWorker>()(
  "DomainWorker",
  {
    main: import.meta.filename,
    workersDev: false,
    dev: { port: DEV_PORTS.DomainWorker },
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: true },
    },
  },
  Effect.gen(function* () {
    const conn = yield* Cloudflare.Hyperdrive.Connect(Hyperdrive);
    const db = yield* Drizzle.Postgres(conn.connectionString, { relations });

    const monthlyMessages = yield* Config.Int("AI_MONTHLY_MESSAGE_QUOTA").pipe(
      Config.withDefault(AI_MONTHLY_MESSAGE_QUOTA_DEFAULT),
    );
    const relayLimit = yield* Cloudflare.RateLimit(LIMITS.relay.name, bindingProps(LIMITS.relay));
    const services = Layer.mergeAll(
      Layer.succeed(Database, db),
      Layer.succeed(AiQuota, { monthlyMessages }),
      Layer.succeed(RateLimiter, {
        allow: (limit, userId) =>
          limit === "relay"
            ? relayLimit.limit({ key: userId }).pipe(
                Effect.map(({ success }) => success),
                Effect.orDie,
                Effect.provide(RuntimeContext.phantom),
              )
            : Effect.succeed(false),
      }),
      Layer.succeed(AuthAccounts, {
        deleteUser: () => Effect.die(new Error("Tibo can't delete accounts")),
      }),
    );

    const exec = <A, E>(effect: Effect.Effect<A, E, Database | AiQuota | RateLimiter>) =>
      effect.pipe(
        Effect.provide(services),
        Effect.catchDefect((defect) =>
          Effect.logError("Domain call failed", defect).pipe(
            Effect.andThen(Effect.die(new Error("Internal server error"))),
          ),
        ),
        Effect.provide(RuntimeContext.phantom),
      );

    const result = <A, E>(effect: Effect.Effect<A, E, Database | AiQuota | RateLimiter>) =>
      exec(
        effect.pipe(
          Effect.map((value): DomainResult => ({ ok: true, value: value ?? null })),
          Effect.catch((error) => Effect.succeed<DomainResult>({ ok: false, error: errorOf(plain(error)) })),
        ),
      );
    const actor = (userId: string) => Schema.decodeUnknownEffect(Id)(userId).pipe(Effect.orDie);

    /** Runs `effect` inside `tx`, so what it changes and the key are saved together. */
    const within = <A, E, R>(tx: Executor, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Database, tx as typeof db));
    const once = <A, E>(
      userId: string,
      key: string | undefined,
      effect: Effect.Effect<A, E, Database | AiQuota | RateLimiter>,
    ): Effect.Effect<A, E, Database | AiQuota | RateLimiter> =>
      Schema.decodeUnknownEffect(ChangeKey)(key ?? null).pipe(
        Effect.orDie,
        Effect.flatMap((known) =>
          known === null
            ? effect
            : (makeOnce(userId, known, (tx) => within(tx, effect)) as Effect.Effect<
                A,
                E,
                Database | AiQuota | RateLimiter
              >),
        ),
      );

    let nextRequestId = 0;

    return {
      run: (actorUserId: string, name: TiboRpc, payload: unknown, key?: string) =>
        Effect.gen(function* () {
          if (!TIBO_RPCS.includes(name) || !ApiRpcs.requests.has(name)) {
            return {
              ok: false,
              error: { tag: "NotAllowed", message: `${name} isn't available to Tibo.` },
            } satisfies DomainResult;
          }
          const rpc = ApiRpcs.requests.get(name) as Rpc.AnyWithProps;
          const decoded = yield* Schema.decodeUnknownEffect(rpc.payloadSchema as Schema.Codec<unknown, unknown>)(
            payload,
          ).pipe(Effect.mapError((error) => ({ tag: "InvalidInput", message: error.message })));
          // Built per call: handlers cached at init stalled Tibo's first run() after a cold start for minutes.
          // They read the database while they're built, so a keyed change gets them built inside its transaction.
          const answer = Effect.gen(function* () {
            const database = yield* Database;
            const handlers = yield* ApiRpcs.toHandlers(apiHandlers).pipe(
              Effect.provide(Layer.merge(services, Layer.succeed(Database, database))),
            );
            const handler = yield* ApiRpcs.accessHandler(name).pipe(
              Effect.provide(handlers),
            ) as unknown as Effect.Effect<AnyHandler>;
            const value = yield* handler(decoded, {
              client: new Rpc.ServerClient(0),
              requestId: RpcMessage.RequestId(++nextRequestId),
              headers: Headers.empty,
            }).pipe(
              Effect.provideService(CurrentUser, { id: actorUserId, username: "" }),
              Effect.provideService(Viewer, { user: { id: actorUserId, username: "" } }),
            );
            return yield* Schema.encodeUnknownEffect(rpc.successSchema as Schema.Codec<unknown, unknown>)(value).pipe(
              Effect.orDie,
            );
          });
          const outcome = yield* once(actorUserId, key, answer).pipe(
            Effect.map((value) => ({ ok: true as const, value: value ?? null })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
          if (outcome.ok) return outcome satisfies DomainResult;
          const error = yield* Schema.encodeUnknownEffect(rpc.errorSchema as Schema.Codec<unknown, unknown>)(
            outcome.error,
          ).pipe(Effect.orDie);
          return { ok: false, error: errorOf(error) } satisfies DomainResult;
        }).pipe(
          Effect.catch((error) => Effect.succeed({ ok: false, error } satisfies DomainResult)),
          exec,
        ),

      changeMade: (actorUserId: string, key: string) =>
        exec(
          findChange(actorUserId, key).pipe(
            Effect.map((found) => (found ? { made: true as const, value: found.result } : { made: false as const })),
          ),
        ),

      usageGet: (userId: string) =>
        exec(
          Schema.decodeUnknownEffect(Id)(userId).pipe(
            Effect.flatMap(UsageService.getUsage),
            Effect.map(usageJson),
            Effect.orDie,
          ),
        ),
      usageCheck: (userId: string, units: number) =>
        exec(
          Effect.all({
            userId: Schema.decodeUnknownEffect(Id)(userId),
            units: Schema.decodeUnknownEffect(Units)(units),
          }).pipe(
            Effect.flatMap(({ userId, units }) => UsageService.checkUsage(userId, units)),
            Effect.map(({ allowed, usage }) => ({ allowed, usage: usageJson(usage) })),
            Effect.orDie,
          ),
        ),
      usageRecord: (userId: string, units: number, reason: AiUsageReason, ref: string | null, key?: string) =>
        exec(
          Effect.all({
            userId: Schema.decodeUnknownEffect(Id)(userId),
            units: Schema.decodeUnknownEffect(Units)(units),
            reason: Schema.decodeUnknownEffect(AiUsageReason)(reason),
            ref: Schema.decodeUnknownEffect(Ref)(ref),
          }).pipe(
            Effect.flatMap(({ userId, units, reason, ref }) =>
              once(userId, key, UsageService.recordUsage(userId, units, reason, ref).pipe(Effect.map(usageJson))),
            ),
            Effect.orDie,
          ),
        ),
      usageChargeSplit: (
        userA: string,
        userB: string,
        unitsEach: number,
        reason: AiUsageReason,
        ref: string | null,
        key?: string,
      ) =>
        exec(
          Effect.all({
            userA: Schema.decodeUnknownEffect(Id)(userA),
            userB: Schema.decodeUnknownEffect(Id)(userB),
            unitsEach: Schema.decodeUnknownEffect(Units)(unitsEach),
            reason: Schema.decodeUnknownEffect(AiUsageReason)(reason),
            ref: Schema.decodeUnknownEffect(Ref)(ref),
          }).pipe(
            Effect.flatMap(({ userA, userB, unitsEach, reason, ref }) =>
              once(
                userA,
                key,
                UsageService.chargeSplit(userA, userB, unitsEach, reason, ref).pipe(Effect.as({ ok: true as const })),
              ),
            ),
            Effect.orDie,
          ),
        ),

      relayCheck: (fromUserId: string, to: string) =>
        result(actor(fromUserId).pipe(Effect.flatMap((id) => RelayService.checkRelay(id, to)))),
      relaySend: (fromUserId: string, toUsername: string, message: string, key?: string) =>
        result(
          actor(fromUserId).pipe(
            Effect.flatMap((id) => once(id, key, RelayService.sendRelay(id, { toUsername, message }))),
          ),
        ),
      relayGet: (actorId: string, relayId: string) =>
        result(actor(actorId).pipe(Effect.flatMap((id) => RelayService.getRelay(id, relayId)))),
      relayDelivered: (actorId: string, relayId: string) =>
        result(actor(actorId).pipe(Effect.flatMap((id) => RelayService.markRelayDelivered(id, relayId)))),
      relayHold: (actorId: string, relayId: string) =>
        result(actor(actorId).pipe(Effect.flatMap((id) => RelayService.holdRelay(id, relayId)))),
      relayAnswer: (actorId: string, relayId: string, answer: string, key?: string) =>
        result(
          actor(actorId).pipe(Effect.flatMap((id) => once(id, key, RelayService.answerRelay(id, relayId, answer)))),
        ),
      relayDecline: (actorId: string, relayId: string, key?: string) =>
        result(actor(actorId).pipe(Effect.flatMap((id) => once(id, key, RelayService.declineRelay(id, relayId))))),
      relayAck: (actorId: string, relayId: string, status: string) =>
        result(
          Effect.all({
            id: actor(actorId),
            status: Schema.decodeUnknownEffect(RelayStatus)(status).pipe(Effect.orDie),
          }).pipe(Effect.flatMap(({ id, status }) => RelayService.ackRelay(id, relayId, status))),
        ),
      relayList: (actorId: string) => result(actor(actorId).pipe(Effect.flatMap((id) => RelayService.listRelays(id)))),
      relayExpireNow: (actorId: string, relayId: string) =>
        result(actor(actorId).pipe(Effect.flatMap((id) => RelayService.expireRelayNow(id, relayId)))),
      relaySweep: () => exec(RelayService.sweepRelays().pipe(Effect.map((relays) => ({ relays })))),

      askPrepare: (username: string, visitorUserId: string | null) =>
        exec(
          Effect.all({
            username: Schema.decodeUnknownEffect(AskUsername)(username),
            visitor: Schema.decodeUnknownEffect(AskVisitor)(visitorUserId),
          }).pipe(
            Effect.flatMap(({ username, visitor }) => AskService.prepareAsk(username, visitor)),
            Effect.orDie,
          ),
        ),
      askRecord: (
        username: string,
        visitorUserId: string | null,
        question: string,
        answer: string,
        threadId?: string,
      ) =>
        exec(
          Effect.all({
            username: Schema.decodeUnknownEffect(AskUsername)(username),
            visitor: Schema.decodeUnknownEffect(AskVisitor)(visitorUserId),
            question: Schema.decodeUnknownEffect(AskQuestionText)(question),
            answer: Schema.decodeUnknownEffect(AskAnswerText)(answer),
            thread: Schema.decodeUnknownEffect(Schema.NullOr(Id))(threadId ?? null),
          }).pipe(
            Effect.flatMap(({ username, visitor, question, answer, thread }) =>
              AskService.recordAsk(username, visitor, question, answer, thread),
            ),
            Effect.as({ ok: true as const }),
            Effect.orDie,
          ),
        ),

      tiboProfile: (userId: string) =>
        exec(Schema.decodeUnknownEffect(Id)(userId).pipe(Effect.flatMap(TiboService.getTiboProfile), Effect.orDie)),
      tiboTurn: (userId: string, units: number) =>
        exec(
          Effect.all({
            userId: Schema.decodeUnknownEffect(Id)(userId),
            units: Schema.decodeUnknownEffect(Units)(units),
          }).pipe(
            Effect.flatMap(({ userId, units }) => TiboService.getTiboTurnContext(userId, units)),
            Effect.map(({ allowed, usage, profile }) => ({ allowed, usage: usageJson(usage), profile })),
            Effect.orDie,
          ),
        ),
      tiboProactive: (userId: string) =>
        exec(Schema.decodeUnknownEffect(Id)(userId).pipe(Effect.flatMap(TiboService.getTiboProactive), Effect.orDie)),
      tiboSetUnread: (userId: string, unread: boolean) =>
        exec(
          Effect.all({
            userId: Schema.decodeUnknownEffect(Id)(userId),
            unread: Schema.decodeUnknownEffect(Schema.Boolean)(unread),
          }).pipe(
            Effect.flatMap(({ userId, unread }) => TiboService.setTiboUnread(userId, unread)),
            Effect.as({ ok: true as const }),
            Effect.orDie,
          ),
        ),
      tiboLastActive: (userId: string) =>
        exec(
          Schema.decodeUnknownEffect(Id)(userId).pipe(
            Effect.flatMap(TiboService.getLastActiveAt),
            Effect.map((lastActiveAt) => ({ lastActiveAt })),
            Effect.orDie,
          ),
        ),
      tiboLastActiveBatch: (userIds: readonly string[]) =>
        exec(
          Schema.decodeUnknownEffect(LastActiveUserIds)(userIds).pipe(
            Effect.flatMap(TiboService.getLastActiveAtBatch),
            Effect.map((lastActiveByUser) => ({ lastActiveByUser })),
            Effect.orDie,
          ),
        ),
      pendingTiboEvents: () =>
        exec(TiboService.pendingTiboEvents(TIBO_EVENT_BATCH).pipe(Effect.map((events) => ({ events })))),
      tiboEventsDone: (ids: readonly string[]) =>
        exec(
          Schema.decodeUnknownEffect(EventIds)(ids).pipe(
            Effect.flatMap(TiboService.clearTiboEvents),
            Effect.as({ ok: true as const }),
            Effect.orDie,
          ),
        ),
      pendingWipes: () =>
        exec(TiboService.pendingTiboWipes(TIBO_WIPE_BATCH).pipe(Effect.map((userIds) => ({ userIds })))),
      wipesDone: (userIds: readonly string[]) =>
        exec(
          Schema.decodeUnknownEffect(UserIds)(userIds).pipe(
            Effect.flatMap(TiboService.clearTiboWipes),
            Effect.as({ ok: true as const }),
            Effect.orDie,
          ),
        ),
      maintenanceSweep: () =>
        exec(
          Effect.gen(function* () {
            const sessionsCompleted = yield* SessionsService.sweepExpiredSessions().pipe(
              Effect.tap((completed) =>
                completed > 0 ? Effect.log(`Session sweep completed ${completed}`) : Effect.void,
              ),
              Effect.catchCause((cause) => Effect.logError("Session sweep failed", cause).pipe(Effect.as(0))),
            );
            const askPruned = yield* AskService.pruneAskQuestions().pipe(
              Effect.tap((deleted) => (deleted > 0 ? Effect.log(`Ask prune deleted ${deleted}`) : Effect.void)),
              Effect.catchCause((cause) => Effect.logError("Ask prune failed", cause).pipe(Effect.as(0))),
            );
            yield* pruneChanges().pipe(
              Effect.catchCause((cause) => Effect.logError("Tibo change prune failed", cause).pipe(Effect.as(0))),
            );
            return { sessionsCompleted, askPruned };
          }),
        ),
    };
  }).pipe(Effect.provide(Cloudflare.Workers.RateLimitBinding), Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
) {}

type AnyHandler = (
  payload: unknown,
  options: { client: Rpc.ServerClient; requestId: RpcMessage.RequestId; headers: Headers.Headers },
) => Effect.Effect<unknown, unknown, CurrentUser | Viewer>;

function plain(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return { _tag: "Error", message: String(error) };
  const { _tag, message, ...fields } = error as Record<string, unknown>;
  return { _tag, message, ...(JSON.parse(JSON.stringify(fields)) as Record<string, unknown>) };
}

function errorOf(encoded: unknown): DomainError {
  const { _tag, message, ...details } = (encoded ?? {}) as Record<string, unknown>;
  return {
    tag: typeof _tag === "string" ? _tag : "Error",
    message: typeof message === "string" ? message : "Something went wrong.",
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}
