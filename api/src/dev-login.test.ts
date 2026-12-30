import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { username } from "better-auth/plugins";
import { DEV_USERS, devLoginAllowed, devLoginPlugins, isLocalRequest, safeReturnTo } from "./dev-login.ts";
import { isValidUsername } from "./domain/social/username-rules.ts";

type Row = Record<string, unknown>;

const LOCAL = "http://localhost:1339";

function setup(where = { dev: true, stage: "dev_test" }) {
  const db = { user: [] as Row[], session: [] as Row[], account: [] as Row[], verification: [] as Row[] };
  const auth = betterAuth({
    basePath: "/api/auth",
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter(db),
    plugins: [
      username({ minUsernameLength: 4, maxUsernameLength: 15, usernameValidator: isValidUsername }),
      ...devLoginPlugins(where),
    ],
    session: { cookieCache: { enabled: true, maxAge: 60 } },
    advanced: { useSecureCookies: true },
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
  });
  const get = (path: string, headers: Record<string, string> = {}, origin = LOCAL) =>
    auth.handler(new Request(`${origin}/api/auth${path}`, { headers }));
  return { db, get };
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

describe("where the dev login exists", () => {
  test("only under alchemy dev on a dev_ stage", () => {
    expect(devLoginAllowed({ dev: true, stage: "dev_cloud" })).toBe(true);
    expect(devLoginAllowed({ dev: false, stage: "dev_cloud" })).toBe(false);
    for (const stage of ["production", "staging", "pr-12", "live_someone", "", "dev", "my_dev_"]) {
      expect({ stage, allowed: devLoginAllowed({ dev: true, stage }) }).toEqual({ stage, allowed: false });
    }
    for (const dev of [undefined, null, "true", 1]) {
      expect(devLoginAllowed({ dev: dev as unknown as boolean, stage: "dev_cloud" })).toBe(false);
    }
  });

  test("is an ordinary 404 that touches nothing when off", async () => {
    for (const where of [
      { dev: false, stage: "dev_cloud" },
      { dev: false, stage: "production" },
      { dev: true, stage: "production" },
    ]) {
      expect(devLoginPlugins(where)).toEqual([]);
      const { db, get } = setup(where);
      const response = await get("/dev/login/bea");
      const unknown = await get("/no-such-route");
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(await unknown.text());
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(db.user).toEqual([]);
      expect(db.session).toEqual([]);
    }
  });

  test("auth.ts takes the plugin only through the gate, fed by Alchemy's own values", () => {
    const source = readFileSync(join(import.meta.dirname, "auth.ts"), "utf8");
    expect(source).toContain("const dev = yield* ALCHEMY_DEV;");
    expect(source).toContain("const { stage } = yield* Stack;");
    expect(source.match(/devLogin\w*\(/g)).toEqual(["devLoginPlugins("]);
    expect(source).toContain("...devLoginPlugins({ dev, stage })");
  });
});

describe("who can use it", () => {
  test("signs in with a real session, a secure cookie and a finished profile", async () => {
    const { db, get } = setup();
    const response = await get("/dev/login/bea?returnTo=/tasks");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/tasks");
    const cookie = response.headers.getSetCookie().find((entry) => entry.includes("session_token"))!;
    expect(cookie).toStartWith("__Secure-");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(db.session).toHaveLength(1);

    const answer = await get("/get-session", { cookie: cookiesOf(response) });
    const session = (await answer.json()) as { user: Row };
    expect(session.user).toMatchObject({ id: DEV_USERS.bea.id, username: "beatest" });
  });

  test("never repeats or overwrites a user", async () => {
    const { db, get } = setup();
    await get("/dev/login/bea");
    db.user[0]!.name = "Renamed";
    await get("/dev/login/bea");
    await get("/dev/login/cal");
    expect(db.user.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: DEV_USERS.bea.id, name: "Renamed" },
      { id: DEV_USERS.cal.id, name: DEV_USERS.cal.name },
    ]);
  });

  test("refuses anyone who isn't on the list, even real users", async () => {
    const { db, get } = setup();
    db.user.push({ id: "real", name: "Real", email: "real@example.com", emailVerified: true, username: "realuser" });
    const keys = [
      "real",
      "realuser",
      "real@example.com",
      "beatest",
      "test-relay-bea",
      "BEA",
      "constructor",
      "__proto__",
    ];
    for (const key of keys) {
      const response = await get(`/dev/login/${encodeURIComponent(key)}`);
      expect({ key, status: response.status }).toEqual({ key, status: 404 });
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(db.session).toEqual([]);
    expect(db.user).toHaveLength(1);
  });

  test("won't take over a username somebody else holds", async () => {
    const { db, get } = setup();
    db.user.push({ id: "real", name: "Real", email: "real@example.com", emailVerified: true, username: "beatest" });
    const response = await get("/dev/login/bea");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(db.session).toEqual([]);
  });

  test("answers only this machine, and not other websites", async () => {
    const { db, get } = setup();
    for (const origin of ["https://t-1-p1339.onamp.dev", "https://dueboard.com", "http://localhost.evil.com"]) {
      expect((await get("/dev/login/bea", {}, origin)).status).toBe(404);
    }
    for (const host of ["t-1-p1339.onamp.dev", "localhost, evil.com", ""]) {
      expect((await get("/dev/login/bea", { "x-forwarded-host": host })).status).toBe(404);
    }
    for (const site of ["cross-site", "same-site"]) {
      expect((await get("/dev/login/bea", { "sec-fetch-site": site })).status).toBe(404);
    }
    expect(db.session).toEqual([]);
    expect(isLocalRequest(undefined)).toBe(false);
    expect(isLocalRequest(new Request("http://127.0.0.1:1339/"))).toBe(true);
  });
});

describe("where it sends people afterwards", () => {
  test("keeps paths on this site", () => {
    expect(safeReturnTo("/tasks?day=1#top")).toBe("/tasks?day=1#top");
    expect(safeReturnTo("/@beatest")).toBe("/@beatest");
  });

  test("falls back to /now for everything else", () => {
    for (const value of [
      undefined,
      ["/tasks"],
      "",
      "tasks",
      "https://evil.com",
      "//evil.com",
      "///evil.com",
      "/\\evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/.//evil.com",
      "/x/..//evil.com",
      "/%2e//evil.com",
      "javascript:alert(1)",
    ]) {
      expect({ value, to: safeReturnTo(value) }).toEqual({ value, to: "/now" });
    }
  });
});
