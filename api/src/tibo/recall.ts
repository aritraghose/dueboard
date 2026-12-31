/// <reference types="@cloudflare/workers-types" />

import {
  classify,
  DECISION_IMAGE_MAX_BYTES,
  DECISION_IMAGE_MIME_TYPES,
  type DecisionBlock,
  type DecisionRunner,
  imageBlock,
  ownNeedsCheck,
  pdfBlock,
  type SafetyAction,
} from "../safety.ts";
import { TURN_FILE_MAX_BYTES } from "./attachment-rules.ts";
import type { ContextSection } from "./context.ts";
import { addDays, dayIn, startOfDayIn } from "./dates.ts";
import { embedDocuments, embedQuery } from "./embeddings.ts";
import {
  type MemoryEnv,
  type MemoryRow,
  type MemoryStore,
  memoryVector,
  memoryVectorId,
  parseVectorId,
} from "./memory.ts";
import {
  computeExpiry,
  estimateTokens,
  ftsQuery,
  IMPORTANT_MEMORIES,
  INLINE_MEMORY_LIMIT,
  monthLabel,
  periodEnd,
  periodLabel,
  queryWords,
  RELATED_SCORE,
  RELEVANT_MEMORIES,
  RELEVANT_SCORE,
  SECTION_BUDGET_TOKENS,
  STORY_DAY_SUMMARIES,
  type SummaryLevel,
  shouldSearchMemories,
  truncateToTokens,
} from "./memory-rules.ts";
import type { TiboAttachment, TiboAttachmentKind, TiboMemoryKind, TiboMessage, TiboRole } from "./protocol.ts";
import type { Thread } from "./thread.ts";

export interface RecallContext {
  readonly env: MemoryEnv;
  readonly userId: string;
  readonly store: MemoryStore;
  readonly thread: Thread;
  readonly timeZone: string;
  readonly today: string;
}

export interface RememberTurnContext {
  /** The user's own text in this turn (from unanswered, non-flagged user messages). */
  readonly userText: string;
  /** Whether read_live or read_diary ran earlier in this turn. */
  readonly readUntrusted?: boolean;
}

export class MemoryRefs {
  private readonly byRef = new Map<string, string>();
  private readonly byId = new Map<string, string>();

  /** `ids` in the order they got their refs, from `save`. */
  constructor(ids: readonly string[] = []) {
    for (const id of ids) this.ref(id);
  }

  save(): string[] {
    return [...this.byId.keys()];
  }

  ref(id: string): string {
    let ref = this.byId.get(id);
    if (!ref) {
      ref = `m${this.byId.size + 1}`;
      this.byId.set(id, ref);
      this.byRef.set(ref, id);
    }
    return ref;
  }

  resolve(refs: readonly string[]): string[] {
    return refs.map((ref) => this.byRef.get(ref.trim().toLowerCase())).filter((id): id is string => id !== undefined);
  }
}

const STORY_SHARE: Record<SummaryLevel, number> = { year: 340, month: 300, day: 150 };
const STORY_REQUIRED_DAYS = 3;

export const storySection = (store: MemoryStore, today: string): ContextSection | null => {
  const [thisYear, lastYear] = store.latestSummaries("year", 2);
  const [latestMonth] = store.latestSummaries("month", 1);
  const days = store.latestSummaries("day", STORY_DAY_SUMMARIES).reverse();
  const optionalDays = Math.max(0, days.length - STORY_REQUIRED_DAYS);

  const parts: { readonly level: SummaryLevel; readonly summary: (typeof days)[number]; readonly dropOrder: number }[] =
    [
      ...(lastYear ? [{ level: "year" as const, summary: lastYear, dropOrder: 1 }] : []),
      ...(thisYear ? [{ level: "year" as const, summary: thisYear, dropOrder: 0 }] : []),
      ...(latestMonth ? [{ level: "month" as const, summary: latestMonth, dropOrder: 0 }] : []),
      ...days.map((summary, index) => ({
        level: "day" as const,
        summary,
        dropOrder: index < optionalDays ? 2 + index : 0,
      })),
    ];
  if (parts.length === 0) return null;

  const lines = parts.map(({ level, summary, dropOrder }) => {
    const inProgress = periodEnd(level, summary.periodStart) > today;
    const label = `${periodLabel(level, summary.periodStart)}${inProgress && level !== "day" ? " (so far)" : ""}`;
    const text = `${label}: ${truncateToTokens(summary.text, STORY_SHARE[level])}`;
    return { dropOrder, text, tokens: estimateTokens(text) };
  });

  // Drop optional items (prior year first, then oldest extra days) until within the 1,200-token budget.
  const kept = [...lines];
  let total = kept.reduce((sum, line) => sum + line.tokens, 0);
  while (total > SECTION_BUDGET_TOKENS.story) {
    let bestIndex = -1;
    for (let i = 0; i < kept.length; i += 1) {
      const order = kept[i]!.dropOrder;
      if (order === 0) continue;
      if (bestIndex === -1 || order < kept[bestIndex]!.dropOrder) bestIndex = i;
    }
    if (bestIndex === -1) break;
    total -= kept[bestIndex]!.tokens;
    kept.splice(bestIndex, 1);
  }

  return {
    title: "The story so far",
    body: [
      "Summaries of your older conversations with them, oldest first (the recent messages below are newer):",
      ...kept.map((line) => line.text),
    ].join("\n\n"),
  };
};

export async function recallMemories(ctx: RecallContext, text: string, now = Date.now()): Promise<MemoryRow[]> {
  const activeCount = ctx.store.countActive(now);
  if (activeCount === 0) return [];
  if (activeCount <= INLINE_MEMORY_LIMIT) {
    return ctx.store
      .listActive(INLINE_MEMORY_LIMIT, now)
      .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt);
  }
  const important = ctx.store.recentImportant(3, IMPORTANT_MEMORIES, now);
  let relevant: MemoryRow[] = [];
  if (shouldSearchMemories(text)) {
    try {
      const vector = await embedQuery(ctx.env, text, { userId: ctx.userId, purpose: "recall" });
      const { matches } = await ctx.env.MEMORY.query(vector, {
        namespace: ctx.userId,
        topK: RELEVANT_MEMORIES,
        filter: { type: "memory" },
      });
      const scoreById = new Map<string, number>();
      for (const match of matches) {
        if (match.score < RELEVANT_SCORE) continue;
        const parsed = parseVectorId(match.id);
        if (parsed?.type === "memory" && !scoreById.has(parsed.id)) scoreById.set(parsed.id, match.score);
      }
      const horizon = addDays(ctx.today, 14);
      const rerankScore = (memory: MemoryRow) => {
        const base = scoreById.get(memory.id) ?? 0;
        const importanceBoost = memory.importance === 3 ? 0.03 : memory.importance === 2 ? 0.015 : 0;
        const upcomingBoost =
          memory.eventDate !== null && memory.eventDate >= ctx.today && memory.eventDate <= horizon ? 0.04 : 0;
        return base + importanceBoost + upcomingBoost;
      };
      relevant = ctx.store
        .activeMemories([...scoreById.keys()], now)
        .sort((a, b) => rerankScore(b) - rerankScore(a) || a.id.localeCompare(b.id));
    } catch (error) {
      console.error("Recalling memories failed", error);
    }
  }
  return [...new Map([...relevant, ...important].map((memory) => [memory.id, memory])).values()];
}

export const memoriesSection = (
  memories: readonly MemoryRow[],
  refs: MemoryRefs,
  timeZone: string,
): ContextSection | null => {
  if (memories.length === 0) return null;
  const intro =
    "Lasting things you've learned about them in past conversations, most relevant first. They outrank your guesses, and a newer fact wins over an older one. The [m1]-style refs are for the remember and forget tools; never show them.";
  const lines: string[] = [];
  let tokens = estimateTokens(intro);
  for (const memory of memories) {
    const line = `- [${refs.ref(memory.id)}] ${memory.text} (${memory.kind}, since ${monthLabel(dayIn(timeZone, new Date(memory.createdAt)))})`;
    if (tokens + estimateTokens(line) > SECTION_BUDGET_TOKENS.memories) break;
    lines.push(line);
    tokens += estimateTokens(line);
  }
  return { title: "What you remember about them", body: [intro, ...lines].join("\n") };
};

const WHO: Record<TiboRole, string> = { user: "user", tibo: "you", system_event: "app" };

export async function searchConversation(
  ctx: RecallContext,
  refs: MemoryRefs,
  input: { query: string; from?: string; to?: string },
) {
  const from = input.from ? startOfDayIn(ctx.timeZone, input.from) : undefined;
  const to = input.to ? startOfDayIn(ctx.timeZone, addDays(input.to, 1)) : undefined;
  const filter = (type: "memory" | "summary"): VectorizeVectorMetadataFilter =>
    from !== undefined || to !== undefined
      ? { type, created_at: { $gte: from ?? 0, $lt: to ?? Number.MAX_SAFE_INTEGER } }
      : { type };

  const match = ftsQuery(input.query);
  const keywordMessages = match ? ctx.thread.search(match, { from, to, limit: 8 }) : [];
  const keywordSummaries = match
    ? ctx.store.searchSummaries(match, {
        ...(input.from ? { fromDay: input.from } : {}),
        ...(input.to ? { toDay: input.to } : {}),
        limit: 4,
      })
    : [];

  const summaryExcerpts = new Map<string, { day: string; who: string; text: string }>();
  for (const hit of keywordSummaries) {
    summaryExcerpts.set(`${hit.level}:${hit.periodStart}`, {
      day: hit.periodStart,
      who: "summary",
      text: truncateToTokens(hit.snippet || hit.text, 140),
    });
  }

  let memories: MemoryRow[] = [];
  try {
    const vector = await embedQuery(ctx.env, input.query, { userId: ctx.userId, purpose: "recall" });
    const [summaries, facts] = await Promise.all([
      ctx.env.MEMORY.query(vector, { namespace: ctx.userId, topK: 6, filter: filter("summary") }),
      ctx.env.MEMORY.query(vector, { namespace: ctx.userId, topK: 4, filter: filter("memory") }),
    ]);
    const summaryDays = summaries.matches
      .filter((found) => found.score >= RELEVANT_SCORE)
      .map((found) => parseVectorId(found.id))
      .filter((parsed) => parsed?.type === "summary")
      .map((parsed) => parsed!.id);
    for (const summary of ctx.store.summariesByPeriods("day", summaryDays)) {
      const key = `day:${summary.periodStart}`;
      if (!summaryExcerpts.has(key)) {
        summaryExcerpts.set(key, {
          day: summary.periodStart,
          who: "summary",
          text: truncateToTokens(summary.text, 140),
        });
      }
    }
    memories = ctx.store.activeMemories(
      facts.matches
        .filter((found) => found.score >= RELATED_SCORE)
        .map((found) => parseVectorId(found.id))
        .filter((parsed) => parsed?.type === "memory")
        .map((parsed) => parsed!.id),
    );
  } catch (error) {
    console.error("Searching the conversation by meaning failed", error);
  }

  const excerpts = [
    ...keywordMessages.map((hit) => ({
      day: dayIn(ctx.timeZone, new Date(hit.createdAt)),
      who: hit.call ? "a voice call you two had" : WHO[hit.role],
      text: hit.snippet,
    })),
    ...summaryExcerpts.values(),
  ].sort((a, b) => a.day.localeCompare(b.day));
  return {
    excerpts: excerpts.map(({ day, who, text }) => ({ date: day, who, text })),
    ...(memories.length > 0
      ? { remembered: memories.map((memory) => ({ ref: refs.ref(memory.id), text: memory.text })) }
      : {}),
    ...(excerpts.length === 0 && memories.length === 0
      ? { note: "Nothing found. Say so honestly; don't guess what was said." }
      : {}),
  };
}

const EXPLICIT_REMEMBER_RE = /\b(remember|don['’]?t forget|keep in mind|note that|save that|memoriz\w*|memorise\w*)\b/i;

export const hasExplicitRememberRequest = (text: string): boolean => EXPLICIT_REMEMBER_RE.test(text);

export async function remember(
  ctx: RecallContext,
  refs: MemoryRefs,
  input: {
    text: string;
    kind: TiboMemoryKind;
    replaces: readonly string[];
    sourceMessageId: string | null;
    /** The call it was said on. Its message, under this id, is only saved once the call ends. */
    callId?: string;
    eventDate?: string | null;
    turn?: RememberTurnContext;
  },
) {
  const sourceMessage = input.sourceMessageId ? ctx.thread.get(input.sourceMessageId) : null;
  const sourceId = input.callId ?? (sourceMessage?.role === "user" && !sourceMessage.flagged ? sourceMessage.id : null);
  if (sourceId === null) {
    return {
      memory: null,
      replaced: [],
      answer: { error: "Not saved: can only remember something from the user's own message." },
    };
  }
  const userText = (input.turn ? input.turn.userText : (sourceMessage?.body ?? "")).trim();
  if (!userText) {
    return {
      memory: null,
      replaced: [],
      answer: { error: "Not saved: the user didn't write a message asking to remember anything." },
    };
  }
  if (input.turn?.readUntrusted && !hasExplicitRememberRequest(userText)) {
    return {
      memory: null,
      replaced: [],
      answer: {
        error:
          "Not saved: another person's Live or diary was read in this turn without an explicit request to remember.",
      },
    };
  }

  const now = Date.now();
  const replacing = ctx.store.activeMemories(refs.resolve(input.replaces), now);
  const memory = ctx.store.addMemory({
    text: input.text,
    kind: input.kind,
    importance: 3,
    source: "explicit",
    eventDate: input.eventDate ?? null,
    expiresAt: computeExpiry(input.kind, 3, input.eventDate ?? null, null, ctx.timeZone, now),
    sourceMessageIds: [sourceId],
    at: now,
  });
  if (replacing.length > 0)
    ctx.store.supersede(
      replacing.map((old) => old.id),
      memory.id,
      now,
    );

  let similar: MemoryRow[] = [];
  try {
    const [vector] = await embedDocuments(ctx.env, [memory.text], { userId: ctx.userId, purpose: "memory" });
    await ctx.env.MEMORY.upsert([memoryVector(memory, vector!, ctx.userId)]);
    ctx.store.markMemoriesEmbedded([memory.id]);
    if (replacing.length > 0) await ctx.env.MEMORY.deleteByIds(replacing.map((old) => memoryVectorId(old.id)));
    const { matches } = await ctx.env.MEMORY.query(vector!, {
      namespace: ctx.userId,
      topK: 4,
      filter: { type: "memory" },
    });
    similar = ctx.store.activeMemories(
      matches
        .filter((found) => found.score >= RELATED_SCORE)
        .map((found) => parseVectorId(found.id)?.id)
        .filter((id): id is string => id !== undefined && id !== memory.id),
      now,
    );
  } catch (error) {
    console.error("Embedding a remembered memory failed", error);
  }
  return {
    memory,
    replaced: replacing,
    answer: {
      status: "remembered",
      ref: refs.ref(memory.id),
      ...(replacing.length > 0 ? { replaced: replacing.map((old) => old.text) } : {}),
      ...(similar.length > 0
        ? {
            similar: similar.map((other) => ({ ref: refs.ref(other.id), text: other.text })),
            next: "If any of these is now wrong or says the same thing, forget it.",
          }
        : {}),
    },
  };
}

export const FORGET_SCRUB_MAX_DAYS = 10;

export interface ForgetScrubTask {
  readonly days: readonly string[];
  readonly forgottenText: string;
}

/**
 * Finds day summaries that may mention a memory being forgotten:
 * days from the memory's source messages plus summaries_fts matches on the memory's key terms.
 */
export function findAffectedSummaryDays(
  store: MemoryStore,
  thread: Thread,
  memory: Pick<MemoryRow, "text" | "sourceMessageIds">,
  timeZone: string,
  limit = FORGET_SCRUB_MAX_DAYS,
): string[] {
  const days = new Set<string>();
  for (const messageId of memory.sourceMessageIds) {
    const message = thread.get(messageId);
    if (!message) continue;
    const day = dayIn(timeZone, new Date(message.createdAt));
    if (store.summary("day", day)) days.add(day);
  }
  const match = ftsQuery(memory.text);
  if (match) {
    for (const hit of store.searchSummaries(match, { level: "day", limit })) {
      days.add(hit.periodStart);
    }
  }
  return [...days].sort((a, b) => b.localeCompare(a)).slice(0, limit);
}

export async function forget(ctx: RecallContext, refs: MemoryRefs, input: { refs: readonly string[]; about?: string }) {
  const chosen = ctx.store.activeMemories(refs.resolve(input.refs));
  if (chosen.length > 0) {
    const scrubs: ForgetScrubTask[] = [];
    for (const memory of chosen) {
      const days = findAffectedSummaryDays(ctx.store, ctx.thread, memory, ctx.timeZone);
      if (days.length > 0) scrubs.push({ days, forgottenText: memory.text });
    }
    await deleteMemories(
      ctx.env,
      ctx.store,
      chosen.map((memory) => memory.id),
    );
    return {
      forgotten: chosen,
      scrubs,
      answer: { status: "forgotten", memories: chosen.map((memory) => memory.text) },
    };
  }
  const about = input.about?.trim();
  if (!about) {
    return {
      forgotten: [],
      scrubs: [] as ForgetScrubTask[],
      answer: { error: "Say which memory: pass refs, or `about` to look it up first." },
    };
  }

  let vectorFound: MemoryRow[] = [];
  try {
    const vector = await embedQuery(ctx.env, about, { userId: ctx.userId, purpose: "recall" });
    const { matches } = await ctx.env.MEMORY.query(vector, {
      namespace: ctx.userId,
      topK: 5,
      filter: { type: "memory" },
    });
    const ids = matches
      .filter((match) => match.score >= RELEVANT_SCORE)
      .map((match) => parseVectorId(match.id)?.id)
      .filter((id): id is string => id !== undefined);
    const byId = new Map(ctx.store.activeMemories(ids).map((memory) => [memory.id, memory]));
    vectorFound = ids.map((id) => byId.get(id)).filter((memory): memory is MemoryRow => memory !== undefined);
  } catch (error) {
    console.error("Looking up memories to forget via vector search failed", error);
  }

  const words = queryWords(about);
  const sqliteFound = ctx.store.searchActiveMemories(words.length > 0 ? words : [about], 5);
  const found = [...new Map([...vectorFound, ...sqliteFound].map((memory) => [memory.id, memory])).values()].slice(
    0,
    8,
  );
  return {
    forgotten: [],
    scrubs: [] as ForgetScrubTask[],
    answer:
      found.length > 0
        ? {
            status: "found",
            candidates: found.map((memory) => ({ ref: refs.ref(memory.id), text: memory.text })),
            next: "Nothing is forgotten yet. Call forget again with the refs that match; if it isn't clear which, ask the user.",
          }
        : { status: "nothing_found", note: "No memory matches. Tell the user there was nothing to forget." },
  };
}

export async function deleteMemories(env: MemoryEnv, store: MemoryStore, ids: readonly string[]) {
  if (ids.length === 0) return;
  await env.MEMORY.deleteByIds(ids.map(memoryVectorId));
  for (const id of ids) store.deleteMemory(id);
}

/** Deletes all memories, all summaries, and every memory + day-summary vector, advancing watermarks so nothing resurrects. */
export async function clearAllMemories(env: MemoryEnv, store: MemoryStore, thread: Thread) {
  const vectorIds = store.allVectorIds();
  for (let start = 0; start < vectorIds.length; start += 500) {
    await env.MEMORY.deleteByIds(vectorIds.slice(start, start + 500));
  }
  store.clearMemoriesAndSummaries(thread.lastSeq());
  return { deletedVectors: vectorIds.length };
}

// ─── Incoming message & attachment safety helpers ───────────────────────────────────────────────

/** Builds the decision-model input for an attachment: PDF document block, image block, or extracted text. */
export async function attachmentSafetyInput(
  file: TiboAttachment,
  reader: {
    readonly bytes: (id: string) => Promise<Uint8Array | null>;
    readonly text: (id: string) => string | null;
  },
): Promise<string | readonly DecisionBlock[] | null> {
  if (file.kind === "pdf" && file.size <= TURN_FILE_MAX_BYTES) {
    const bytes = await reader.bytes(file.id);
    if (bytes) return [pdfBlock(bytes)];
  }
  if (file.kind === "image" && file.size <= DECISION_IMAGE_MAX_BYTES && DECISION_IMAGE_MIME_TYPES.has(file.mediaType)) {
    const bytes = await reader.bytes(file.id);
    if (bytes) return [imageBlock(bytes, file.mediaType, "medium")];
  }
  if (file.kind === "image") return null;
  // The user's own words. They're in the message, which is checked as such.
  if (file.kind === "voice") return null;
  const text = reader.text(file.id);
  return text ? text : null;
}

/**
 * Checks unanswered user messages and their attachments before Tibo acts on them.
 * Any flagged message skips notes for EVERY attachment on it (even files that passed individually).
 * If an image check is unavailable (e.g. gateway rejected the image block), the image is kept out of
 * the live turn (`unchecked`) while leaving note generation pending for the note-then-classify fallback.
 */
export async function checkIncomingMessages(input: {
  readonly pending: readonly TiboMessage[];
  readonly run: DecisionRunner;
  readonly userId: string;
  readonly fileInput: (file: TiboAttachment) => Promise<string | readonly DecisionBlock[] | null>;
  readonly skipNote: (fileId: string) => void;
}): Promise<{ readonly flagged: string[]; readonly unchecked: ReadonlySet<string> }> {
  const checks: Promise<{
    readonly messageId: string;
    readonly fileId?: string;
    readonly fileKind?: TiboAttachmentKind;
    readonly action: SafetyAction;
  }>[] = [];

  for (const message of input.pending) {
    const files = message.attachments ?? [];
    if (message.body.trim() && ownNeedsCheck(message.body, files.length)) {
      checks.push(
        classify(input.run, message.body, "own", { context: { userId: input.userId, messageId: message.id } }).then(
          ({ action }) => ({ messageId: message.id, action }),
        ),
      );
    }
    for (const file of files) {
      checks.push(
        input.fileInput(file).then(async (block) => {
          if (!block) return { messageId: message.id, fileId: file.id, fileKind: file.kind, action: "allow" as const };
          const { action } = await classify(input.run, block, "file", {
            context: { userId: input.userId, file: file.name },
          });
          return { messageId: message.id, fileId: file.id, fileKind: file.kind, action };
        }),
      );
    }
  }

  const results = await Promise.all(checks);
  const flagged = new Set<string>();
  const unchecked = new Set<string>();
  for (const { messageId, action } of results) {
    if (action === "block") flagged.add(messageId);
  }
  for (const message of input.pending) {
    if (!flagged.has(message.id)) continue;
    for (const file of message.attachments ?? []) {
      unchecked.add(file.id);
      input.skipNote(file.id);
    }
  }
  for (const { messageId, fileId, fileKind, action } of results) {
    if (!fileId || action === "allow" || flagged.has(messageId)) continue;
    unchecked.add(fileId);
    // Keep non-flagged held images pending so noteFiles() can run the note-then-classify fallback.
    if (fileKind !== "image") input.skipNote(fileId);
  }
  return { flagged: [...flagged], unchecked };
}
