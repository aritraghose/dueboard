# Working in a cloud coding environment

For agents working on Dueboard in a remote machine: Amp, Claude, Codex, Antigravity, Devin or any other. Nothing here depends on the provider.

## Rules

- **Development only.** Never deploy, destroy, or use a stage that doesn't start with `dev_`. Never ask for production keys, and stop if you find any.
- **Never print, log, commit or send a secret.** To check one, say only whether it's set.
- **Never weaken sign-in to get past a problem.** Don't add users, passwords, bypasses or trusted origins. If the dev sign-in doesn't work, report it.
- **Don't open the dev servers to the public.** The dev sign-in refuses anything but localhost. Keep it that way.
- **Run the app in only one environment at a time on the `dev_cloud` stage.** They share a database and Alchemy state, and nothing locks it: two running at once can overwrite each other without any warning. If you can't tell whether another one is running, ask. Code, type checks and unit tests are fine in parallel.
- The rules in `AGENTS.md` still apply: no new dependencies, commits or pushes without a yes.

## 1. Set up

```bash
bash .agents/setup
bun run dev:check
```

Setup installs the Bun version set as `BUN_VERSION` in `.agents/setup`, and is safe to repeat. When the project moves to a newer Bun, change it there, so every machine runs the same one.

The check prints one line per requirement and ends with what this machine can do:

- **Ready to run the whole app**: do everything below.
- **Code, types and unit tests only**: do step 2, skip steps 3 and 4, and say in your summary that the running app wasn't checked. Don't work around it with a local Postgres or mocks.

## 2. Check the code

This needs no keys and no network once setup is done. Run them one at a time, with the dev servers stopped if the machine has less than 16 GB of memory.

```bash
bun run typecheck
bun run test
bun run lint
```

## 3. Run the app

Start the API first and wait for it, then the website. `logs/` is gitignored.

```bash
mkdir -p logs
nohup bun run dev:api > logs/api.log 2>&1 &
timeout 600 bash -c 'until (exec 3<>/dev/tcp/localhost/1340) 2>/dev/null && (exec 3<>/dev/tcp/localhost/1337) 2>/dev/null; do sleep 2; done'
nohup bun run dev:web > logs/web.log 2>&1 &
timeout 300 bash -c 'until curl -sf -o /dev/null http://localhost:1339/; do sleep 2; done'
```

The first run on a new stage creates its database and other resources, so it takes longer. If a wait times out, read the logs.

- Restart `dev:web` after changing `api/src/rpc.ts`.
- Stop the servers when you're done.

## 4. Sign in and verify

Google sign-in can't work here. Open this in the browser you test with, on `localhost`, not through a preview link:

```text
http://localhost:1339/api/auth/dev/login/bea
```

- It lands on `/now` signed in as `@beatest`. `/dev/login/cal` signs in as `@caltest`, for anything that takes two people. Open the other link to switch.
- `?returnTo=/tasks` lands on another page.
- It's a real session, so sign-out, reloads, RPC calls and Tibo behave as they do for anyone.
- Both start with an empty board and aren't connected to each other. Make what you need in the app.
- A 404 means the servers aren't running under `alchemy dev` on a `dev_` stage, the address isn't localhost, or another website opened the link.

Then use the feature as a person would: do the thing you changed, reload, and look for errors in the browser console and in `logs/`. For UI work, take screenshots in light and dark, wide and narrow. Tibo replies only once this stage's AI Gateway has a provider key, and picks up calls only if `AI_GATEWAY_TOKEN` is set too.

In your summary, say what you checked in the running app, what you checked only with tests, and what you couldn't check.

## For the owner: setting up an environment

Use the separate development Cloudflare account and Neon organization, never the production ones. Agents can read every one of these.

| Variable | Value |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | the development account's id |
| `CLOUDFLARE_API_TOKEN` | a token for that account (not `CLOUDFLARE_API_KEY`, which is another kind of key) |
| `NEON_API_KEY` | an organization key for the development organization |
| `ALCHEMY_STAGE` | `dev_cloud` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | any placeholder |
| `AI_GATEWAY_TOKEN` | optional, for voice calls with Tibo: a second token for that account with only **AI Gateway Run** and **Workers AI Read** |

Once, in the development Cloudflare account:

1. Open **Workers & Pages** and choose a `workers.dev` subdomain. Alchemy keeps its state in a Worker there.
2. Under **Manage account → Settings → Access management → Account API tokens**, create a token for the entire account with these permissions. Some labels say Write instead of Edit.

| Permission | Access |
|---|---|
| Workers Scripts, Secrets Store, Vectorize, Workers AI, Queues, Hyperdrive, Workers R2 Storage | Edit |
| AI Gateway | Edit and Run |
| Account Settings, Workers Tail | Read |

Leave `AUTH_BASE_URL` unset. Use 16 GB of memory if you can.

The machine must be able to reach `*.cloudflare.com`, `*.workers.dev`, `*.neon.tech`, `bun.com`, `github.com` and `*.githubusercontent.com` (Bun's download) over HTTPS, the npm registry, and **`*.neon.tech` on port 5432**. That last one is a plain database connection, and environments that send everything through a web proxy block it.

After the first successful run, add the Google AI Studio key (alias `default`) to the stage's new AI Gateway, so Tibo can reply. Voice calls need that key too, plus `AI_GATEWAY_TOKEN`. Don't reuse `CLOUDFLARE_API_TOKEN` for it: that one can change the whole account, and this one is handed to the running Worker.

What's known about each provider, as of 2026-12-30:

| Provider | Setup | Whole app |
|---|---|---|
| Amp | runs `.agents/setup` by itself | not tested yet |
| Antigravity | set `bash .agents/setup` as the project's setup script; use environment variables, not network secrets | not tested yet |
| Claude | run the setup command first | no: port 5432 was refused (tested) |
| Codex | set it as the setup script. Its docs say secrets are removed before the agent starts, so use environment variables, and that traffic goes through a web proxy | not tested, port 5432 is probably blocked |
| Devin | add it to the blueprint | not tested yet |

`bun run dev:check` settles it for any of them. Update this table when one has been tried.
