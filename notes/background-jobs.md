# Background work system

One system for Dueboard's background jobs (memory v2 jobs, cron sweeps, proactive check-ins, and future Glance feed refresh) that scales cheaply on **Cloudflare Workers Paid ($5/mo)** while protecting **Neon Free** CPU hours.

**Primary constraint:** Neon's current promo gives **500 CU-hours/month**, which may revert to the **Free plan's 100 CU-hours/month** after one month (0.25 CU min compute, 5-min auto-suspend). Design strictly for the 100 CU-h ceiling. Each isolated Neon wake bills at least `5 min × 0.25 CU = 0.021 CU-h` (~0.63 CU-h/mo per daily wake): running 100 users in one 30s wake costs ~0.021 CU-h, whereas waking Neon per user burns the Free tier quickly.

## 1. Inventory today

| Job | Trigger / File | Cadence | Neon | Vectorize / AI | Rough cost / user |
|---|---|---|---|---|---|
| `deliverTiboEvents` | `AgentWorker` cron (`15 */6 * * *`, `agent.ts`) | 4×/day global | Outbox + `tiboProactive` | None | Shared 6h wake (~2.5 CU-h/mo total) |
| `syncRelays` | `AgentWorker` cron (`15 */6 * * *`) | 4×/day global | Expire 7d + ≤100 unsynced | None (triggers `relayTurnFire`) | Shared 6h wake |
| `wipeDeletedThreads` | `AgentWorker` cron (`15 */6 * * *`) | 4×/day global | Read/del ≤50 `tibo_wipes` | Delete all user vectors (+ R2) | One-time on delete |
| `sweepExpiredSessions` | `ApiWorker` cron (`17 */6 * * *`, `api.ts`) | 4×/day (+2m) | Complete ≤5,000 sessions | None | Shares 6h wake window |
| `pruneAskQuestions` | `ApiWorker` cron (`17 */6 * * *`) | 4×/day (+2m) | Delete rows >30d old | None | Shares 6h wake window |
| `memory.run` | `JobsQueue` consumer (`api/src/tibo/memory-pipeline.ts`, `handlers.ts`) | 60s (`EXTRACT_USER_MESSAGES` / files / rollups / embeds), 61m settle, local-midnight `JobScheduler` tick (`memory_users`), `forget` scrub, `PATCH` embed fallback, 10s continuation | **None** (`touchesNeon: false`, cached TZ/name) | `gemini-decision-2` gate + Flash-Lite (≤8/run, ≤25/d) + `gemini-embedding-2` 768d (≤150/d) + Vectorize (`TiboMemoryV2`) | **0 DO GB-s during AI waits**; ~3–8 LLM + 5–25 embeds/active day |
| `proactiveFire` (+ `replanProactive`) | `TiboAgent` DO alarms (3 Date slots/user) | ≤3×/day opted-in (`:00`/`:30`, `15:00` local) | **Yes, per user** (`lastActive` on dormancy; else settings + day + session + usage + `setUnread`) | Recall + chat model (2 quota units) | **Main Neon risk:** ~1.9 CU-h/mo for 1 user; up to ~30 CU-h/mo across global TZs |
| `reminderFire` | `TiboAgent` DO alarm (`reminders.ts`) | Exact user time (15s retry) | Only `setTiboUnread(true)` if offline | None (pre-written text) | Negligible |
| `relayTurnFire` | `TiboAgent` DO alarm (`relaySync`) | +1s on relay event (10s retry) | Relay + quota + profile + charge | Chat model (1 unit/side) | Rare; Neon already warm |
| `relayReachRetry`, `relaySyncRetry` | `TiboAgent` DO alarm | 1, 5 and 30 min after a failed relay delivery or safety check | Relay + quota | Safety check only | Rare; at most 3 tries |
| `AskAgent.expire` | `AskAgent` DO alarm (`AskAgent.ts`) | Once after 1h idle → `destroy()` | None | None | Free cleanup |

*Also inline:* `TiboAgent.onStart()` opportunistically prunes `activity_log`, `proactive_log`, and orphan R2 files (0 Neon/AI). `PATCH /memories/:id` re-embeds and upserts `m:<id>` inline, falling back to a `memory.run` job if embedding or Vectorize fails.
*Future jobs:* **Glance feed refresh** (6h/daily per active user, Neon + `BACKGROUND_MODEL`).

Dec 19–20 eliminated idle memory wakes and paused dormant check-ins (`last_active_at` > 7d). Step 4 moved proactive check-ins onto batched `JobScheduler` + `JobsQueue`, and sessions 10a–10d shipped memory v2 on the stateless `JobsQueue` consumer (`memory.run`, retiring `memory-schedule.ts` and DO memory alarms, with `PATCH /memories/:id` user edits protected from auto-overwrite and falling back to `memory.run` on embed failure), eliminating both unbatched Neon wakes and DO GB-s billing during AI waits.

## 2. Cloudflare options compared (Free vs Paid)

All options below are built into `@alchemy.run/cloudflare` — **zero new dependencies**.

| Option | Workers Free | Workers Paid ($5/mo) | Fit for Dueboard |
|---|---|---|---|
| **DO Alarms** | 100k reqs/d, 13k GB-s/d, 100k SQLite writes/d, 10 ms CPU | 1M reqs/mo (+$0.15/M), 400k GB-s/mo (+$12.50/M), 50M writes/mo, 30s–5m CPU | Keep for exact-minute, low-latency per-user events (`reminderFire`, `relayTurnFire`, `AskAgent.expire`). Poor for batching Neon or holding DOs open on AI calls. |
| **Queues** | 10k ops/d (~3.3k msgs/d), 24h retention, 10 ms CPU, 50 ext subreqs | 1M ops/mo (+$0.40/M), 14d retention, 5m CPU, 15m wall time, 10k subreqs | **Best job bus.** Stateless consumer bills CPU ms only (**0 DO GB-s during AI waits**), native batching (≤100), per-message retries (≤100) + `delaySeconds` (≤24h), `maxConcurrency`, DLQ. |
| **Workflows** | 3k steps/d, 100 concurrent, 1,024 steps, 3d retention, 10 ms CPU | 500k steps/mo (+$0.80/100k), 50k concurrent, 10k–25k steps, 7–30d retention | Overkill for short per-user jobs; extra per-step billing and doesn't batch across users into shared DB windows. |
| **Batched Cron** | **5 crons/account** (all stages), 10 ms CPU, 50 ext subreqs | 1,000 crons/account, 5m CPU (**15m** for ≥1h intervals), 10k subreqs | **Best trigger** for shared Neon wake windows (O(1) wakes), but needs Queues for fan-out, retries, and user isolation. |

**Why we must stay on Workers Paid ($5/mo):**
- Production logs from Nov 5 (before upgrading) proved **Workers Free's 10 ms CPU limit breaks `ApiWorker`**: median **39 ms** CPU (max **253 ms**), killing 47/375 requests with `exceededCpu` (500s on `/api/auth/get-session` and `/rpc`). Even after Dec's 60s cookie cache (`9441fa1`) and DomainWorker handler caching (`8c3add8`), per-request `betterAuth(...)` setup (`@alchemy.run/better-auth`), `pg` protocol parsing, and Effect RPC still exceed 10 ms. (`Website` was ~5 ms median; `AgentWorker` ~2.5 ms.)
- Vectorize is also documented as Workers Paid.
- **Keep Workers Paid ($5/mo):** it eliminates the 10 ms CPU cliff (30s–5m CPU, 15m on ≥1h crons, 10k subrequests, 1,000 crons, 14d Queue retention) and its included allowances (30M CPU-ms, 1M Queue ops, 1M DO reqs, 400k GB-s, 50M DO SQLite writes) cover hundreds of active users at **$0 overage**. The real scarce budget is **Neon** (500 CU-h promo now, **100 CU-h/mo** on Free).

## 3. Recommended architecture

Keep exact-timing single-user events on **DO alarms** (`reminderFire`, `relayTurnFire`, `AskAgent.expire`), and run shared maintenance sweeps, batched proactive check-ins, and stateless memory jobs (`memory.run`) on **one Cron (`0,30 * * * *`) + lightweight `JobScheduler` DO → Cloudflare Queue (`JobsQueue` + `JobsDLQ`)**.

- **One Neon wake window per sweep:** Merge `ApiWorker`'s `17 */6 * * *` (`sweepExpiredSessions`, `pruneAskQuestions`) and `AgentWorker`'s `15 */6 * * *` (`deliverTiboEvents`, `syncRelays`, `wipeDeletedThreads`) into **one `AgentWorker` cron** calling `DomainWorker.maintenanceSweep()`. On every 30-min tick, the cron queries `JobScheduler` DO (SQLite, **0 Neon**). It touches Neon **only** on 6h boundaries (00/06/12/18 UTC, also enqueueing `glance.refresh`) or when ≥1 active opted-in user has a proactive slot due in that `:00`/`:30` bucket (matching all `tibo-constants.ts` times). All due jobs enqueue together and drain back-to-back inside one 5-min Neon wake window.
  - *Neon CU-hour budget (500 CU-h promo vs 100 CU-h Free — stays well under 100 in every scenario):*
    - **0 users (idle):** 4×6h sweeps/day ≈ **2.5 CU-h/mo** (0.5% of 500 / **2.5%** of 100; ~0.63 CU-h/mo if lowered to 1×/day pre-launch).
    - **10 users in one TZ (3 proactive slots/day):** 4 maintenance + ≤3 proactive wakes/day ≈ **4.4 CU-h/mo** (0.9% of 500 / **4.4%** of 100).
    - **Global fleet (all TZs):** hard ceiling of 48 wakes/day = **≤30 CU-h/mo** (6% of 500 / **30%** of 100; ≤15 CU-h/mo if later snapped to hourly), leaving **≥70 CU-h/mo** on Free (≥470 on promo) for interactive traffic. Memory jobs wake Neon **0 times**.
- **Stateless memory jobs on `JobsQueue` (sessions 10c–10d):** `memory-schedule.ts` and `runMemoryJobs` DO alarms are retired (any leftover `runMemoryJobs` alarms are cancelled once in `TiboAgent.onStart()`). `memory.run` (`touchesNeon: false`) runs in the stateless `AgentWorker` queue consumer using thin DO RPC bookends (`memoryCheckout` with 10-min lease → stateless LLM/R2/embed → `memoryCommit` → Vectorize → `memoryMarkEmbedded`, releasing the lease on any error and never overwriting or merging `source = 'user_edit'` memories). Enqueued from `TiboAgent.exclusive()` (coalesced via `next_job_due_at` to at most one pending run per Tibo), `forget` / `DELETE /memories/:id` for day-summary scrubbing, `PATCH /memories/:id` if inline re-embedding fails, and `JobScheduler`'s 30-min tick (`memory_users` table, pure DO SQLite — **0 Neon wakes**) for local-midnight summaries, consolidation, and expiry sweeps. `DELETE /memories` clears memories/summaries/vectors, invalidates any active lease, and unregisters `memory_users`.
- **Idle users cost nothing:** `JobScheduler` evicts proactive users >7d inactive (`last_seen_at` / `last_active_at`, verified only during a shared wake) and unregisters `memory_users` as soon as they have no unsummarized messages, dirty rollups, or expiring memories; Glance queries `WHERE last_active_at >= now() - interval '7 days'`. Dormant users generate 0 alarms, 0 queue messages, and 0 DB wakes, re-registering on `onConnect` / `Bootstrap` / chat turns.
- **Fairness & caps:** Configure `JobsQueue` consumer at `batchSize: 15`, `maxWaitTimeMs: 5000`, `maxConcurrency: 8` to protect Hyperdrive and AI Gateway without stalling drain speed. Interleave batches by `userId`, allow at most 1 in-flight job per `(userId, type)`, and enforce per-handler daily caps (`memory.run`: 24 slices/user/day + per-user local-day `DAILY_JOB_CAP` 25 LLM / 150 embeds and `CALLS_PER_RUN = 8`; `proactive.checkin` ≤3/d; `glance.refresh` ≤4/d). Multi-slice jobs return `status: "more"` and re-enqueue with `delaySeconds: 10`.
- **Retries & idempotency:** At-least-once delivery requires every handler to key off `idempotencyKey` (`proactive_log.claim(kind:day)`, memory watermarks, outbox IDs, `(userId, window)` for Glance, migration cursor). Ack/retry **per message** (`msg.ack()` on done or permanent skip; `msg.retry({ delaySeconds })` with `60s → 300s → 1200s` backoff, `maxRetries: 5` on transient errors). Exhausted jobs route to `JobsDLQ` (14-day retention on Paid), whose consumer logs a structured `bg.dlq` error and acks.
- **Observability in Workers Logs:** Enable `observability: { enabled: true, logs: { invocation_logs: true }, traces: { enabled: true } }` on `AgentWorker`, `ApiWorker`, and `DomainWorker`. Emit one JSON line per job (`event: "bg.job"`, `jobId`, `type`, `userId`, `outcome`, `attempt`, `durationMs`, `neon`, `aiCalls`, `lagMs`, `error`) and one per cron tick (`event: "bg.sweep"`, `neonWoke`, `enqueued`, `durationMs`). Filter `event = "bg.sweep" AND neonWoke = true` to audit Neon wakes and `event = "bg.dlq"` for dead letters.

## 4. Generic job interface

The bus decouples job execution from scheduling, queueing, retries, and logging. `memory.run` (`touchesNeon: false`) runs directly on this contract alongside `proactive.checkin`, `tibo.events`, `tibo.wipe`, and `relay.sync`:

```ts
export type JobType =
  | "memory.run" | "memory.migrate" | "proactive.checkin"
  | "glance.refresh" | "tibo.events" | "tibo.wipe" | "relay.sync";

export interface JobEnvelope<T extends JobType = JobType> {
  readonly id: string;
  readonly type: T;
  readonly userId: string;           // fairness key ("system" for global)
  readonly payload: JobPayloads[T];  // schema-validated on enqueue + consume
  readonly idempotencyKey: string;
  readonly enqueuedAt: number;
}

export type JobOutcome =
  | { readonly status: "done" | "skipped"; readonly reason?: string; readonly metrics?: Record<string, number> }
  | { readonly status: "more"; readonly delaySeconds: number; readonly nextPayload?: unknown }
  | { readonly status: "retry"; readonly delaySeconds?: number; readonly error: string };

export interface JobHandler<T extends JobType> {
  readonly type: T;
  readonly touchesNeon: boolean;     // enforces Neon wake rules in tests
  readonly maxPerUserPerDay: number;
  readonly run: (job: JobEnvelope<T>, ctx: JobRuntime) => Promise<JobOutcome>;
}
```

## 5. Step 4 migration plan (build)

Split into two sessions of small, reversible Conventional Commits (`memory-schedule.ts` stays untouched until step 9):

**Session 4a — queue foundation & unified maintenance sweep**
1. `feat: add generic background job contract and registry` — `api/src/jobs/{types,registry,dispatch,log}.ts` (schemas, per-message ack/retry runner, backoff, JSON logger).
2. `feat: provision JobsQueue, JobsDLQ, and Worker observability` — bind queues/consumers in `AgentWorker.ts` and `api/alchemy.run.ts`, enable `observability` on all three Workers, add `queue()` handler in `agent.ts`.
3. `feat: add JobScheduler DO and unify maintenance cron sweep` — add `DomainWorker.maintenanceSweep()`, remove `ApiWorker`'s `SAFETY_NET_CRON`, add `JobScheduler` DO + single `AgentWorker` cron (`0,30 * * * *`) dispatching `tibo.events`, `relay.sync`, `tibo.wipe`.

**Session 4b — batched proactive check-ins (tested independently)**
4. `refactor: move proactive check-ins to batched JobScheduler` — register active opted-in users in `JobScheduler` on `onConnect`/`tibo.events`, dispatch due 30-min buckets via `proactive.checkin`, cancel legacy `proactiveFire`/`replanProactive` alarms in `onStart()`.

**After 4b — docs**
5. `docs: document unified background job system in architecture.md` — update §2, §7.8, and §11 once 4b is verified.

**What to test:**
- *Step 4a (`bun test src` + `alchemy dev`):* payload schemas, backoff + DLQ cutoff, daily caps, batch user-interleaving fairness, static guard that `touchesNeon: false` handlers never call `DomainWorker`; empty non-6h tick logs `neonWoke: false` with 0 DB queries; 6h tick completes sessions, Ask prune, `tibo_events`, relays, and wipes in one wake window; forced failure retries and logs `bg.dlq`; `memory-schedule.ts`, `reminderFire`, `relayTurnFire`, and `AskAgent.expire` behave unchanged.
- *Step 4b (`bun test src` + `alchemy dev`):* `JobScheduler` 30-min bucket matching across DST + 7-day dormancy eviction; idempotent redelivery via `proactive_log`; check-ins fire at the user's configured `:00`/`:30` slot (and `15:00` deadline nudge), respect quiet/busy/quota/dormancy gates, and cancel legacy `proactiveFire`/`replanProactive` alarms on DO start without double-firing.
