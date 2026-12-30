import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";

/**
 * Sign-in without Google, for people and coding agents running the app under `alchemy dev`:
 * `GET /api/auth/dev/login/<user>?returnTo=/now`. See `notes/cloud-agents.md`.
 *
 * It hands out sessions without a password, so every lock here has to hold on its own:
 * - `devLoginPlugins` registers the route only under `alchemy dev` on a `dev_*` stage. Anywhere else the
 *   auth config is the same as without this file, and the path is a plain 404.
 * - It answers only on a loopback address, so a preview link to a dev server can't use it. (A tunnel that hides its own
 *   address could, so a dev server must never be made public.)
 * - It signs in only the users below, found by their fixed ids, never by anything in the request.
 */
export const DEV_USERS = {
  bea: { id: "test-relay-bea", name: "Bea Test", username: "beatest", email: "bea@dueboard.test" },
  cal: { id: "test-dev-cal", name: "Cal Test", username: "caltest", email: "cal@dueboard.test" },
} as const;

const DEFAULT_RETURN_TO = "/now";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const devLoginAllowed = ({ dev, stage }: { dev: boolean; stage: string }): boolean =>
  dev === true && stage.startsWith("dev_");

/** A path on this site, or `/now` for anything that could lead elsewhere. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || /[\\\u0000-\u001F\u007F]/.test(value)) {
    return DEFAULT_RETURN_TO;
  }
  const base = "http://localhost";
  if (!URL.canParse(value, base)) return DEFAULT_RETURN_TO;
  const url = new URL(value, base);
  // "/.//evil.com" parses to the path "//evil.com", which a browser would follow to another site.
  if (url.origin !== base || url.pathname.startsWith("//")) return DEFAULT_RETURN_TO;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Only a request made on this machine, and not one started by another website. */
export function isLocalRequest(request: Request | undefined): boolean {
  if (!request || !LOOPBACK_HOSTS.has(new URL(request.url).hostname)) return false;
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost !== null) {
    const forwarded = `http://${forwardedHost}`;
    if (!URL.canParse(forwarded) || !LOOPBACK_HOSTS.has(new URL(forwarded).hostname)) return false;
  }
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "none" || site === "same-origin";
}

const devLogin = () =>
  ({
    id: "dev-login",
    endpoints: {
      devLogin: createAuthEndpoint("/dev/login/:user", { method: "GET", requireRequest: true }, async (ctx) => {
        const key = ctx.params.user;
        if (!isLocalRequest(ctx.request) || !Object.hasOwn(DEV_USERS, key)) throw new APIError("NOT_FOUND");
        const account = DEV_USERS[key as keyof typeof DEV_USERS];

        const { internalAdapter } = ctx.context;
        let user = await internalAdapter.findUserById(account.id);
        if (!user) {
          try {
            user = await internalAdapter.createUser({ ...account, emailVerified: true }, { method: "dev-login" });
          } catch (error) {
            // Another first login may have created them a moment ago.
            user = await internalAdapter.findUserById(account.id);
            if (!user) throw error;
          }
        }
        if (!user) throw new APIError("INTERNAL_SERVER_ERROR");

        const session = await internalAdapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        throw ctx.redirect(safeReturnTo(ctx.query?.returnTo));
      }),
    },
  }) satisfies BetterAuthPlugin;

export const devLoginPlugins = (where: { dev: boolean; stage: string }) => (devLoginAllowed(where) ? [devLogin()] : []);
