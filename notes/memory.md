# Tibo memory system (v2 design)

Step 9 design note for replacing Tibo's step 19 memory pipeline with a cheaper, safer, queue-backed system using `gemini-embedding-2`. Builds directly on [background-jobs.md](background-jobs.md) (`JobsQueue`, `memory.run`, `memory.migrate`) and respects the architecture in [architecture.md](architecture.md).

**Non-negotiables:**
- **Zero Neon wakes** from memory jobs, recall, edits, or migration (memory stays in `TiboAgent` DO SQLite + Cloudflare Vectorize).
- **Zero DO GB-s during AI waits**: all LLM, R2 file-read, embedding, and Vectorize I/O moves off `TiboAgent` onto the stateless `JobsQueue` consumer.
- **Zero new dependencies**: uses installed `agents` (`createAI`), `@ai-sdk/google`, `ai`, and `@alchemy.run/cloudflare`.

---

## 1. Audit of today's system

### How it works today

- **What becomes a memory** (`api/src/tibo/memory.ts`, `memory-jobs.ts`, `recall.ts`):
  - *Explicit:* the `remember` tool writes an `importance = 3` row, immediately embeds and upserts it into Vectorize (`MEMORY`), supersedes explicit `replaces` refs, queries top-4 similar (`score >= 0.5`), and asks the model to call `forget` in a follow-up step if any conflict.
  - *Automatic:* `MemoryJobs.extract()` reads up to 40 messages after `extracted_seq` once ≥16 new messages exist or the thread has been quiet for 20 min (`SETTLE_MS`), waiting behind `noteFiles()` for any `note_state = 'pending'` attachments. One `gemini-3.5-flash-lite` call proposes up to 30 candidates (`fact | preference | person | event | plan`, `importance` 1–3). Each candidate is embedded (`@cf/qwen/qwen3-embedding-0.6b`, 1024 dims) and queried against Vectorize (`topK: 4`, `score >= 0.5`) plus an in-memory `freshMemories` array (10 min window). If any existing memory matches, a **second** Flash-Lite call (`reconcile`) returns `add | duplicate | supersede`.
  - *Files:* `noteFiles()` runs up to 4 Flash-Lite calls/run to write `{ note, memorable }` per uploaded file; only `memorable` notes enter extraction/summaries, while all notes feed chunks and later turns.
  - *Summaries & chunks:* `summarizeDays()` summarizes finished days (or today past 60 messages) and marks both `week` and `month` dirty; `rollUp()` rolls `week` and `month` from days and marks `year` dirty whenever `month` rolls. `chunkThread()` groups up to 8 messages or 1,500 chars (never across a day) into `message_chunks` and embeds every chunk into Vectorize for `search_conversation`.
- **When jobs run** (`memory-schedule.ts`, `memory-rules.ts`, `TiboAgent.ts`):
  - After every turn (`exclusive()`), `scheduleAfterTurn()` runs `nextTurnMemoryJob()`: `60 s` if pending files, `unextracted >= 16`, `unsummarized >= 60`, past day unsummarized, dirty rollups, `unchunked >= 8`, or unembedded rows; else `21 min` ("settle") if any messages remain.
  - `MemoryJobSchedule` keeps at most one Agents SDK DO alarm (`runMemoryJobs`), plus a `15 min` watchdog while running, `5 s` continuation, `10 min` retry, and `tomorrow + 5 min` (`dayEnd` / `budget`). `runMemoryJobs` holds the DO open with `keepAliveWhile(...)`.
- **What each active day costs** (typical active day: ~25–40 messages, 1–2 files):
  - *Model calls (`gemini-3.5-flash-lite`, $0.30/1M in, $2.50/1M out incl. thinking):* 1–2 `noteFiles` + 1–3 `extract` + 1–3 `reconcile` + **4 summary calls** (`day` + `week` + `month` + `year` every active night) = **~7–12 calls/active day** (capped at 12/run, 40/day).
  - *Embeddings (`@cf/qwen/qwen3-embedding-0.6b` on Workers AI, 1024 dims, ~$0.012/1M tokens):* 2–8 candidate embeds + 4–8 chunk embeds + 1 query embed per non-trivial turn once `activeCount > 14` + `search_conversation` embeds.
  - *DO compute:* 10–60+ s of DO wall-clock GB-s per run while idling on external HTTP calls.
- **How recall picks memories per turn** (`recall.ts`, `TiboAgent.ts`, `context.ts`):
  - If `activeCount === 0`: none.
  - If `activeCount <= 14` (`INLINE_MEMORY_LIMIT`, Dec 19): reads all active memories from DO SQLite sorted by `importance DESC, updated_at DESC` — **skips embedding and Vectorize**.
  - If `activeCount > 14`: always pulls top 6 `importance = 3` memories from SQLite; if `shouldSearchMemories(unansweredText)` is true (Dec 19 — skips empty, emoji-only, and ack replies), embeds the unanswered user text and queries Vectorize (`topK: 8`, `score >= 0.4`), deduplicating up to `900` tokens (`SECTION_BUDGET_TOKENS.memories`).
  - Placement: `story` (summaries) goes in `sections` (system prompt); `snapshot` and `remembered` go in `turnSections` (prepended to the final user message).

### What works badly or wastes money

1. **DO GB-s billed during LLM waits:** `MemoryJobs` runs inside `TiboAgent` under `keepAliveWhile`, holding the DO resident for up to 12 sequential/parallel 2-minute-timeout LLM calls instead of using the stateless `JobsQueue` consumer built in step 4.
2. **Over-frequent extraction & long-term memory bloat:** `EXTRACT_BATCH = 16` counts raw rows, and each Tibo reply writes 2–3 bubble rows — so extraction fires every **~4–5 exchanges**, or after **20 min** of quiet even for 1 exchange. Small slices trigger empty Flash-Lite calls on routine task/habit chatter and push the LLM to invent noisy `importance: 1` filler. Combined with non-expiring plans/events and no active cap or consolidation, a daily user can hit 600–900+ memories/year — blowing past Settings' `TIBO_MEMORIES_LIMIT = 500` and diluting Vectorize top-K recall.
3. **Nightly 4-tier summary cascade:** Every finished active day marks `week` and `month` dirty, and rolling `month` unconditionally marks `year` dirty (`memory-jobs.ts:449-450`). On day 15 of a month, the app spends **4 LLM calls/night** (`day` + `week` + `month` + `year`) to rewrite nearly identical text — ~75% of summary spend — and mutates `story` in the system prompt nightly.
4. **Plans and events never expire:** `memories` has no `event_date` or `expires_at`. "Dentist on Thursday" or "Trip in May 2025" stays active forever, burning the inline memory budget and polluting top-K recall.
5. **No merge/update path and brittle JSON parsing:** `reconcile` only supports `add | duplicate | supersede`. Additive facts ("Has a sister Priya" + "Priya lives in Chicago") either fragment into duplicate rows or awkwardly supersede and risk dropping details. `parseModelJson` silently falls back to `add` on malformed JSON.
6. **`message_chunks` bloat Vectorize and SQLite:** Chunking every 8 messages embeds noisy banter forever — **~85–90% of all vectors and embedding tokens per user** — duplicating `messages` even though SQLite FTS5 (`messages_fts`) already indexes every message for free.
7. **Embeddings bypass AI Gateway:** `embeddings.ts` calls `env.AI.run("@cf/qwen/qwen3-embedding-0.6b")` directly with no `gateway` option (no AI Gateway logs, metrics, or unified BYOK billing), and Qwen3 is weaker cross-lingually than `gemini-embedding-2`.
8. **Safety edge-case bugs:**
   - **Flagged-message attachment leak:** in `TiboAgent.ts:1604-1610`, if a message's text check returns `"block"` while its attached file returns `"allow"`, `flagged.add(messageId)` runs but `files.skipNote(fileId)` is **never called**. `noteFiles()` still reads that file's bytes later (`memory-jobs.ts:204` only blanks `said`, not the file).
   - **Unchecked images:** `fileInput()` returns `null` for `file.kind === "image"` (`TiboAgent.ts:1620`), even though `gemini-decision-1` natively accepts images, so images with prompt-injection text reach `noteFiles()` with prompt-only defense.
   - **Relayed text reaches extraction:** `thread.after()` passes `<relayed_message>` `system_event` rows straight into `extract()`, relying only on prompt instructions to ignore them.
9. **DO-RAM `freshMemories` cannot survive restarts or move to a Queue Worker:** The 10-minute in-memory vector cache used to paper over Vectorize eventual consistency vanishes on DO eviction and does not exist in a stateless queue consumer.
10. **No user edit flow & fallback Neon read:** Users can view and delete memories but cannot edit a mistaken one; `TiboAgent.memoryJobRun()` still has a fallback `tiboClient(env.DOMAIN).profile()` read if `time_zone`/`first_name` are missing.

---

## 2. Design

### 2.1 What becomes a memory

#### Kinds & importance

Keep the 5 user-facing kinds (`fact`, `preference`, `person`, `event`, `plan`) — they match existing icons/labels in `web/src/components/tibo-memory-list.tsx` and separate durable facts from time-bound items:

| Kind | Scope | Default expiry |
|---|---|---|
| `fact` | Durable personal context (location, job/study, health, allergies, routines, pets, possessions) | Never (`expires_at = NULL`) |
| `preference` | Likes, dislikes, working/communication style, food/lifestyle habits | Never |
| `person` | People in the user's life (name, relationship, key details) | Never |
| `event` | Dated milestone (`importance = 3` or past life event) vs upcoming logistical event (`importance <= 2`, future date) | Past/milestone: never. Upcoming logistical: `event_date + 7d` |
| `plan` | Time-bound intention, trip, exam, project, commitment | `valid_until + 7d`, else `event_date + 14d`, else `created_at + 90d` (unless `importance = 3`) |

Still exclude app-managed items (tasks, habits, goals, notes — Postgres is the source of truth), passing moods ("tired right now"), and Tibo's suggestions or jokes.

**Importance (1–3) & higher bar:**
- `3` (*core*): identity, home/work, close people, health/allergies, major milestones, and every explicit user `"remember that..."` (`source = 'explicit'`). Eligible for the always-included core profile slot.
- `2` (*useful*): active plans, steady preferences, notable events, secondary people.
- `1` (*minor*): **dropped from automatic extraction** (kept only in the schema enum for legacy rows until consolidated/pruned). Extraction uses a stricter bar: *"Would this still matter about the user 3 months from now?"* Short-lived color belongs in the `day` summary, not `memories`.

#### `gemini-decision-1` gating (cost + anti-bloat)

`google/gemini-decision-1` (already wired in `api/src/safety.ts`) bills **$0.10 / 1M input tokens and $0 output** (0 output tokens; shared input billed once across multiple questions; supports text, images, and PDFs) — roughly **6–10× cheaper** than `gemini-3.5-flash-lite` ($0.30/1M in + $2.50/1M out incl. thinking). Use it for three calibrated yes/no decisions while keeping Flash-Lite for writing text:

1. **Pre-extraction gate:** before calling Flash-Lite on a message batch, ask `gemini-decision-1` one `noul` question: *"Does this conversation contain any lasting personal fact, preference, person, milestone event, or time-bound plan about the user — not just app tasks/habits/sessions or passing small talk?"* Because advancing `extracted_seq` makes a skip **permanent**, use a conservative skip threshold of **`0.30`** (`EXTRACT_GATE_THRESHOLD = 0.30`): only skip Flash-Lite when `p < 0.30` (clearly routine task/habit chatter or small talk). Log `{ gateScore, gatePassed, userMessages, memoriesExtracted }` on every batch so the threshold can be tuned from real Workers Logs data.
2. **Image safety & file memorability:** confirmed in Google's Decisions API docs (`https://aistudio.google.com/docs/decisions-api#media`), `gemini-decision-1` natively accepts inline base64 images via `{ type: "image", data, mime_type, resolution }` (up to 15 MB, covering `TIBO_FILE_MAX_BYTES = 10 MiB`). Pass uploaded images (default `resolution: "medium"` so small text in screenshots stays legible) to check both hidden AI instructions (`OTHERS_QUESTIONS`) and `memorable` in one cheap call. Verify in `alchemy dev` that AI Gateway's `google/gemini-decision-1` catalog route forwards `{ type: "image", ... }` for PNG/JPEG/WebP/GIF; keep a **note-then-classify fallback** (classify the generated note text if `memorable === true`) for any unsupported format or gateway error. *(Flash-Lite still writes short search notes for files when needed.)*
3. **Calibrated pruning during consolidation:** score older auto-extracted memories in one batched decision call (*"Will this still be useful to know about the user months from now?"*) instead of relying on noisy LLM self-ratings.

*Keep `gemini-decision-1` off the hot chat-turn recall path* — Vectorize + `gemini-embedding-2` is already ~$0.002/user/mo and avoids adding latency before Tibo replies.

#### Schema additions (DO SQLite `memories`)

Add columns via idempotent `ALTER TABLE` in `MemoryStore.migrate()`:

```sql
-- New columns on memories:
status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'expired')),
source       TEXT NOT NULL DEFAULT 'auto'   CHECK (source IN ('auto', 'explicit', 'user_edit')),
event_date   TEXT,     -- nullable YYYY-MM-DD in user's time zone
expires_at   INTEGER   -- nullable UTC epoch ms; NULL = never expires
```

Index `(status, expires_at, updated_at)` and backfill `status = 'superseded'` where `superseded_by IS NOT NULL`.

#### Deduplication, merging, contradictions, and consolidation

Use AI SDK structured output (`generateText` with `Output.object(...)` Zod schema — no fragile `parseModelJson`) and a **two-regime reconcile design**:

1. **Small-memory single-call path (`activeCount <= 40`):**
   - Pass the user's active non-expired memories (`E1..En`, ~15–20 tokens each → ≤800 tokens total, ~$0.0002 on Flash-Lite) directly in the extraction prompt.
   - One Flash-Lite call outputs typed operations directly:
     - `add`: genuinely new memory.
     - `update(target: E#, text, ...)`: **additive merge/refinement** of an existing memory in place (e.g., `"Has a sister Priya."` + `"Priya lives in Chicago"` → updates the same row to `"Their sister Priya lives in Chicago."`, unions `source_message_ids`, re-embeds same vector id `m:<id>`). Keeps the list clean without fragmenting or losing details.
     - `supersede(targets: [E#...], text, ...)`: **state change or contradiction** (`"Lives in New York."` → `"Moved to Boston in Feb 2026."`). Inserts a new row with new `created_at`, sets old rows `status = 'superseded', superseded_by = new.id`, deletes old vectors.
     - `confirm(target: E#)`: duplicate mention — refreshes `updated_at`, appends `source_message_ids`, optionally extends an undated `plan`'s `expires_at`, **0 vector writes**.
   - **Result:** eliminates the second LLM call and all reconcile Vectorize queries for most users.
2. **Large-memory two-step path (`activeCount > 40`):**
   - Step 1: 1 structured Flash-Lite call extracts candidates (with optional `eventDate` / `validUntil`).
   - Step 2: Embed candidates in **one** `gemini-embedding-2` batch call, query Vectorize (`topK: 5`, `score >= RELATED_SCORE`, calibrated in dev — start at `0.60`), **and** union with the **10 most recently updated active rows from DO SQLite** (replaces DO-RAM `freshMemories` — 100% stateless and closes Vectorize eventual consistency cleanly).
   - Step 3: If any related/recent memories exist, 1 structured Flash-Lite reconcile call outputs `add | update | supersede | confirm`.
3. **Protection for user-owned memories:**
   - Auto-extraction may `confirm` or `supersede` a `source = 'explicit'` or `'user_edit'` memory only on an explicit contradiction stated by the user in a later message; it never silently `update`s or downgrades a `user_edit` row's wording or importance.
4. **Anti-bloat cap & periodic consolidation:**
   - Soft cap of **`ACTIVE_MEMORY_CAP = 250`** active memories per user (fits cleanly inside Settings' 500-row UI limit and keeps Vectorize top-8 sharp).
   - **Consolidation pass** (runs inside a `daily` `memory.run` when `activeCount > 150` and ≥30 days since `last_consolidated_at`, or whenever `activeCount >= 240`):
     1. One `gemini-decision-1` call scores older `source = 'auto'` memories (`importance <= 2`) on lasting usefulness; clearly stale low-scoring items (`p < 0.35`, never `explicit`/`user_edit`) are marked `expired` and deleted from Vectorize.
     2. One Flash-Lite call merges fragmented `auto` memories about the same entity/topic (e.g., 4 separate facts about a sister or job → 1 crisp memory) via `update` + `supersede`.

#### Expiry of plans and events

- **Pure rules** (`computeExpiry(kind, importance, eventDate, validUntil, timeZone, now)` in `memory-rules.ts`, unit-tested):
  - `fact | preference | person`: `null`.
  - `plan`: `endOfDay(validUntil) + 7d` if `validUntil` given; else `endOfDay(eventDate) + 14d` if `eventDate` given; else `now + 90d` for `importance <= 2` (`null` for `importance = 3`).
  - `event`: if `importance === 3` or `eventDate < today` (past life history), `null`; if upcoming logistical (`importance <= 2` and `eventDate >= today`), `endOfDay(eventDate) + 7d`.
- **Two-layer enforcement (0 extra LLM calls, 0 crons for dormant users):**
  1. *Read-time filter:* all active reads filter `status = 'active' AND (expires_at IS NULL OR expires_at > now)`. Expired items vanish from recall and Settings immediately.
  2. *Opportunistic sweep in `memory.run`:* marks `status = 'expired'` where `status = 'active' AND expires_at <= now` and deletes those vector IDs from Vectorize.

---

### 2.2 When memories are made (`JobsQueue` + `memory.run`)

Replace `memory-schedule.ts` and all `runMemoryJobs` DO alarms with `memory.run` on `JobsQueue` (from [background-jobs.md](background-jobs.md) §4). In `TiboAgent.onStart()`, cancel any leftover `runMemoryJobs` alarms once using a `memory_alarms_migrated` flag in `memory_state` (same pattern as `proactive_alarms_migrated`).

#### Moving LLM waits off the Durable Object's clock (3-phase split)

Calling `agent.runMemoryJobs()` from a queue handler would still bill DO GB-s during AI waits. Instead, `memory.run` runs inside the **stateless `AgentWorker` queue consumer** (Workers Paid: 5 min CPU / 15 min wall time, CPU-ms billing only) with tiny DO RPC bookends (~5–15 ms each):

```
JobsQueue consumer (stateless Worker, 0 DO GB-s during AI/R2/Vectorize I/O)
  │
  ├─ 1. DO RPC: agent.memoryCheckout({ jobId, trigger, now })          [~10 ms, SQLite only]
  │     • Acquires 10-min lease (`job_lease_id`, `job_lease_until`) — ≤1 in-flight run/user;
  │       longer than worst-case Phase 2 run (~4–8 min), released immediately in `finally` on error
  │     • Sweeps locally expired rows → returns their vector IDs to delete
  │     • Reads cached time_zone/first_name, budgets, watermarks, pending file metadata,
  │       sanitized message batch, active memories (if ≤40) + last 10 updated, due summary inputs,
  │       and any pending `forget` day-summary scrub tasks
  │     • Returns plain JSON `MemoryWorkPlan` (or `{ skipped: "busy" | "nothing" | "budget" }`)
  │
  ├─ 2. Stateless compute (Queue Worker):                              [0 DO GB-s]
  │     • Fetch R2 bytes directly from `env.TIBO_FILES` for pending file notes
  │     • Run `gemini-decision-1` pre-extraction gate on the message batch (skip Flash-Lite if < 0.30; log score)
  │     • Run Flash-Lite calls (`noteFiles`, gated `extract`/[`reconcile`], due summaries, day-summary scrubs, consolidation)
  │     • Query Vectorize (only if `activeCount > 40` and candidates exist)
  │     • Embed new/updated memories (+ day summaries if enabled) via `gemini-embedding-2`
  │
  ├─ 3. DO RPC: agent.memoryCommit(leaseId, delta)                     [~10 ms, SQLite only]
  │     • Verifies `leaseId` still matches & user not wiped
  │     • Writes file notes, memory adds/updates/supersedes (with `embedding_model = NULL`),
  │       summaries, monotonic watermarks, budget spend, 1 completed activity-log entry
  │     • Skips any update/supersede whose target row was deleted by user during Phase 2
  │     • Returns confirmed vector upserts + deletes + next follow-up hint, releases lease
  │
  └─ 4. Vectorize upsert / delete (Queue Worker) → DO RPC `memoryMarkEmbedded(ids)`
        • Upsert runs ONLY AFTER `memoryCommit` succeeds, so a concurrent `wipe()` never leaves
          orphan vectors in Vectorize.
        • If Worker crashes between step 3 and 4, rows remain `embedding_model IS NULL` and the
          next `memory.run` embeds them automatically.
```

**Lease policy:** use a single **10-minute lease** (`JOB_LEASE_MS = 10 * 60_000`) rather than mid-run lease renewals — simpler (zero extra DO RPCs), safely exceeds worst-case Phase 2 duration (up to `CALLS_PER_RUN = 8` Flash-Lite calls at `PARALLEL_CALLS = 4`, 120 s timeout each ≈ 4 min, or up to ~8 min if sequential `noteFiles` + `extract` + `reconcile` all hit slow tails, plus embeds), and still fits under Cloudflare Queues' 15-min Worker wall-time ceiling. On any caught error, Phase 2 calls `agent.memoryReleaseLease(leaseId)` in `finally` so retries don't wait for expiry; only an ungraceful Worker crash waits out the 10 minutes (matching today's `MEMORY_JOB_RETRY_S = 10 min`).

#### Triggers, batching, and coalescing (0 DO alarms)

All triggers enqueue `memory.run` onto `env.JOBS_QUEUE` with `delaySeconds`. To avoid extracting on tiny 4-exchange snippets (since Tibo's bubbles inflate raw row count 3×), threshold extraction on **user messages** (`EXTRACT_USER_MESSAGES = 12`, max batch `EXTRACT_MAX = 80` total rows) and a **60-minute** settle window (`SETTLE_MS = 60 * 60_000`), while `"remember that..."` remains instant during chat:

| Trigger | When enqueued | Delay | Coalescing / behavior |
|---|---|---|---|
| `turn` | End of `TiboAgent.exclusive()` when `hasPendingFiles`, `unextractedUserMessages >= 12`, `hasPastDayUnsummarized`, `hasDirtyRollups`, or `hasUnembedded` | `60 s` | Track `next_job_due_at` in `memory_state`; skip enqueue if an earlier or equal run is already queued (and not stale). |
| `idle` (settle) | End of `TiboAgent.exclusive()` when `0 < unextractedUserMessages < 12` | `3600 s` (60 min) | If the user sent a newer message <60 min ago when it fires (and `unextractedUserMessages < 12`), return `{ status: "more", delaySeconds: remaining }`. |
| `daily` (midnight) | Self-scheduled by `memory.run` itself when `summarized_seq < lastSeq` for today (also runs periodic consolidation if due) | `min(86_400, secsUntilLocalMidnight + 300)` | Uses Cloudflare Queues' 24h `delaySeconds` ceiling. **Only users who chatted today get a midnight job** — dormant users produce 0 jobs and 0 scheduler rows. |
| `continue` | When a slice hits `CALLS_PER_RUN` or `NOTES_PER_RUN` | `10 s` | Returned as `{ status: "more", delaySeconds: 10 }` (`dispatchJobBatch` re-enqueues automatically). |
| Retries | Transient LLM / AI Gateway / Vectorize failure | `60s → 300s → 1200s` | Native `dispatchJobBatch` backoff (`maxRetries: 5`) → `JobsDLQ` (`bg.dlq` log). Watchdog alarms deleted. |

#### Caps

Because `message_chunks` are dropped, ≤40-memory users use 1 LLM call instead of 2, and rollups stop firing nightly, a busy day needs only **3–8 model calls and 5–25 embeddings**. Propose tightening caps:

- **Per-user local-day caps (`memory_state`):**
  - `DAILY_JOB_CAP`: `{ modelCalls: 25, embeddings: 150 }` (down from `40 / 600`).
  - `DEV_DAILY_JOB_CAP`: `{ modelCalls: 300, embeddings: 2_000 }`.
  - `CALLS_PER_RUN = 8` (down from `12`), `NOTES_PER_RUN = 4`, `PARALLEL_CALLS = 4`.
- **Outer queue safety cap (`JobHandler.maxPerUserPerDay` in `JobScheduler`):**
  - `memory.run`: `24` slices/user/day (ample for active chat + catch-up; stops runaway loops).
  - `memory.migrate`: `20` slices/user/day (separate counter — never starves live `memory.run`).

---

### 2.3 Recall & prompt caching

#### When to search Vectorize

Keep both Dec 19 rules (and tune the inline ceiling):
1. **Small-memory inline bypass:** when `activeCount <= INLINE_MEMORY_LIMIT` (propose **20**, up from 14 — ~450 tokens, half the 900-token memory budget), read all active non-expired memories directly from DO SQLite sorted by `importance DESC, updated_at DESC`. **0 embedding calls, 0 Vectorize queries.**
2. **Short/acknowledgement bypass:** when `activeCount > INLINE_MEMORY_LIMIT`, run `shouldSearchMemories(unansweredText)` (skipping empty, emoji-only, and `ACK_WORDS` messages like `"ok"`, `"thanks"`, `"lol"`, `"confirm"`). Still include the core `importance = 3` memories from SQLite at zero cost; skip the embedding and Vectorize query.

#### How many memories go in

Keep `SECTION_BUDGET_TOKENS.memories = 900` tokens (~14–20 short memories):
- **Core profile (`importance = 3`):** top **6** active non-expired `importance = 3` memories, ordered deterministically by `created_at ASC, id ASC`.
- **Per-turn relevant (Vectorize):** top **8** matches (`filter: { type: "memory" }`, `score >= RELEVANT_SCORE`, calibrated for `gemini-embedding-2` in dev — start around `0.55`), excluding ids already in core. Apply a lightweight deterministic rerank in JS: `vectorScore + (importance === 3 ? 0.03 : importance === 2 ? 0.015 : 0) + (upcomingWithin14Days ? 0.04 : 0)`.
- Total cap when searching: **up to 14 memories** (or up to `INLINE_MEMORY_LIMIT` when inline), trimmed at 900 tokens, each given a per-turn `[m1]` ref for `remember` / `forget`.

#### Prompt placement for Gemini prefix caching (Dec 20 fix)

Gemini serializes `tools → system → messages`, matches from token 0, and checkpoints ~2,050 tokens before the end of the request. The Dec 20 `recentWindowStart` fix (`RECENT_STEP = 20`) stabilized `messages[0..n-2]`, raising step-1 cache hit rates from **0% → 81%**.

To preserve that cache hit rate:
- **Keep `What you remember about them` (all recalled memories) in `turnSections`** (prepended to `messages.at(-1)` by `buildTurnContext`), right alongside `Right now` and `Today snapshot`.
  - Why not put `core` memories in `system`? Per-turn Vectorize matches obviously vary every turn and would bust 100% of the prefix cache if placed in `system`. Even putting `core` in `system` would bust the entire history cache whenever `memory.run` or `remember`/`forget` updates a core memory mid-session — for only ~150 tokens saved. Keeping the whole memory block in `turnSections` keeps `system` immutable across an entire day's chat and keeps `[m1]` refs contiguous.
- **Keep `The story so far` in `sections` (system prompt):** with `week` dropped and `month`/`year` no longer rewritten every night, `story` changes **at most once per day** (at local midnight +5 min), so the system prompt + recent-window prefix stays cached across every turn of the day.

---

### 2.4 Summaries and conversation chunks

| Component | Decision | Why & how |
|---|---|---|
| **`summaries` ("The story so far")** | **Change (simplify)** | Keep narrative continuity across months/years, but **drop `week`** and stop nightly cascade rewrites. Keep 3 tiers: **`day`** (written once after a day ends, or mid-day past 80 messages), **`month`** (rolled weekly on Sundays while in-progress if ≥5 new days, and once on month close), and **`year`** (rolled on month close only, never nightly). In `storySection` (budget `1,200` tokens, down from `1,600`), show latest `year` (plus prior year if it fits), latest `month`, and the **last 3–5 `day` summaries** directly. Cuts summary LLM calls **~70%** (~1/active day instead of 4/active day) and stops nightly cache churn. |
| **`message_chunks`** | **Drop** | Only used by `search_conversation`. Accounts for **~85–90% of all Vectorize vectors and embedding tokens** per user while duplicating `messages` (already indexed by zero-cost SQLite FTS5 `messages_fts`). Dropping chunks eliminates most embedding and Vectorize spend and avoids migrating legacy chat chunks in step 11. |
| **`search_conversation` replacement** | **Hybrid FTS5 + memories + day summary vectors** | Combine three cheap, clean sources: (1) existing `messages_fts` (exact keywords + date range + `flagged` filter, $0), (2) new `summaries_fts` (FTS5 over `summaries.text`, $0), and (3) Vectorize query over `memories` (`m:<id>`) **plus 1 embedded vector per `day` summary** (`s:<YYYY-MM-DD>`, `type: "summary"`, `created_at` = start of day). Embedding day summaries adds only **1 vector/active day** (~95% fewer vectors than `message_chunks`) while preserving semantic search over past days ("when was I burnt out last spring?"). *(Open question #2 checks whether to include day summary vectors or keep Vectorize strictly memories-only.)* |

---

### 2.5 Embeddings: `gemini-embedding-2` through AI Gateway

#### Model parameters (from `https://aistudio.google.com/docs/embeddings` & `/docs/pricing`)

- **Model ID:** `gemini-embedding-2` (GA stable; `gemini-embedding-2-preview` is deprecated and aliases to `gemini-embedding-2`). Max input: **8,192 tokens**.
- **Dimensions:** **`768`** (Matryoshka Representation Learning supports 128–3,072; Google recommends `768`, `1536`, or `3072`).
  - Cloudflare Vectorize caps at **1,536 dimensions max** (`3072` is unsupported).
  - Google's MTEB benchmarks: `1536` = **68.17**, `768` = **67.99** (-0.18 pts, 99.7% quality at **half** the Vectorize stored/queried dimension footprint and 25% smaller than today's 1024-dim Qwen3).
  - **Auto-normalization:** `gemini-embedding-2` automatically L2-normalizes truncated dimensions (`768`, `1536`), so no manual client normalization is required.
- **Task types (documents vs queries):**
  - **Important difference from `gemini-embedding-001`:** `gemini-embedding-2` **does not support the `taskType` API parameter** (`RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`). Instead, Google's docs specify **prompt-formatted task prefixes** for text-only tasks (never add prefixes if/when embedding multimodal inputs later):
    - **Documents** (memories & day summaries): `title: {title} | text: {content}` — use `title: none | text: {memory.text}` for memories and `title: {dayLabel} | text: {summary.text}` for day summaries.
    - **Queries** (turn recall, `search_conversation`, `forget`, and `>40` reconcile lookup): `task: search result | query: {content}`.
  - Always pass `outputDimensionality: 768` and omit `taskType`.
- **Pricing (Google AI Studio Paid Tier — no training on user data):**
  - **Text input:** **`$0.20` per 1M tokens** (Batch API: `$0.10`/1M).
  - *(Reference for future multimodal use: images `$0.45`/1M, audio `$6.50`/1M, video `$12.00`/1M.)*

#### Routing through AI Gateway (`createAI` verification)

We inspected the installed `agents@0.31.0` (`dist/models/ai-sdk/index.d.ts`, `dist/ai-sdk-Kon40i0q.js`, `dist/images-CfuRCjwq.js`) and `@ai-sdk/google` (`dist/index.js`, `dist/index.d.ts`):

- `ai.embedding(...)` on `createAI({ binding: env.AI, id: env.AI_GATEWAY_ID })` only accepts Workers AI `@cf/...` string IDs.
- **However, `createAI` provides `ai.routed(model, options)`** specifically for non-language AI SDK v4 vendor models (`embedding`, `image`, `speech`, `transcription`).
- `@ai-sdk/google` already includes `"gemini-embedding-2"` in `GoogleEmbeddingModelId` (`GoogleEmbeddingModel`, `specificationVersion: "v4"`, `maxEmbeddingsPerCall: 100`, `baseURL: "https://generativelanguage.googleapis.com/v1beta"`).
- Wrapping it with `ai.routed(...)`:
  ```ts
  const ai = createAI({ binding: env.AI, id: env.AI_GATEWAY_ID });
  const model = ai.routed(
    createGoogle({ apiKey: "gateway" }).embedding("gemini-embedding-2"),
    {
      byokAlias: "default",
      metadata: { userId, purpose },
      headers: { "cf-aig-no-wholesale": "true" },
    },
  );
  ```
  1. Intercepts `doEmbed` via a `Proxy` and swaps `config.fetch` with `routedFetch`.
  2. Maps `generativelanguage.googleapis.com` → AI Gateway's **`google-ai-studio`** provider-native route through the `env.AI` binding.
  3. Strips `authorization` and `x-goog-api-key` so the gateway injects our stored Google key (`byokAlias: "default"`, failing closed on `cf-aig-no-wholesale: "true"`).
  4. Calls `:embedContent` for 1 value (`embed`) and `:batchEmbedContents` for 2–100 values (`embedMany`), passing `providerOptions: { google: { outputDimensionality: 768 } }` (and no `taskType`).
- **Verification & fallback:** verify both single (`embed`) and multi-item (`embedMany` → `:batchEmbedContents`) in `alchemy dev` via a `POST .../dev/embed-probe` endpoint (session 10a), checking AI Gateway logs show `byok: "default"`, `wholesale: false`, and 768-dim unit-norm vectors. (Note: `@ai-sdk/google`'s `doEmbed` sends `content.role = "user"` on `:batchEmbedContents` and leaves `usage: undefined`.) If `batchEmbedContents` or `ai.routed` hits any edge case with `gemini-embedding-2`, fall back to a ~40-line direct `env.AI.fetch` helper (same pattern as `api/src/muse-image.ts`):
  - `POST https://workers-binding.ai/ai-gateway/gateways/${id}/google-ai-studio/v1beta/models/gemini-embedding-2:embedContent` (single)
  - `POST https://workers-binding.ai/ai-gateway/gateways/${id}/google-ai-studio/v1beta/models/gemini-embedding-2:batchEmbedContents` (batch ≤100)
  - Headers: `content-type: application/json`, `cf-aig-byok-alias: default`, `cf-aig-no-wholesale: true`, `cf-aig-metadata: JSON.stringify({ userId, purpose })` (omitting `x-goog-api-key`).

#### New Vectorize index

Create `MemoryIndexV2 = Cloudflare.Vectorize.Index("TiboMemoryV2", { dimensions: 768, metric: "cosine", description: "Tibo memories and day summaries (gemini-embedding-2, 768d)" })` with metadata indexes on `type` (`"memory" | "summary"`), `kind` (string), and `created_at` (number). Namespace remains `userId`. Vector IDs: `m:<memoryId>` and `s:<YYYY-MM-DD>`.

#### Monthly cost estimate per active user

Assumptions: full monthly quota (**150 turns/mo**), 20 active days/mo, ~500 messages/mo, 10 files/mo, ~25 new/updated memories/mo, 20 day summaries/mo, ~10 `search_conversation` calls/mo:

| Line item | Volume / active user / mo | Unit rate | Monthly cost / user |
|---|---|---|---|
| `gemini-embedding-2` — turn recall queries (~100 after bypasses) | ~6,000 tokens | $0.20 / 1M | $0.0012 |
| `gemini-embedding-2` — memories + reconcile (~25 texts) | ~900 tokens | $0.20 / 1M | $0.0002 |
| `gemini-embedding-2` — day summaries (20 texts) + search/forget (~15) | ~4,050 tokens | $0.20 / 1M | $0.0008 |
| **Embeddings subtotal** | **~10,950 tokens** | | **~$0.0022 / mo** |
| `gemini-decision-1` — pre-extraction gate (~25 batches) + image checks | ~50k in, 0 out | $0.10 / $0 | ~$0.005 |
| `gemini-3.5-flash-lite` — gated extraction (+ inline merge) (~12 calls) | ~26k in, ~3.2k out | $0.30 / $2.50 | ~$0.016 |
| `gemini-3.5-flash-lite` — summaries (~21 calls, down from ~80) | ~31.5k in, ~4.2k out | $0.30 / $2.50 | ~$0.020 |
| `gemini-3.5-flash-lite` — file notes (10 files) | ~15k in, ~1.5k out | $0.30 / $2.50 | ~$0.008 |
| **Background LLM + decision subtotal** | | | **~$0.049 / mo** *(vs ~$0.14 today)* |
| **Vectorize (768d, Workers Paid)** | ~390 stored vecs (1 yr), ~120 queries | 50M queried + 10M stored free; $0.01/1M queried | **$0** within allowance (~$0.0004 marginal) |
| **Total memory system cost** | | | **~$0.05 / active user / mo** |

Embeddings are under **a quarter of a cent per active user per month**; even a 3× power user is <$0.01/mo in embeddings.

---

### 2.6 Safety: preventing poisoned memories

Enforce untrusted-input boundaries in **code** (`memory-rules.ts`, `TiboAgent.ts`), not only in prompts:

1. **Flagged messages & their files never enter memory:**
   - Fix `TiboAgent.checkIncoming()`: when any message is added to `flagged`, call `this.files.skipNote(file.id)` for **every attachment on that message**, even if the file's own check returned `"allow"`.
   - Defense in depth in `memoryCheckout()` / `noteFiles()`: filter out any attachment whose parent message has `flagged === true`, and keep replacing flagged messages in transcripts with `FLAGGED_LINE` (omitted from extraction candidates).
2. **Withheld relays & all relayed words stripped from extraction in code:**
   - Blocked incoming relays and blocked relay answers are already never written to `messages` (`syncReceived` / `syncSent`).
   - **New code guard:** when building the transcript for `extract()`, **strip `<relayed_message ...>...</relayed_message>` blocks completely** (replacing them with `[relayed message from @username — omitted]`). Only the user's own `role = 'user'` messages (and Tibo's conversational turns for context) are visible to extraction. Another person's relayed words can never plant a memory even if they slip past `safety.ts`.
   - In day summaries, keep only non-withheld relays with explicit untrusted framing (or summarize only the fact of the exchange + what the user answered).
3. **Files cannot plant false memories:**
   - Keep `noteFiles()`'s strict `memorable` gate (only personal lasting records like timetables, leases, offer letters, pet photos — or when the user's own text explicitly asks to remember it).
   - **Close the image safety gap with `gemini-decision-1` (plus note fallback):** confirmed in Google's Decisions API docs, `gemini-decision-1` accepts inline base64 images via `{ type: "image", data, mime_type, resolution: "medium" }` (up to 15 MB, $0.10/1M input tokens). Extend `safety.ts` (`DecisionBlock`) to send image blocks to `gemini-decision-1` for **both** hidden AI-instruction detection (`OTHERS_QUESTIONS`) **and** `memorable` classification in one call — blocking prompt-injection screenshots before they reach `noteFiles()` or extraction. Verify in `alchemy dev` that AI Gateway's `google/gemini-decision-1` catalog route accepts `{ type: "image", ... }` for PNG/JPEG/WebP/GIF; for any format or gateway path that rejects direct image blocks, keep the **note-then-classify fallback** (`classify(safetyRunner, note, "file")` on the generated note text when `memorable === true`, downgrading `memorable = false` if flagged).
   - Wrap file notes in `<attached_file_note name="...">...</attached_file_note>` in the extraction prompt so extraction never mistakes file text for the user's own words.
4. **Hardening the `remember` tool on untrusted turns:**
   - `relayTurn` already runs with `tools = {}`.
   - On normal turns, `remember()` checks that `sourceMessageId` is a non-flagged `role = 'user'` message from the current turn, and rejects calls when the turn had **zero user text** (e.g., file-only upload with no caption asking to remember) or when `read_live`/`read_diary` was called in the same turn without an explicit user request to remember.
5. **No re-extraction of forgotten memories:**
   - Deleting a memory hard-deletes its SQLite row and vector (zero retained text). Because `extracted_seq` advances monotonically, old messages are never re-extracted; extraction rules also instruct ignoring any fact the user asked Tibo to forget or retract.

---

### 2.7 User control

- **Seeing memories:** `GET /agents/tibo-agent/me/memories` returns active, non-expired memories (`status = 'active' AND (expires_at IS NULL OR expires_at > now)`), adding `eventDate`, `expiresAt`, and `source` to `TiboMemory`. Settings → Tibo → Memory and `/inbox` → Memory tab show kind icon, text, date ("Since Dec 2026"), optional expiry badge for time-bound plans/events, and client-side search/filter once >20 items.
- **Editing memories (new):**
  - `PATCH /agents/tibo-agent/me/memories/:id` on `TiboAgent.onRequest` (behind the existing session-pinned `/agents/*` proxy + Origin check).
  - Validates `{ text?: string (3..300), kind?: TiboMemoryKind, eventDate?: string | null }` with Zod.
  - Updates SQLite in place: sets `source = 'user_edit'`, `updated_at = now`, recomputes `expires_at` if `kind`/`eventDate` changed, sets `embedding_model = NULL`.
  - Immediately embeds the edited text via `gemini-embedding-2` and upserts `m:<id>` into Vectorize (marking `embedding_model`); if the embed/upsert call fails, returns `200` anyway and enqueues a `memory.run` job so the edit is still saved and indexed cleanly.
  - UI adds an inline edit action beside Delete in `TiboMemoryList` with optimistic update and rollback.
- **Deleting memories & scrubbing day summaries:**
  - `DELETE /agents/tibo-agent/me/memories/:id` deletes vector `m:<id>` from Vectorize (both `MEMORY_V2` and `MEMORY_LEGACY` during step 11) and hard-deletes the SQLite row.
  - **Day-summary scrubbing:** because `day` summaries are embedded into `TiboMemoryV2` (`s:<YYYY-MM-DD>`) and searchable by `search_conversation`, deleting or forgetting a memory must also remove it from affected `day` summaries so it cannot resurface via summary vectors or "The story so far":
    1. Before deleting the memory row, find affected `day` summary dates from the memory's `source_message_ids` timestamps plus a `summaries_fts` match on the memory's key terms (capped at e.g. 10 days).
    2. If any affected `day` summary exists, enqueue a `memory.run` job (`trigger: "forget"`, passing `{ scrubDays, forgottenText }` in the queue payload — never stored long-term in DO SQLite).
    3. In Phase 2 (stateless Queue Worker), make **one Flash-Lite call per affected day** to rewrite the `day` summary omitting any mention of the forgotten fact, commit the rewritten summary (updating `summaries` and `summaries_fts`, and marking its parent `month`/`year` rollup dirty if applicable), and **re-embed `s:<YYYY-MM-DD>`** into `TiboMemoryV2`.
- **"Forget this" in chat:** keep the two-step `forget(refs?, about?)` tool, adding a SQLite `LIKE` fallback alongside Vectorize query on `about` so newly added or exact-name memories are always found even before Vectorize finishes indexing. Hard-deletes row + vector and triggers the same day-summary scrub above. Update `MEMORY_RULES` copy to: *"Forgetting removes the memory and scrubs it from summaries, not the original chat messages themselves."*
- **Account deletion (`wipe()`):**
  - `TiboAgent.wipe()` closes WebSockets, unregisters from `JobScheduler`, deletes **every** vector ID ever written (`memories` — including superseded/expired rows whose earlier delete may have failed — plus `summaries` day vectors and legacy `message_chunks` until removed) in batches of 500 across **both** `MEMORY_V2` and `MEMORY_LEGACY` during the migration window, deletes R2 files, cancels any remaining legacy alarms, and calls `this.destroy()`. Throws on failure so `JobsQueue` retries.
  - Because `memoryCommit` verifies the DO lease **before** Phase 4 Vectorize upserts, an in-flight `memory.run` concurrent with `wipe()` fails at commit and never writes orphan vectors after deletion.

---

### 2.8 Neon impact confirmation

**Zero Neon wakes added — and one existing fallback leak removed.**
- All memory tables (`memories`, `summaries`, `memory_state`, `attachments`) live in `TiboAgent` DO SQLite; vectors live in Vectorize.
- Both `memory.run` and `memory.migrate` handlers declare **`touchesNeon: false`**, which `dispatchJobBatch` (`api/src/jobs/dispatch.ts:294`) enforces at runtime by withholding `ctx.domain`.
- Remove the legacy `tiboClient(env.DOMAIN).profile()` fallback from memory jobs (`TiboAgent.ts:794-804`): `time_zone` and `first_name` are already cached in `memory_state` on every interactive turn and proactive sync; if absent (e.g. dev seed), default to `"UTC"` / `"the user"` without touching Neon.

---

## 3. Migration plan (step 11 — `memory.migrate`)

Zero-downtime, slice-based backfill from `TiboMemory` (1024d Qwen3) to `TiboMemoryV2` (768d `gemini-embedding-2`), with **0 Neon wakes per slice** and **0 DO GB-s during embedding waits**:

1. **Dual-index state during migration:**
   - Track `vector_index_version` in each user's `memory_state` (`"v1"` default → `"v2"` once migrated; brand-new users with 0 memories start on `"v2"` immediately).
   - **Reads (`recall`, `search_conversation`, `forget`):** route to `MEMORY_V2` (`gemini-embedding-2`) if `"v2"`, else `MEMORY_LEGACY` (Qwen3). Users with `activeCount <= INLINE_MEMORY_LIMIT` already skip Vectorize on turns.
   - **Deletes & `wipe()`:** delete from **both** `MEMORY_V2` and `MEMORY_LEGACY` while `MEMORY_LEGACY` is bound.
2. **Enqueuing the fleet:**
   - During one scheduled 6h maintenance sweep (which already wakes Neon) or via an explicit dev/admin trigger, page user IDs from Postgres (`SELECT id FROM "user"`, 100/page) and enqueue `memory.migrate` with `{ targetModel: "gemini-embedding-2" }` and `idempotencyKey: "memory.migrate:gemini-embedding-2:<userId>"`.
   - Also lazy self-heal: on `TiboAgent.onConnect` or `memory.run`, if `vector_index_version !== "v2"`, enqueue `memory.migrate` immediately.
3. **Slice execution (`memory.migrate` handler, `touchesNeon: false`):**
   - `agent.memoryMigrateCheckout({ targetModel, limit: 50 })`: sweeps expired memories, returns up to 50 active non-expired memories where `embedding_model != 'gemini-embedding-2'` (plus up to 50 `day` summaries if summary vectors are enabled).
   - Queue Worker embeds the batch via `gemini-embedding-2` (≤100 texts in 1–2 `batchEmbedContents` calls, paced naturally by `JobsQueue` `maxConcurrency: 8`), upserts into `MEMORY_V2`.
   - `agent.memoryMigrateCommit(ids, targetModel)`: marks `embedding_model = 'gemini-embedding-2'`. When 0 rows remain: sets `vector_index_version = "v2"`, clears legacy `message_chunks` rows for this user, and finishes. If more remain, returns `{ status: "more", delaySeconds: 10 }`.
4. **What happens to summaries and chunks:**
   - **Summaries:** kept intact in DO SQLite (0 LLM re-summarization calls). Existing `day` summaries are embedded into `MEMORY_V2` (`s:<day>`) during `memory.migrate` (if enabled); legacy `week` rows are ignored by `storySection` and pruned on cutover.
   - **Chunks (`message_chunks`):** **not migrated** — cleared per user upon cutover to `"v2"`, saving ~90% of backfill tokens and Vectorize storage.
5. **Caps & failure safety:**
   - `memory.migrate` uses its own `maxPerUserPerDay = 20` slices (up to 1,000 items/user/day), independent of `DAILY_JOB_CAP` for `memory.run`.
   - Transient `429`/`5xx` errors retry via `dispatchJobBatch` (`60s → 300s → 1200s`, DLQ after 5 attempts).
6. **Removing the old index:**
   - Confirm 0 users remain on `"v1"`, 0 unresolved `memory.migrate` items in `JobsDLQ`, and 7 days of clean `MEMORY_V2` logs.
   - Ship a cleanup commit removing `MEMORY_LEGACY`, `TiboMemory` + its metadata indexes in `AgentWorker.ts` / `api/alchemy.run.ts`, the Qwen3 fallback in `embeddings.ts`, and `message_chunks` table cleanup. Confirm before deploying the Alchemy removal.

---

## 4. Build plan (step 10)

Split into four Claude Code sessions. Each session is self-contained, fits within the 7 GiB RAM rule (never run `tsc -b` or heavy builds while `alchemy dev` is running; run heavy checks one at a time), and uses one-line Conventional Commits under 72 chars.

### Session 10a — `gemini-embedding-2` client, `TiboMemoryV2`, and live probes

1. `feat: add gemini-embedding-2 client via AI Gateway` — implement `embedDocuments` / `embedQuery` in `api/src/tibo/embeddings.ts` with `createAI(...).routed(createGoogle(...).embedding("gemini-embedding-2"), ...)` (or direct `env.AI.fetch` fallback if probe finds an issue), `768` dims, prompt task prefixes (`title: ... | text: ...`, `task: search result | query: ...`), batching ≤100, and legacy Qwen3 exports kept for dual-read migration.
2. `feat: provision TiboMemoryV2 768-dim Vectorize index` — add `MemoryIndexV2` + metadata indexes in `AgentWorker.ts` and `api/alchemy.run.ts`; bind `MEMORY_V2` alongside `MEMORY`.
3. `feat: add dev embed-probe and decision-image probe routes` — `POST .../dev/embed-probe` to verify `gemini-embedding-2` (single + batch, unit-norm, cosine ranking, BYOK `byok: "default"` / `wholesale: false`) and verify `{ type: "image", data, mime_type, resolution }` on `google/gemini-decision-1` through AI Gateway in `alchemy dev` before building 10b/10c.

**Tests:** unit tests in `api/src/tibo/embeddings.test.ts` (prefix formatting, batch chunking, dimension validation, gateway headers) + live `alchemy dev` probe before proceeding to 10b.

### Session 10b — Schema v2, expiry/merge/safety rules, and recall/search

1. `feat: add memory status, source, expiry, and summaries FTS` — idempotent SQLite migrations in `api/src/tibo/memory.ts`, read-time expiry filter, `updateMemory`, `memoryCheckout` / `memoryCommit` / `memoryMarkEmbedded`, `summaries_fts` virtual table + triggers.
2. `feat: add memory expiry, safety-strip, and anti-bloat rules` — pure rules in `api/src/tibo/memory-rules.ts` (`computeExpiry`, `<relayed_message>` stripping for extraction, `EXTRACT_USER_MESSAGES = 12` / 60-min settle, `ACTIVE_MEMORY_CAP = 250` + consolidation trigger, 3-tier `day`/`month`/`year` cadence dropping `week`, updated `DAILY_JOB_CAP` and `INLINE_MEMORY_LIMIT`).
3. `fix: harden memory safety boundaries and dual-index recall` — fix `checkIncoming` → `files.skipNote()` on text-flagged messages, add image block support in `safety.ts`, add `remember` untrusted-turn guard, update `api/src/tibo/recall.ts` (`storySection` using recent days + month + year, `searchConversation` hybrid FTS5 + Vectorize, `forget` SQLite fallback, dual-index read routing by `vector_index_version`).

**Tests:** `memory-rules.test.ts`, `memory.test.ts` (migrations, expiry, checkout/commit lease checks), `recall.test.ts` (inline + short-reply bypasses, cache-safe `turnSections` placement in `context.test.ts`, flagged-message attachment exclusion, `<relayed_message>` stripping).

### Session 10c — Stateless `memory.run` and `memory.migrate` on `JobsQueue`

1. `feat: add stateless memory pipeline with decision gate` — `api/src/tibo/memory-pipeline.ts` implementing the 3-phase checkout (10-min lease + `finally` release) → Queue Worker LLM/R2/embed → commit → Vectorize → markEmbedded flow, `gemini-decision-1` pre-extraction gate (`0.30` threshold + structured score logging) + image safety/memorability check (with note-then-classify fallback), structured `Output.object` extraction/merge (single-call for ≤40 memories, 2-step + last-10-SQLite-rows for >40), day-summary scrub + re-embed on `forget`/delete, periodic consolidation pass, and day-summary embedding.
2. `feat: register memory.run and memory.migrate job handlers` — add both handlers to `api/src/jobs/handlers.ts` (`touchesNeon: false`, daily caps, `status: "more"` slicing, self-scheduled `daily` 24h delay, `trigger: "forget"` scrub payload) and extend `TiboJobTarget` + `api/src/agent.ts`.
3. `refactor: move memory jobs to JobsQueue and remove alarms` — enqueue `memory.run` from `TiboAgent.exclusive()` and `forget`/`DELETE /memories/:id`, cancel legacy `runMemoryJobs` alarms once in `onStart()`, delete `api/src/tibo/memory-schedule.ts`, update `wipe()` to clear both indexes.

**Tests:** `memory-pipeline.test.ts` (decision-gate `< 0.30` skip vs pass + score logging, single-call merge, >40 reconcile, `forget` day-summary scrub + re-embed, consolidation pass, 10-min lease conflict & error release, wipe-during-flight leaves 0 orphan vectors, budget caps), `jobs.test.ts` (`touchesNeon: false` runtime guard, `status: "more"` slicing, `memory.migrate` cutover), plus `alchemy dev` end-to-end turn → queue → extract → recall → forget-scrub verification.

### Session 10d — Memory editing UI and docs

1. `feat: add PATCH /memories/:id endpoint in TiboAgent` — Zod validation, `source = 'user_edit'`, inline re-embed + Vectorize upsert with `memory.run` fallback, updated `TiboMemory` protocol fields.
2. `feat: support editing memories and expiry labels in UI` — update `web/src/hooks/use-tibo-memories.ts` and `web/src/components/tibo-memory-list.tsx` (inline edit with optimistic save/rollback, expiry indicator, search/filter).
3. `docs: update architecture and background-jobs for memory v2` — update `notes/architecture.md` (§7.2, §7.3, §7.9, §7.10) and `notes/background-jobs.md` once 10c/10d are verified.

**Tests:** HTTP memory CRUD tests (GET/PATCH/DELETE, 404 on expired/superseded, `user_edit` protection against auto-overwrite) + manual UI check in Settings → Tibo → Memory and `/inbox` Memory tab.

---

## 5. Open questions for you

1. **Extraction cadence — 60-min session settle (or 12 user msgs) vs once daily at midnight?**
   Extracting after 12 user messages or 60 min of quiet keeps same-day recall fresh across long gaps, while once-daily at midnight gives full-day context and even fewer calls (`"remember that..."` is instant either way).
   *Recommendation:* **12 user messages or 60-min settle** (gated by `gemini-decision-1`).
2. **Active memory cap — `250` with monthly consolidation?**
   Triggers consolidation once a user passes `150` active memories (every 30d) or hits `240`, keeping Settings browsable and recall clean (`explicit` and `user_edit` memories are never auto-pruned).
   *Recommendation:* **Yes (`250` cap, consolidate above `150`).**
3. **Embedding dimensions — `768` vs `1536`?**
   `768` scores 67.99 vs 68.17 MTEB (99.7% of 1536 quality) at half the Vectorize stored/queried dimension cost.
   *Recommendation:* **`768`**.
4. **Replacing `message_chunks` — embed `day` summaries or keep Vectorize strictly memories-only?**
   Embedding 1 vector per `day` summary (~160 tokens/active day, ~95% fewer vectors than chunks) keeps semantic date search ("when was I stressed about work last spring?") in `search_conversation`. Keeping Vectorize memories-only relies on FTS5 over `messages` + `summaries` for conversation history.
   *Recommendation:* **Embed `day` summaries** (`s:<YYYY-MM-DD>`).
5. **Inline memory bypass ceiling — keep `14` or bump to `20`?**
   Bumping `INLINE_MEMORY_LIMIT` from `14` to `20` uses ~450 tokens (half the 900-token memory budget) and avoids Vectorize + embedding calls for new users for longer.
   *Recommendation:* **`20`**.
6. **Summary tiers — drop `week` and roll `month` weekly?**
   Showing the last 3–5 `day` summaries directly in "The story so far" replaces `week` with sharper recent context, and rolling `month` weekly (Sundays) + on close and `year` on month close cuts summary LLM calls ~70%.
   *Recommendation:* **Drop `week`; keep `day` (last 3–5), `month`, `year`.**
7. **User memory controls & expired visibility:**
   - Single-memory `forget` / delete now scrubs affected `day` summaries and re-embeds their vectors (plus marks parent `month`/`year` rollups dirty) so forgotten facts cannot resurface via summary search. Should we also add a confirmed **"Clear all memories"** button in Settings → Tibo → Memory (and if cleared, keep or clear summaries)?
   - Hide expired plans/events automatically after the 7-day grace window (like superseded ones) or show a collapsed archive?
   *Recommendation:* **Add confirmed "Clear all memories" (clearing active memories + vectors while keeping diary summaries unless user deletes account) and hide expired memories automatically.**
