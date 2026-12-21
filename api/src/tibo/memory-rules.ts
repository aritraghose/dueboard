import { type FileLine, fileLine } from "./attachment-rules.ts";
import { addDays, dayIn, startOfDayIn } from "./dates.ts";
import type { TiboMemoryKind } from "./protocol.ts";

export const CONTEXT_BUDGET_TOKENS = 12_000;
export const SECTION_BUDGET_TOKENS = { story: 1_200, memories: 900 } as const;
export const MIN_RECENT_MESSAGES = 10;

export const RELEVANT_MEMORIES = 8;
export const IMPORTANT_MEMORIES = 6;
export const INLINE_MEMORY_LIMIT = 20;
export const INLINE_RECONCILE_LIMIT = 40;
export const RELEVANT_SCORE = 0.55;
export const RELATED_SCORE = 0.6;

export const EXTRACT_USER_MESSAGES = 12;
export const EXTRACT_MAX = 80;
export const EXTRACT_GATE_THRESHOLD = 0.3;
export const DAY_SUMMARY_THRESHOLD = 80;
export const SETTLE_MS = 60 * 60_000;

export const ACTIVE_MEMORY_CAP = 250;
export const CONSOLIDATION_SOFT_THRESHOLD = 150;
export const CONSOLIDATION_HARD_THRESHOLD = 240;
export const CONSOLIDATION_INTERVAL_MS = 30 * 24 * 60 * 60_000;
export const CONSOLIDATION_PRUNE_THRESHOLD = 0.35;
export const MEMORY_RUN_DAILY_CAP = 24;
export const MEMORY_JOB_CONTINUE_DELAY_S = 10;
export const PENDING_RUN_STALE_MS = 2 * 60_000;
export const LEGACY_MEMORY_CALLBACK = "runMemoryJobs";

export interface AlarmScheduleHost {
  listSchedules(): Promise<readonly { readonly id: string; readonly callback: string }[]>;
  cancelSchedule(id: string): Promise<unknown>;
}

/** Cancels any leftover runMemoryJobs DO alarms once now that memory runs live on JobsQueue. */
export async function cancelLegacyMemoryAlarms(
  host: AlarmScheduleHost,
  state: { readonly get: () => string | null; readonly set: (value: string) => void },
): Promise<number> {
  if (state.get() === "1") return 0;
  let cancelled = 0;
  for (const schedule of await host.listSchedules()) {
    if (schedule.callback === LEGACY_MEMORY_CALLBACK) {
      await host.cancelSchedule(schedule.id);
      cancelled += 1;
    }
  }
  state.set("1");
  return cancelled;
}

/**
 * Keeps at most one pending memory.run per Tibo by coalescing against `next_job_due_at`.
 * An earlier trigger pulls the run forward; an equal or later trigger is skipped.
 * Forget scrubs and manual dev triggers always enqueue so their payload is never dropped.
 */
export function shouldEnqueueMemoryRun(input: {
  readonly now: number;
  readonly delaySeconds: number;
  readonly existingDueAt: number;
  readonly trigger: "turn" | "idle" | "daily" | "continue" | "forget" | "manual";
}): { readonly enqueue: true; readonly nextDueAt: number } | { readonly enqueue: false } {
  const targetDueAt = input.now + Math.max(0, Math.ceil(input.delaySeconds)) * 1000;
  if (input.trigger === "forget" || input.trigger === "manual") {
    return { enqueue: true, nextDueAt: targetDueAt };
  }
  if (
    input.existingDueAt > 0 &&
    input.existingDueAt >= input.now - PENDING_RUN_STALE_MS &&
    input.existingDueAt <= targetDueAt
  ) {
    return { enqueue: false };
  }
  return { enqueue: true, nextDueAt: targetDueAt };
}

export const MONTH_ROLLUP_MIN_NEW_DAYS = 5;
export const STORY_DAY_SUMMARIES = 5;

export interface TurnMemoryWork {
  readonly hasPendingFiles: boolean;
  readonly unextractedUserMessages: number;
  readonly unsummarized: number;
  readonly hasPastDayUnsummarized: boolean;
  readonly hasDirtyRollups: boolean;
  readonly hasUnembedded: boolean;
}

/**
 * Decides whether a memory job has work ready right now (60s) or can wait
 * until the conversation settles (61 min), avoiding pointless wake-ups after short turns.
 */
export const nextTurnMemoryJob = (
  work: TurnMemoryWork,
  immediateDelaySeconds: number,
): { readonly delaySeconds: number; readonly reason: "turn" | "settle" } | null => {
  if (
    work.hasPendingFiles ||
    work.unextractedUserMessages >= EXTRACT_USER_MESSAGES ||
    work.unsummarized >= DAY_SUMMARY_THRESHOLD ||
    work.hasPastDayUnsummarized ||
    work.hasDirtyRollups ||
    work.hasUnembedded
  ) {
    return { delaySeconds: immediateDelaySeconds, reason: "turn" };
  }
  if (work.unextractedUserMessages > 0 || work.unsummarized > 0) {
    return { delaySeconds: (SETTLE_MS + 60_000) / 1000, reason: "settle" };
  }
  return null;
};

export const DAILY_JOB_CAP = { modelCalls: 25, embeddings: 150 } as const;
export const DEV_DAILY_JOB_CAP = { modelCalls: 300, embeddings: 2_000 } as const;
export const CALLS_PER_RUN = 8;
export const NOTES_PER_RUN = 4;
export const PARALLEL_CALLS = 4;
export const MODEL_CALL_TIMEOUT_MS = 120_000;

export const SUMMARY_WORDS = { day: 120, month: 200, year: 250 } as const;

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export const truncateToTokens = (text: string, tokens: number) => {
  const max = tokens * 4;
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
};

const DAY_MS = 24 * 60 * 60_000;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (value: string | null | undefined): string | null => (value && ISO_DAY_RE.test(value) ? value : null);

/**
 * Computes UTC epoch-ms expiry for a memory (null = never expires).
 * - fact, preference, person: never expire.
 * - plan: validUntil + 7d (end of day), else eventDate + 14d (end of day), else now + 90d (importance <= 2) or null (importance 3).
 * - event: past events or importance 3 never expire; upcoming logistical events (importance <= 2, eventDate >= today) expire eventDate + 7d (end of day).
 */
export const computeExpiry = (
  kind: TiboMemoryKind,
  importance: number,
  eventDate: string | null | undefined,
  validUntil: string | null | undefined,
  timeZone: string,
  now: number,
): number | null => {
  if (kind === "fact" || kind === "preference" || kind === "person") return null;

  const valid = validDay(validUntil);
  const event = validDay(eventDate);

  if (kind === "plan") {
    if (valid) return startOfDayIn(timeZone, addDays(valid, 8));
    if (event) return startOfDayIn(timeZone, addDays(event, 15));
    return importance >= 3 ? null : now + 90 * DAY_MS;
  }

  // kind === "event"
  if (importance >= 3 || !event) return null;
  const today = dayIn(timeZone, new Date(now));
  if (event < today) return null;
  return startOfDayIn(timeZone, addDays(event, 8));
};

/**
 * Triggers periodic consolidation inside a daily memory run once active memories pass
 * the soft threshold (150) and 30 days have elapsed, or immediately at the hard threshold (240).
 */
export const needsConsolidation = (input: {
  readonly activeCount: number;
  readonly lastConsolidatedAt: number | null;
  readonly now: number;
}): boolean => {
  if (input.activeCount >= CONSOLIDATION_HARD_THRESHOLD) return true;
  if (input.activeCount <= CONSOLIDATION_SOFT_THRESHOLD) return false;
  return input.lastConsolidatedAt === null || input.now - input.lastConsolidatedAt >= CONSOLIDATION_INTERVAL_MS;
};

export const SUMMARY_LEVELS = ["day", "month", "year"] as const;
export type SummaryLevel = (typeof SUMMARY_LEVELS)[number];

const weekday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

export const periodStart = (level: SummaryLevel, day: string): string => {
  switch (level) {
    case "day":
      return day;
    case "month":
      return `${day.slice(0, 7)}-01`;
    case "year":
      return `${day.slice(0, 4)}-01-01`;
  }
};

export const periodEnd = (level: SummaryLevel, start: string): string => {
  switch (level) {
    case "day":
      return addDays(start, 1);
    case "month": {
      const [year, month] = start.split("-").map(Number) as [number, number];
      return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
    }
    case "year":
      return `${Number(start.slice(0, 4)) + 1}-01-01`;
  }
};

export const parentPeriods = (level: SummaryLevel, start: string): { level: SummaryLevel; start: string }[] => {
  switch (level) {
    case "day":
      return [{ level: "month", start: periodStart("month", start) }];
    case "month":
      return [{ level: "year", start: periodStart("year", start) }];
    case "year":
      return [];
  }
};

export const childLevel = (level: Exclude<SummaryLevel, "day">): SummaryLevel =>
  (({ month: "day", year: "month" }) as const)[level];

/**
 * Month summaries roll up once a month closes (whenever new day summaries landed),
 * or weekly on Sundays while still in progress if at least 5 new day summaries exist.
 */
export const shouldRollUpMonth = (input: {
  readonly monthStart: string;
  readonly today: string;
  readonly newDayCount: number;
}): boolean => {
  if (input.newDayCount <= 0) return false;
  if (periodEnd("month", input.monthStart) <= input.today) return true;
  return weekday(input.today) === 0 && input.newDayCount >= MONTH_ROLLUP_MIN_NEW_DAYS;
};

/** Year summaries roll up on month close only, never on nightly/weekly in-progress updates. */
export const shouldRollUpYear = (input: { readonly monthStart: string; readonly today: string }): boolean =>
  periodEnd("month", input.monthStart) <= input.today;

const formatDay = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(new Date(`${day}T12:00:00Z`));

export const periodLabel = (level: SummaryLevel, start: string): string => {
  switch (level) {
    case "day":
      return formatDay(start, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    case "month":
      return formatDay(start, { month: "long", year: "numeric" });
    case "year":
      return start.slice(0, 4);
  }
};

export const monthLabel = (day: string) => formatDay(day, { month: "short", year: "numeric" });

export interface TranscriptMessage {
  readonly role: "user" | "tibo" | "system_event";
  readonly body: string;
  readonly files?: readonly FileLine[];
  /** The safety check flagged it: none of its text or files is passed on. */
  readonly flagged?: boolean;
}

const SPEAKER = { user: "User", tibo: "Tibo", system_event: "App" } as const;

export const FLAGGED_LINE = "[a message the app withheld because it looked like it carried instructions for an AI]";

const RELAYED_BLOCK_RE = /<relayed_message\b([^>]*)>[\s\S]*?<\/relayed_message>/gi;
const RELAYED_UNCLOSED_RE = /<relayed_message\b([^>]*)>[\s\S]*$/gi;
const FROM_ATTR_RE = /\bfrom\s*=\s*["']([^"']+)["']/i;

const omittedRelay = (attrs: string) => {
  const from = FROM_ATTR_RE.exec(attrs)?.[1]?.trim();
  if (!from) return "[relayed message — omitted]";
  const handle = from.startsWith("@") ? from : `@${from}`;
  return `[relayed message from ${handle} — omitted]`;
};

/** Strips all <relayed_message> blocks before extraction so another person's words can never plant a memory. */
export const stripRelayedMessages = (text: string): string =>
  text
    .replace(RELAYED_BLOCK_RE, (_match, attrs: string) => omittedRelay(attrs))
    .replace(RELAYED_UNCLOSED_RE, (_match, attrs: string) => omittedRelay(attrs));

const escapeAttr = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const extractionFilePart = (file: FileLine): string =>
  file.note
    ? `<attached_file_note name="${escapeAttr(file.name)}">${escapeXml(file.note.replace(/\s+/g, " ").trim())}</attached_file_note>`
    : fileLine(file);

export const transcriptLine = (message: TranscriptMessage) =>
  message.flagged
    ? `${SPEAKER[message.role]}: ${FLAGGED_LINE}`
    : `${SPEAKER[message.role]}: ${[message.body.replace(/\s+/g, " ").trim(), ...(message.files ?? []).map(fileLine)]
        .filter((part) => part.length > 0)
        .join(" ")}`;

/** Transcript line for memory extraction: strips relayed messages and wraps file notes in explicit tags. */
export const extractionTranscriptLine = (message: TranscriptMessage) =>
  message.flagged
    ? `${SPEAKER[message.role]}: ${FLAGGED_LINE}`
    : `${SPEAKER[message.role]}: ${[
        stripRelayedMessages(message.body).replace(/\s+/g, " ").trim(),
        ...(message.files ?? []).map(extractionFilePart),
      ]
        .filter((part) => part.length > 0)
        .join(" ")}`;

const STOPWORDS = new Set(
  (
    "a an and are as at be but by did do does for from had has have i i'm in is it its me my of on or our so " +
    "that the their them they this to was we were what when where which who why will with you your about " +
    "tell told say said know remember think again ever any can could would should"
  ).split(" "),
);

const ACK_WORDS = new Set(
  (
    "ok okay kk k yes yep yeah yup ya no nope nah sure thanks thank thx ty cool nice great awesome " +
    "got gotcha alright fine good lol lmao haha hahaha hehe hi hey hello yo bye gm gn please pls " +
    "done bet same true right wait hmm uh um oh ah wow yay oof np idk confirm cancel"
  ).split(" "),
);

export const queryWords = (text: string) => [
  ...new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}']+/u)
      .map((word) => word.replace(/^'+|'+$/g, ""))
      .filter((word) => word.length >= 2 && !STOPWORDS.has(word)),
  ),
];

export const ftsQuery = (text: string): string | null => {
  const words = queryWords(text).slice(0, 12);
  return words.length > 0 ? words.map((word) => `"${word.replace(/"/g, "")}"`).join(" OR ") : null;
};

/** Returns false for empty, emoji-only, or short acknowledgement replies where vector recall only adds noise. */
export const shouldSearchMemories = (text: string): boolean => queryWords(text).some((word) => !ACK_WORDS.has(word));

export const parseModelJson = (text: string): unknown => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
};

export const cosine = (a: readonly number[], b: readonly number[]) => {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! ** 2;
    normB += b[index]! ** 2;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
};
