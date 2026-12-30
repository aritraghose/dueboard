/**
 * Says whether this machine can run the whole app, or only its code and tests. Read-only, and it never prints
 * a secret. Made for cloud coding agents: `bun run dev:check`. See `notes/cloud-agents.md`.
 */
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEV_PORTS } from "../src/dev-ports.ts";

const TIMEOUT_MS = 10_000;
// Any name under Neon's region answers on the Postgres port, so no project is needed.
const NEON_HOST = "ep-test.us-east-1.aws.neon.tech";

let ready = true;
const report = (ok: boolean, name: string, fix = "") => {
  if (!ok) ready = false;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !fix ? "" : `: ${fix}`}`);
};

const reaches = (host: string, port: number, timeoutMs = TIMEOUT_MS) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

const status = async (url: string, token: string) => {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.status;
  } catch {
    return 0;
  }
};
const explain = (code: number) =>
  code === 0 ? "can't be reached, check the allowed domains" : `was refused (${code})`;

const root = join(import.meta.dirname, "../..");
report(
  existsSync(join(root, "node_modules")) && existsSync(join(root, "api/lib/index.js")),
  "dependencies and api/lib",
  "run bash .agents/setup",
);

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, NEON_API_KEY: neon, ALCHEMY_STAGE } = process.env;

// Where Alchemy keeps a login made with `alchemy profile edit`. Only looks for the file, never reads it.
const savedLogin = (provider: "cloudflare" | "neon") =>
  existsSync(
    join(
      process.env.ALCHEMY_HOME || join(homedir(), ".alchemy"),
      "profiles",
      process.env.ALCHEMY_PROFILE || "default",
      `${provider}.json`,
    ),
  );

if (account && token) {
  // Account tokens and personal tokens each have their own endpoint, and each refuses the other kind.
  const api = "https://api.cloudflare.com/client/v4";
  let code = await status(`${api}/accounts/${encodeURIComponent(account)}/tokens/verify`, token);
  if (code !== 200 && code !== 0) code = await status(`${api}/user/tokens/verify`, token);
  report(code === 200, "Cloudflare accepts the token", explain(code));
} else if (account || token || !savedLogin("cloudflare")) {
  report(
    false,
    "Cloudflare credentials",
    process.env.CLOUDFLARE_API_KEY && !token
      ? "the token is saved as CLOUDFLARE_API_KEY, rename it to CLOUDFLARE_API_TOKEN"
      : "set both CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
  );
} else {
  report(true, "Cloudflare credentials (saved login)");
}

if (neon) {
  const code = await status("https://console.neon.tech/api/v2/projects?limit=1", neon);
  report(code === 200, "Neon accepts the key", explain(code));
} else {
  const saved = savedLogin("neon");
  report(saved, saved ? "Neon credentials (saved login)" : "Neon credentials", "set NEON_API_KEY");
}

// Unset, the stage is dev_$USER, which is right for a laptop. A cloud machine has to name the shared one.
if (ALCHEMY_STAGE || account || token || neon) {
  report(Boolean(ALCHEMY_STAGE?.startsWith("dev_")), "ALCHEMY_STAGE starts with dev_", "use dev_cloud");
}

// Bun loads api/.env by itself, so this covers both a file and real variables.
report(
  Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set",
  "any placeholder works in dev",
);
report(!process.env.AUTH_BASE_URL, "AUTH_BASE_URL is unset", "it belongs to deployed stages only");
report(
  await reaches(NEON_HOST, 5432),
  "Postgres port 5432 is open",
  "this environment blocks database connections, so the app can't run here",
);

const running = await Promise.all(
  (["ApiWorker", "Website"] as const).map((name) => reaches("localhost", DEV_PORTS[name], 1_000)),
);
console.log(`--   dev servers: api ${running[0] ? "running" : "stopped"}, web ${running[1] ? "running" : "stopped"}`);

console.log(ready ? "\nReady to run the whole app." : "\nCode, types and unit tests only, until every FAIL is fixed.");
process.exit(ready ? 0 : 1);
