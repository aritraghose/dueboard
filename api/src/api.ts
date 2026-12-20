import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { RuntimeContext } from "alchemy";
import type { HttpEffect } from "alchemy/Http";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as HttpHeaders from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { RpcSerialization, RpcServer } from "effect/rpc";
import type * as Scope from "effect/Scope";
import { Auth } from "./auth.ts";
import { Hyperdrive } from "./database.ts";
import { DEV_PORTS } from "./dev-ports.ts";
import { AuthAccounts } from "./domain/account/account.ts";
import * as AskService from "./domain/ask/ask.ts";
import { Database } from "./domain/core/database.ts";
import { RateLimiter } from "./domain/core/rate-limiter.ts";
import * as SessionsService from "./domain/sessions/sessions.ts";
import { AiQuota } from "./domain/usage/usage.ts";
import { apiHandlers } from "./handlers.ts";
import { bindingProps, LIMITS } from "./limits.ts";
import {
  AI_MONTHLY_MESSAGE_QUOTA_DEFAULT,
  ApiRpcs,
  Authentication,
  CurrentUser,
  OptionalAuthentication,
  TooManyRequests,
  Unauthorized,
  Viewer,
} from "./rpc.ts";
import { relations } from "./schema.ts";

// Neon scales to zero after 5 idle minutes and bills CU-hours while awake, so a frequent cron
// keeps it running nonstop. This sweep is a slow safety net; owners already settle their own
// expired sessions on read.
const SAFETY_NET_CRON = "17 */6 * * *";

// Destructive RPCs always verify the session against the database instead of the 60s cookie cache.
const LIVE_SESSION_RPCS = new Set(["DeleteAccount"]);
const COOKIE_SINK_HEADER = "x-dueboard-cookie-sink";

export default class ApiWorker extends Cloudflare.Workers.RpcWorker<ApiWorker>()(
  "ApiWorker",
  {
    main: import.meta.filename,
    workersDev: false,
    dev: { port: DEV_PORTS.ApiWorker },
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: true },
    },
    schema: ApiRpcs,
  },
  Effect.gen(function* () {
    const conn = yield* Cloudflare.Hyperdrive.Connect(Hyperdrive);
    const db = yield* Drizzle.Postgres(conn.connectionString, { relations });

    const rateLimit = (spec: (typeof LIMITS)[keyof typeof LIMITS]) =>
      Cloudflare.RateLimit(spec.name, bindingProps(spec));
    const rpcLimit = yield* rateLimit(LIMITS.rpc);
    const connectionRequestLimit = yield* rateLimit(LIMITS.connectionRequest);
    const peopleSearchLimit = yield* rateLimit(LIMITS.peopleSearch);
    const publicReadLimit = yield* rateLimit(LIMITS.publicRead);

    const monthlyMessages = yield* Config.Int("AI_MONTHLY_MESSAGE_QUOTA").pipe(
      Config.withDefault(AI_MONTHLY_MESSAGE_QUOTA_DEFAULT),
    );
    const aiQuota = Layer.succeed(AiQuota, { monthlyMessages });

    yield* Cloudflare.Workers.cron(SAFETY_NET_CRON, () =>
      SessionsService.sweepExpiredSessions().pipe(
        Effect.tap((completed) => (completed > 0 ? Effect.log(`Session sweep completed ${completed}`) : Effect.void)),
        Effect.catchCause((cause) => Effect.logError("Session sweep failed", cause)),
        Effect.andThen(
          AskService.pruneAskQuestions().pipe(
            Effect.tap((deleted) => (deleted > 0 ? Effect.log(`Ask prune deleted ${deleted}`) : Effect.void)),
            Effect.catchCause((cause) => Effect.logError("Ask prune failed", cause)),
          ),
        ),
        Effect.provideService(Database, db),
      ),
    );

    const auth = yield* Auth;
    const pendingCookies = new Map<string, string[]>();
    const sessionFrom = (headers: unknown, disableCookieCache = false) =>
      Effect.gen(function* () {
        const raw = headers as Record<string, string | undefined>;
        const sinkId = raw[COOKIE_SINK_HEADER];
        const requestHeaders = new Headers(headers as Record<string, string>);
        requestHeaders.delete(COOKIE_SINK_HEADER);
        const instance = yield* auth.auth;
        const fetch = (live: boolean) =>
          Effect.promise(() =>
            instance.api.getSession({
              headers: requestHeaders,
              ...(live ? { query: { disableCookieCache: true } } : {}),
              returnHeaders: true,
            }),
          ).pipe(
            Effect.map(({ headers: responseHeaders, response }) => {
              const sink = sinkId ? pendingCookies.get(sinkId) : undefined;
              if (sink) sink.push(...responseHeaders.getSetCookie());
              return response;
            }),
          );
        const session = yield* fetch(disableCookieCache);
        if (!disableCookieCache && session && !session.user.username) {
          return yield* fetch(true);
        }
        return session;
      });
    const tooManyRequests = new TooManyRequests({
      message: "Too many requests. Please wait a minute and try again.",
    });
    const guarded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchDefect((defect) =>
          Effect.logError("RPC failed", defect).pipe(Effect.andThen(Effect.die(new Error("Internal server error")))),
        ),
        Effect.provide(RuntimeContext.phantom),
      );
    const authentication = Layer.succeed(Authentication, (effect, { headers, rpc }) =>
      Effect.gen(function* () {
        const session = yield* sessionFrom(headers, LIVE_SESSION_RPCS.has(rpc._tag));
        if (!session) {
          return yield* new Unauthorized({ message: "Sign in to continue." });
        }
        if (!session.user.username) {
          return yield* new Unauthorized({ message: "Choose a username to continue." });
        }
        const { success } = yield* rpcLimit.limit({ key: session.user.id }).pipe(Effect.orDie);
        if (!success) return yield* tooManyRequests;
        return yield* Effect.provideService(effect, CurrentUser, {
          id: session.user.id,
          username: session.user.username,
        });
      }).pipe(guarded),
    );

    const optionalAuthentication = Layer.succeed(OptionalAuthentication, (effect, { headers }) =>
      Effect.gen(function* () {
        const session = yield* sessionFrom(headers);
        const user = session?.user.username ? { id: session.user.id, username: session.user.username } : null;
        const ip = (headers as Record<string, string | undefined>)["cf-connecting-ip"] ?? "unknown";
        const { success } = yield* (user ? rpcLimit.limit({ key: user.id }) : publicReadLimit.limit({ key: ip })).pipe(
          Effect.orDie,
        );
        if (!success) return yield* tooManyRequests;
        return yield* Effect.provideService(effect, Viewer, { user });
      }).pipe(guarded),
    );

    const rateLimiter = Layer.succeed(RateLimiter, {
      allow: (limit, userId) =>
        limit === "relay"
          ? Effect.succeed(false)
          : (limit === "connectionRequest" ? connectionRequestLimit : peopleSearchLimit).limit({ key: userId }).pipe(
              Effect.map(({ success }) => success),
              Effect.orDie,
              Effect.provide(RuntimeContext.phantom),
            ),
    });

    const authAccounts = Layer.succeed(AuthAccounts, {
      deleteUser: (userId) =>
        Effect.gen(function* () {
          const instance = yield* auth.auth;
          const context = yield* Effect.promise(() => instance.$context);
          yield* Effect.promise(() => context.internalAdapter.deleteUser(userId));
        }).pipe(Effect.provide(RuntimeContext.phantom)),
    });

    const handlers = ApiRpcs.toLayer(apiHandlers).pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(Database, db), rateLimiter, authAccounts, aiQuota)),
    );

    type Requirements = RuntimeContext | Scope.Scope;
    const serve: Effect.Effect<HttpEffect<Requirements>, never, Requirements> = Effect.gen(function* () {
      const rpc = yield* RpcServer.toHttpEffect(ApiRpcs);
      return Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const path = new URL(request.url, "http://localhost").pathname;
        if (path === "/api/auth" || path.startsWith("/api/auth/")) {
          return yield* auth.fetch;
        }
        const sinkId = crypto.randomUUID();
        const setCookies: string[] = [];
        pendingCookies.set(sinkId, setCookies);
        const modified = request.modify({
          headers: HttpHeaders.set(request.headers, COOKIE_SINK_HEADER, sinkId),
        });
        const response = yield* Effect.provideService(rpc, HttpServerRequest, modified).pipe(
          Effect.ensuring(Effect.sync(() => pendingCookies.delete(sinkId))),
        );
        return setCookies.length > 0
          ? HttpServerResponse.mergeCookies(response, Cookies.fromSetCookie(setCookies))
          : response;
      });
    }).pipe(
      Effect.provide(Layer.mergeAll(handlers, authentication, optionalAuthentication, RpcSerialization.layerJson)),
    );
    return serve;
  }).pipe(
    Effect.provide(Auth.layer),
    Effect.provide(Cloudflare.Workers.CronEventSourceLive),
    Effect.provide(Cloudflare.Workers.RateLimitBinding),
    Effect.provide(Cloudflare.Hyperdrive.ConnectBinding),
  ),
) {}
