/// <reference types="@cloudflare/workers-types" />

import { z } from "zod";
import { embedDocuments } from "./embeddings.ts";
import { type MemoryEnv, type MemoryJobTrigger, type MemoryRow, type MemoryStore, memoryVector } from "./memory.ts";
import { computeExpiry } from "./memory-rules.ts";
import {
  TIBO_MEMORIES_LIMIT,
  TIBO_MEMORIES_PATH,
  TIBO_MEMORY_KINDS,
  TIBO_MEMORY_MAX_LENGTH,
  TIBO_MEMORY_MIN_LENGTH,
  type TiboMemory,
} from "./protocol.ts";
import { clearAllMemories, deleteMemories, findAffectedSummaryDays } from "./recall.ts";
import type { Thread } from "./thread.ts";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export const PatchMemorySchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(TIBO_MEMORY_MIN_LENGTH, `Memory must be at least ${TIBO_MEMORY_MIN_LENGTH} characters.`)
      .max(TIBO_MEMORY_MAX_LENGTH, `Memory must be at most ${TIBO_MEMORY_MAX_LENGTH} characters.`)
      .optional(),
    kind: z.enum(TIBO_MEMORY_KINDS).optional(),
    eventDate: z.string().refine(isValidCalendarDate, "Date must be YYYY-MM-DD.").nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.text !== undefined || value.kind !== undefined || value.eventDate !== undefined,
    "Provide at least one field to update.",
  );

export const toTiboMemory = (row: MemoryRow): TiboMemory => ({
  id: row.id,
  text: row.text,
  kind: row.kind,
  source: row.source,
  eventDate: row.eventDate,
  expiresAt: row.expiresAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export interface MemoryRoutesDeps {
  readonly env: MemoryEnv;
  readonly userId: string;
  readonly store: MemoryStore;
  readonly thread: Thread;
  readonly enqueueMemoryRun: (
    delaySeconds: number,
    trigger: MemoryJobTrigger,
    extra?: { readonly scrubDays?: readonly string[]; readonly forgottenText?: string },
  ) => Promise<unknown>;
  readonly syncMemorySchedule: (now?: number) => Promise<void>;
  readonly unregisterMemoryUser: () => Promise<void>;
  readonly embed?: (texts: readonly string[]) => Promise<number[][]>;
  readonly now?: () => number;
}

export async function handleMemoriesRequest(
  route: readonly string[],
  request: Request,
  deps: MemoryRoutesDeps,
): Promise<Response | null> {
  if (route[0] !== TIBO_MEMORIES_PATH) return null;

  const now = deps.now?.() ?? Date.now();

  if (route.length === 1 && request.method === "GET") {
    const memories = deps.store.listActive(TIBO_MEMORIES_LIMIT, now).map(toTiboMemory);
    return Response.json({ memories });
  }

  if (route.length === 1 && request.method === "DELETE") {
    await clearAllMemories(deps.env, deps.store, deps.thread);
    await deps
      .unregisterMemoryUser()
      .catch((error: unknown) => console.error("Unregistering cleared memory user failed", error));
    return Response.json({ ok: true });
  }

  if (route.length === 2 && request.method === "PATCH") {
    const existing = deps.store.memory(route[1]!);
    const expired = existing !== null && existing.expiresAt !== null && existing.expiresAt <= now;
    if (existing?.status !== "active" || expired) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const parsed = PatchMemorySchema.safeParse(raw);
    if (!parsed.success) {
      return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid memory update" }, { status: 400 });
    }

    const patch = parsed.data;
    const nextKind = patch.kind ?? existing.kind;
    const nextEventDate = patch.eventDate !== undefined ? patch.eventDate : existing.eventDate;
    const kindOrDateChanged = nextKind !== existing.kind || nextEventDate !== existing.eventDate;
    const timeZone = deps.store.get("time_zone") ?? "UTC";
    const nextExpiresAt = kindOrDateChanged
      ? computeExpiry(nextKind, existing.importance, nextEventDate, null, timeZone, now)
      : existing.expiresAt;

    const updated = deps.store.updateMemory(existing.id, {
      ...(patch.text !== undefined ? { text: patch.text } : {}),
      kind: nextKind,
      source: "user_edit",
      eventDate: nextEventDate,
      expiresAt: nextExpiresAt,
      resetEmbedding: true,
      now,
    });
    if (!updated) return Response.json({ error: "Not found" }, { status: 404 });

    const embed =
      deps.embed ??
      ((texts: readonly string[]) => embedDocuments(deps.env, texts, { userId: deps.userId, purpose: "memory" }));
    try {
      const [vector] = await embed([updated.text]);
      await deps.env.MEMORY.upsert([memoryVector(updated, vector!, deps.userId)]);
      deps.store.markMemoriesEmbedded([updated.id]);
    } catch (error) {
      console.error("Re-embedding an edited memory failed", error);
      await deps
        .enqueueMemoryRun(0, "turn")
        .catch((enqueueError: unknown) =>
          console.error("Enqueuing fallback memory.run after edit failed", enqueueError),
        );
    }

    if (kindOrDateChanged) {
      void deps
        .syncMemorySchedule(now)
        .catch((error: unknown) => console.error("Syncing memory schedule after edit failed", error));
    }

    return Response.json({ memory: toTiboMemory(updated) });
  }

  if (route.length === 2 && request.method === "DELETE") {
    const memory = deps.store.memory(route[1]!);
    const expired = memory !== null && memory.expiresAt !== null && memory.expiresAt <= now;
    if (memory?.status !== "active" || expired) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const timeZone = deps.store.get("time_zone") ?? "UTC";
    const scrubDays = findAffectedSummaryDays(deps.store, deps.thread, memory, timeZone);
    await deleteMemories(deps.env, deps.store, [memory.id]);
    if (scrubDays.length > 0) {
      await deps
        .enqueueMemoryRun(0, "forget", { scrubDays, forgottenText: memory.text })
        .catch((error: unknown) => console.error("Enqueuing forget summary scrub failed", error));
    }
    void deps
      .syncMemorySchedule(now)
      .catch((error: unknown) => console.error("Syncing memory schedule after delete failed", error));
    return Response.json({ ok: true });
  }

  return null;
}
