/// <reference types="@cloudflare/workers-types" />

import type { AttachmentStore, FileNote, StoredAttachment } from "./attachments.ts";
import { spokenMessages } from "./call-rules.ts";
import { dayIn, startOfDayIn } from "./dates.ts";
import { EMBEDDING_MODEL } from "./embeddings.ts";
import {
  ACTIVE_MEMORY_CAP,
  CONSOLIDATION_HARD_THRESHOLD,
  EXTRACT_MAX,
  INLINE_RECONCILE_LIMIT,
  NOTES_PER_RUN,
  needsConsolidation,
  periodEnd,
  periodStart,
  type SummaryLevel,
} from "./memory-rules.ts";
import {
  TIBO_MEMORY_SOURCES,
  type TiboMemory,
  type TiboMemoryKind,
  type TiboMemorySource,
  type TiboMessage,
} from "./protocol.ts";
import type { Thread } from "./thread.ts";

export interface MemoryEnv {
  readonly AI: Ai;
  readonly AI_GATEWAY_ID: string;
  readonly MEMORY: Vectorize;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS summaries (
  level TEXT NOT NULL CHECK (level IN ('day', 'month', 'year')),
  period_start TEXT NOT NULL,
  text TEXT NOT NULL,
  through_message_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  embedding_model TEXT,
  PRIMARY KEY (level, period_start)
);
CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5(
  text, content = 'summaries', content_rowid = 'rowid', tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS summaries_fts_insert AFTER INSERT ON summaries BEGIN
  INSERT INTO summaries_fts (rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS summaries_fts_delete AFTER DELETE ON summaries BEGIN
  INSERT INTO summaries_fts (summaries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS summaries_fts_update AFTER UPDATE OF text ON summaries BEGIN
  INSERT INTO summaries_fts (summaries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO summaries_fts (rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'person', 'event', 'plan')),
  importance INTEGER NOT NULL DEFAULT 2 CHECK (importance IN (2, 3)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'expired')),
  source TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'explicit', 'user_edit')),
  event_date TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  superseded_by TEXT,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  embedding_model TEXT
);
CREATE INDEX IF NOT EXISTS memories_active_idx ON memories (status, expires_at, updated_at);
CREATE TABLE IF NOT EXISTS memory_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const MEMORY_STATUSES = ["active", "superseded", "expired"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SOURCES = TIBO_MEMORY_SOURCES;
export type MemorySource = TiboMemorySource;

/** Single 10-minute lease held by an in-flight background memory run. */
export const JOB_LEASE_MS = 10 * 60_000;

const CHECKOUT_RECENT_LIMIT = 10;

export interface MemoryRow extends TiboMemory {
  readonly importance: number;
  readonly status: MemoryStatus;
  readonly source: MemorySource;
  readonly eventDate: string | null;
  readonly expiresAt: number | null;
  readonly supersededBy: string | null;
  readonly sourceMessageIds: readonly string[];
}

export interface SummaryRow {
  readonly level: SummaryLevel;
  readonly periodStart: string;
  readonly text: string;
  readonly throughMessageId: string;
  readonly throughSeq: number;
  readonly updatedAt: number;
}

export interface SummarySearchHit {
  readonly level: SummaryLevel;
  readonly periodStart: string;
  readonly text: string;
  readonly snippet: string;
}

type MemoryDbRow = {
  id: string;
  text: string;
  kind: TiboMemoryKind;
  importance: number;
  status: MemoryStatus;
  source: MemorySource;
  event_date: string | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  superseded_by: string | null;
  source_message_ids: string;
  embedding_model: string | null;
};

const toMemory = (row: MemoryDbRow): MemoryRow => ({
  id: row.id,
  text: row.text,
  kind: row.kind,
  importance: row.importance,
  status: row.status,
  source: row.source,
  eventDate: row.event_date,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  supersededBy: row.superseded_by,
  sourceMessageIds: JSON.parse(row.source_message_ids) as string[],
});

type SummaryDbRow = {
  level: SummaryLevel;
  period_start: string;
  text: string;
  through_message_id: string;
  through_seq: number;
  updated_at: number;
};

const toSummary = (row: SummaryDbRow): SummaryRow => ({
  level: row.level,
  periodStart: row.period_start,
  text: row.text,
  throughMessageId: row.through_message_id,
  throughSeq: row.through_seq,
  updatedAt: row.updated_at,
});

const clampImportance = (importance: number) => Math.min(3, Math.max(2, Math.round(importance)));

const escapeLike = (term: string) => term.replace(/[\\%_]/g, "\\$&");

export const memoryVectorId = (id: string) => `m:${id}`;
export const summaryVectorId = (day: string) => `s:${day}`;
export const parseVectorId = (vectorId: string) =>
  vectorId.startsWith("m:")
    ? ({ type: "memory", id: vectorId.slice(2) } as const)
    : vectorId.startsWith("s:")
      ? ({ type: "summary", id: vectorId.slice(2) } as const)
      : null;

export const memoryVector = (memory: MemoryRow, values: number[], userId: string): VectorizeVector => ({
  id: memoryVectorId(memory.id),
  values,
  namespace: userId,
  metadata: { type: "memory", kind: memory.kind, created_at: memory.createdAt },
});

export const summaryVector = (
  summary: SummaryRow,
  values: number[],
  userId: string,
  timeZone: string,
): VectorizeVector => ({
  id: summaryVectorId(summary.periodStart),
  values,
  namespace: userId,
  metadata: { type: "summary", created_at: startOfDayIn(timeZone, summary.periodStart) },
});

export type StateKey =
  | "summarized_seq"
  | "extracted_seq"
  | "time_zone"
  | "first_name"
  | "dirty_rollups"
  | "budget_day"
  | "budget_model_calls"
  | "budget_embeddings"
  | "withheld_relays"
  | "job_lease_id"
  | "job_lease_until"
  | "last_consolidated_at"
  | "next_job_due_at"
  | "memory_alarms_migrated"
  | "pending_vector_deletes"
  | "committed_job_ids";

export interface MemoryUpdatePatch {
  readonly text?: string;
  readonly kind?: TiboMemoryKind;
  readonly importance?: number;
  readonly source?: MemorySource;
  readonly eventDate?: string | null;
  readonly expiresAt?: number | null;
  readonly sourceMessageIds?: readonly string[];
  readonly resetEmbedding?: boolean;
  readonly now?: number;
}

export class MemoryStore {
  constructor(private readonly sql: SqlStorage) {}

  migrate() {
    this.sql.exec(SCHEMA);
  }

  get(key: StateKey): string | null {
    return (
      this.sql.exec<{ value: string }>(`SELECT value FROM memory_state WHERE key = ?`, key).toArray()[0]?.value ?? null
    );
  }

  getNumber(key: StateKey): number {
    return Number(this.get(key) ?? 0);
  }

  set(key: StateKey, value: string | number) {
    this.sql.exec(
      `INSERT INTO memory_state (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      String(value),
    );
  }

  deleteState(key: StateKey) {
    this.sql.exec(`DELETE FROM memory_state WHERE key = ?`, key);
  }

  budgetRemaining(today: string, cap: { readonly modelCalls: number; readonly embeddings: number }) {
    if (this.get("budget_day") !== today) {
      return { modelCalls: cap.modelCalls, embeddings: cap.embeddings };
    }
    return {
      modelCalls: Math.max(0, cap.modelCalls - this.getNumber("budget_model_calls")),
      embeddings: Math.max(0, cap.embeddings - this.getNumber("budget_embeddings")),
    };
  }

  spend(what: "model_calls" | "embeddings", amount: number, cap: number, today: string): boolean {
    if (this.get("budget_day") !== today) {
      this.set("budget_day", today);
      this.set("budget_model_calls", 0);
      this.set("budget_embeddings", 0);
    }
    const key = what === "model_calls" ? "budget_model_calls" : "budget_embeddings";
    const spent = this.getNumber(key);
    if (spent + amount > cap) return false;
    this.set(key, spent + amount);
    return true;
  }

  recordSpend(usage: { readonly modelCalls: number; readonly embeddings: number }, today: string) {
    if (this.get("budget_day") !== today) {
      this.set("budget_day", today);
      this.set("budget_model_calls", 0);
      this.set("budget_embeddings", 0);
    }
    if (usage.modelCalls > 0) this.set("budget_model_calls", this.getNumber("budget_model_calls") + usage.modelCalls);
    if (usage.embeddings > 0) this.set("budget_embeddings", this.getNumber("budget_embeddings") + usage.embeddings);
  }

  acquireLease(leaseId: string, now = Date.now(), ttlMs = JOB_LEASE_MS): boolean {
    const heldId = this.get("job_lease_id");
    const heldUntil = this.getNumber("job_lease_until");
    if (heldId && heldUntil > now && heldId !== leaseId) return false;
    this.set("job_lease_id", leaseId);
    this.set("job_lease_until", now + ttlMs);
    return true;
  }

  hasLease(leaseId: string, now = Date.now()): boolean {
    return this.get("job_lease_id") === leaseId && this.getNumber("job_lease_until") > now;
  }

  hasActiveLease(now = Date.now()): boolean {
    return this.get("job_lease_id") !== null && this.getNumber("job_lease_until") > now;
  }

  releaseLease(leaseId: string): boolean {
    if (this.get("job_lease_id") !== leaseId) return false;
    this.deleteState("job_lease_id");
    this.deleteState("job_lease_until");
    return true;
  }

  clearLease() {
    this.deleteState("job_lease_id");
    this.deleteState("job_lease_until");
  }

  pendingVectorDeletes(): string[] {
    const raw = this.get("pending_vector_deletes");
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  addPendingVectorDeletes(ids: readonly string[]) {
    if (ids.length === 0) return;
    const merged = [...new Set([...this.pendingVectorDeletes(), ...ids])];
    this.set("pending_vector_deletes", JSON.stringify(merged));
  }

  clearPendingVectorDeletes(ids: readonly string[]) {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    const remaining = this.pendingVectorDeletes().filter((id) => !drop.has(id));
    if (remaining.length === 0) this.deleteState("pending_vector_deletes");
    else this.set("pending_vector_deletes", JSON.stringify(remaining));
  }

  hasCommittedJob(jobId: string): boolean {
    const raw = this.get("committed_job_ids");
    if (!raw) return false;
    return (JSON.parse(raw) as string[]).includes(jobId);
  }

  recordCommittedJob(jobId: string) {
    const raw = this.get("committed_job_ids");
    const list = raw ? (JSON.parse(raw) as string[]) : [];
    if (list.includes(jobId)) return;
    const next = [...list, jobId].slice(-25);
    this.set("committed_job_ids", JSON.stringify(next));
  }

  dirtyRollups(): Set<string> {
    return new Set(JSON.parse(this.get("dirty_rollups") ?? "[]") as string[]);
  }

  setDirtyRollups(keys: Set<string>) {
    this.set("dirty_rollups", JSON.stringify([...keys].sort()));
  }

  summary(level: SummaryLevel, periodStart: string): SummaryRow | null {
    const row = this.sql
      .exec<SummaryDbRow>(`SELECT * FROM summaries WHERE level = ? AND period_start = ?`, level, periodStart)
      .toArray()[0];
    return row ? toSummary(row) : null;
  }

  summariesBetween(level: SummaryLevel, from: string, to: string): SummaryRow[] {
    return this.sql
      .exec<SummaryDbRow>(
        `SELECT * FROM summaries WHERE level = ? AND period_start >= ? AND period_start < ? ORDER BY period_start`,
        level,
        from,
        to,
      )
      .toArray()
      .map(toSummary);
  }

  summariesByPeriods(level: SummaryLevel, periodStarts: readonly string[]): SummaryRow[] {
    if (periodStarts.length === 0) return [];
    return this.sql
      .exec<SummaryDbRow>(
        `SELECT * FROM summaries WHERE level = ? AND period_start IN (${periodStarts.map(() => "?").join(", ")})`,
        level,
        ...periodStarts,
      )
      .toArray()
      .map(toSummary);
  }

  latestSummaries(level: SummaryLevel, limit: number): SummaryRow[] {
    return this.sql
      .exec<SummaryDbRow>(`SELECT * FROM summaries WHERE level = ? ORDER BY period_start DESC LIMIT ?`, level, limit)
      .toArray()
      .map(toSummary);
  }

  saveSummary(input: {
    level: SummaryLevel;
    periodStart: string;
    text: string;
    throughMessageId: string;
    throughSeq: number;
    now?: number;
  }) {
    this.sql.exec(
      `INSERT INTO summaries (level, period_start, text, through_message_id, through_seq, updated_at, embedding_model)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (level, period_start) DO UPDATE SET
         text = excluded.text, through_message_id = excluded.through_message_id,
         through_seq = excluded.through_seq, updated_at = excluded.updated_at,
         embedding_model = NULL`,
      input.level,
      input.periodStart,
      input.text,
      input.throughMessageId,
      input.throughSeq,
      input.now ?? Date.now(),
    );
  }

  summariesToEmbed(limit: number): SummaryRow[] {
    return this.sql
      .exec<SummaryDbRow>(
        `SELECT * FROM summaries
         WHERE level = 'day' AND (embedding_model IS NULL OR embedding_model != ?)
         ORDER BY period_start LIMIT ?`,
        EMBEDDING_MODEL,
        limit,
      )
      .toArray()
      .map(toSummary);
  }

  markSummariesEmbedded(periodStarts: readonly string[]) {
    for (const day of periodStarts) {
      this.sql.exec(
        `UPDATE summaries SET embedding_model = ? WHERE level = 'day' AND period_start = ?`,
        EMBEDDING_MODEL,
        day,
      );
    }
  }

  deleteSummary(level: SummaryLevel, periodStart: string): boolean {
    const res = this.sql.exec(`DELETE FROM summaries WHERE level = ? AND period_start = ?`, level, periodStart);
    return res.rowsWritten > 0;
  }

  searchSummaries(
    match: string,
    options: {
      readonly fromDay?: string;
      readonly toDay?: string;
      readonly level?: SummaryLevel;
      readonly limit: number;
    },
  ): SummarySearchHit[] {
    const filters = ["summaries_fts MATCH ?"];
    const params: unknown[] = [match];
    if (options.level) {
      filters.push("s.level = ?");
      params.push(options.level);
    }
    if (options.fromDay) {
      filters.push("s.period_start >= ?");
      params.push(options.fromDay);
    }
    if (options.toDay) {
      filters.push("s.period_start <= ?");
      params.push(options.toDay);
    }
    params.push(options.limit);
    return this.sql
      .exec<{ level: SummaryLevel; period_start: string; text: string; snippet: string }>(
        `SELECT s.level, s.period_start, s.text, snippet(summaries_fts, 0, '', '', '…', 24) AS snippet
         FROM summaries_fts f JOIN summaries s ON s.rowid = f.rowid
         WHERE ${filters.join(" AND ")}
         ORDER BY bm25(summaries_fts) LIMIT ?`,
        ...params,
      )
      .toArray()
      .map((row) => ({
        level: row.level,
        periodStart: row.period_start,
        text: row.text,
        snippet: row.snippet,
      }));
  }

  memory(id: string): MemoryRow | null {
    const row = this.sql.exec<MemoryDbRow>(`SELECT * FROM memories WHERE id = ?`, id).toArray()[0];
    return row ? toMemory(row) : null;
  }

  activeMemories(ids: readonly string[], now = Date.now()): MemoryRow[] {
    if (ids.length === 0) return [];
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
           AND id IN (${ids.map(() => "?").join(", ")})`,
        now,
        ...ids,
      )
      .toArray()
      .map(toMemory);
  }

  listActive(limit: number, now = Date.now()): MemoryRow[] {
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  recentActive(limit: number, now = Date.now()): MemoryRow[] {
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY updated_at DESC, id ASC LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  recentImportant(minImportance: number, limit: number, now = Date.now()): MemoryRow[] {
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND importance >= ?
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        now,
        minImportance,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  countActive(now = Date.now()): number {
    return this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM memories WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)`,
        now,
      )
      .one().n;
  }

  nextExpiryAt(): number | null {
    return (
      this.sql
        .exec<{ next: number | null }>(
          `SELECT min(expires_at) AS next FROM memories WHERE status = 'active' AND expires_at IS NOT NULL`,
        )
        .one().next ?? null
    );
  }

  autoMemoriesForConsolidation(limit: number, now = Date.now()): MemoryRow[] {
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND source = 'auto' AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  searchActiveMemories(terms: readonly string[], limit: number, now = Date.now()): MemoryRow[] {
    const clean = [...new Set(terms.map((term) => term.trim().toLowerCase()).filter(Boolean))].slice(0, 10);
    if (clean.length === 0) return [];
    const patterns = clean.map((term) => `%${escapeLike(term)}%`);
    const whereAny = patterns.map(() => `LOWER(text) LIKE ? ESCAPE '\\'`).join(" OR ");
    const scoreExpr = patterns.map(() => `CASE WHEN LOWER(text) LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END`).join(" + ");
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND (${whereAny})
         ORDER BY (${scoreExpr}) DESC, updated_at DESC LIMIT ?`,
        now,
        ...patterns,
        ...patterns,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  addMemory(input: {
    text: string;
    kind: TiboMemoryKind;
    importance: number;
    sourceMessageIds: readonly string[];
    source?: MemorySource;
    eventDate?: string | null;
    expiresAt?: number | null;
    at?: number;
  }): MemoryRow {
    const now = input.at ?? Date.now();
    const row = this.sql
      .exec<MemoryDbRow>(
        `INSERT INTO memories (
           id, text, kind, importance, status, source, event_date, expires_at,
           created_at, updated_at, source_message_ids
         )
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?) RETURNING *`,
        crypto.randomUUID(),
        input.text,
        input.kind,
        clampImportance(input.importance),
        input.source ?? "auto",
        input.eventDate ?? null,
        input.expiresAt ?? null,
        now,
        now,
        JSON.stringify(input.sourceMessageIds),
      )
      .one();
    return toMemory(row);
  }

  updateMemory(id: string, patch: MemoryUpdatePatch): MemoryRow | null {
    const now = patch.now ?? Date.now();
    const existing = this.memory(id);
    if (!existing || existing.status !== "active" || (existing.expiresAt !== null && existing.expiresAt <= now)) {
      return null;
    }
    const text = patch.text ?? existing.text;
    const kind = patch.kind ?? existing.kind;
    const importance = patch.importance !== undefined ? clampImportance(patch.importance) : existing.importance;
    const source = patch.source ?? existing.source;
    const eventDate = patch.eventDate !== undefined ? patch.eventDate : existing.eventDate;
    const expiresAt = patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt;
    const sources = patch.sourceMessageIds
      ? [...new Set([...existing.sourceMessageIds, ...patch.sourceMessageIds])].slice(-20)
      : existing.sourceMessageIds;
    const needsReembed = patch.resetEmbedding === true || text !== existing.text || kind !== existing.kind;
    const row = this.sql
      .exec<MemoryDbRow>(
        `UPDATE memories
         SET text = ?, kind = ?, importance = ?, source = ?, event_date = ?, expires_at = ?,
             source_message_ids = ?, updated_at = ?,
             embedding_model = CASE WHEN ? = 1 THEN NULL ELSE embedding_model END
         WHERE id = ? AND status = 'active' RETURNING *`,
        text,
        kind,
        importance,
        source,
        eventDate,
        expiresAt,
        JSON.stringify(sources),
        now,
        needsReembed ? 1 : 0,
        id,
      )
      .toArray()[0];
    return row ? toMemory(row) : null;
  }

  supersede(ids: readonly string[], byId: string, now = Date.now()): string[] {
    const superseded: string[] = [];
    for (const id of ids) {
      const row = this.sql
        .exec<{ id: string }>(
          `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE id = ? AND status = 'active' AND id != ? RETURNING id`,
          byId,
          now,
          id,
          byId,
        )
        .toArray()[0];
      if (row) superseded.push(row.id);
    }
    return superseded;
  }

  confirmMemory(
    id: string,
    sourceMessageIds: readonly string[],
    options: { readonly expiresAt?: number | null; readonly now?: number } = {},
  ): boolean {
    const memory = this.memory(id);
    if (!memory || memory.status !== "active") return false;
    const sources = [...new Set([...memory.sourceMessageIds, ...sourceMessageIds])].slice(-20);
    const expiresAt = options.expiresAt !== undefined ? options.expiresAt : memory.expiresAt;
    this.sql.exec(
      `UPDATE memories SET source_message_ids = ?, expires_at = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
      JSON.stringify(sources),
      expiresAt,
      options.now ?? Date.now(),
      id,
    );
    return true;
  }

  sweepExpired(now = Date.now()): string[] {
    return this.sql
      .exec<{ id: string }>(
        `UPDATE memories SET status = 'expired', updated_at = ?
         WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
         RETURNING id`,
        now,
        now,
      )
      .toArray()
      .map((row) => row.id);
  }

  expireMemories(ids: readonly string[], now = Date.now()): string[] {
    const expired: string[] = [];
    for (const id of ids) {
      const row = this.sql
        .exec<{ id: string }>(
          `UPDATE memories SET status = 'expired', updated_at = ?
           WHERE id = ? AND status = 'active' AND source = 'auto' RETURNING id`,
          now,
          id,
        )
        .toArray()[0];
      if (row) expired.push(row.id);
    }
    return expired;
  }

  deleteMemory(id: string) {
    this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
  }

  memoriesToEmbed(limit: number, now = Date.now()): MemoryRow[] {
    return this.sql
      .exec<MemoryDbRow>(
        `SELECT * FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
           AND (embedding_model IS NULL OR embedding_model != ?)
         ORDER BY created_at LIMIT ?`,
        now,
        EMBEDDING_MODEL,
        limit,
      )
      .toArray()
      .map(toMemory);
  }

  markMemoriesEmbedded(ids: readonly string[]) {
    for (const id of ids) this.sql.exec(`UPDATE memories SET embedding_model = ? WHERE id = ?`, EMBEDDING_MODEL, id);
  }

  allVectorIds(): string[] {
    return [
      ...this.sql
        .exec<{ id: string }>(`SELECT id FROM memories`)
        .toArray()
        .map((row) => memoryVectorId(row.id)),
      ...this.sql
        .exec<{ period_start: string }>(`SELECT period_start FROM summaries WHERE level = 'day'`)
        .toArray()
        .map((row) => summaryVectorId(row.period_start)),
    ];
  }

  stats(now = Date.now()) {
    const count = (query: string, ...params: unknown[]) => this.sql.exec<{ n: number }>(query, ...params).one().n;
    return {
      memories: count(
        `SELECT count(*) AS n FROM memories WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)`,
        now,
      ),
      superseded: count(`SELECT count(*) AS n FROM memories WHERE status = 'superseded'`),
      expired: count(
        `SELECT count(*) AS n FROM memories WHERE status = 'expired' OR (status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?)`,
        now,
      ),
      unembedded:
        count(
          `SELECT count(*) AS n FROM memories
           WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
             AND (embedding_model IS NULL OR embedding_model != ?)`,
          now,
          EMBEDDING_MODEL,
        ) +
        count(
          `SELECT count(*) AS n FROM summaries WHERE level = 'day' AND (embedding_model IS NULL OR embedding_model != ?)`,
          EMBEDDING_MODEL,
        ),
      summaries: Object.fromEntries(
        this.sql
          .exec<{ level: string; n: number }>(`SELECT level, count(*) AS n FROM summaries GROUP BY level`)
          .toArray()
          .map((row) => [row.level, row.n]),
      ),
    };
  }

  clear() {
    this.sql.exec(`DELETE FROM summaries; DELETE FROM memories; DELETE FROM memory_state;`);
  }

  /**
   * Clears all memories and summaries while advancing watermarks to `lastSeq` so old chat
   * messages are never re-extracted or re-summarized, and invalidates any active lease so an
   * in-flight memory run cannot write stale rows or vectors back.
   */
  clearMemoriesAndSummaries(lastSeq: number) {
    this.sql.exec(`DELETE FROM summaries; DELETE FROM memories;`);
    this.deleteState("dirty_rollups");
    this.deleteState("last_consolidated_at");
    this.deleteState("next_job_due_at");
    this.deleteState("pending_vector_deletes");
    this.clearLease();
    if (lastSeq > this.getNumber("extracted_seq")) this.set("extracted_seq", lastSeq);
    if (lastSeq > this.getNumber("summarized_seq")) this.set("summarized_seq", lastSeq);
  }
}

// ─── 3-phase checkout / commit / embed bookends (used by stateless memory pipeline) ─────────────

export type MemoryJobTrigger = "turn" | "idle" | "daily" | "continue" | "forget" | "manual";

export interface MemoryCheckoutInput {
  readonly leaseId: string;
  readonly jobId?: string;
  readonly trigger: MemoryJobTrigger;
  readonly now: number;
  readonly cap: { readonly modelCalls: number; readonly embeddings: number };
  readonly scrubDays?: readonly string[];
  readonly forgottenText?: string;
}

export interface MemoryWorkPlan {
  readonly leaseId: string;
  readonly leaseUntil: number;
  readonly trigger: MemoryJobTrigger;
  readonly now: number;
  readonly timeZone: string;
  readonly firstName: string;
  readonly today: string;
  readonly alreadyCommitted: boolean;
  readonly budget: { readonly modelCalls: number; readonly embeddings: number };
  readonly watermarks: {
    readonly extractedSeq: number;
    readonly summarizedSeq: number;
    readonly lastConsolidatedAt: number | null;
  };
  readonly expiredVectorIds: readonly string[];
  readonly pendingVectorDeletes: readonly string[];
  readonly pendingFiles: readonly (StoredAttachment & { readonly messageId: string; readonly messageBody: string })[];
  readonly fileNotes: Readonly<Record<string, FileNote>>;
  readonly extractMessages: readonly (TiboMessage & { readonly seq: number })[];
  readonly unsummarizedMessages: readonly (TiboMessage & { readonly seq: number })[];
  readonly dirtyRollups: readonly string[];
  readonly existingSummaries: readonly SummaryRow[];
  readonly activeCount: number;
  readonly activeMemories: readonly MemoryRow[];
  readonly recentMemories: readonly MemoryRow[];
  readonly consolidationCandidates: readonly MemoryRow[];
  readonly unembeddedMemories: readonly MemoryRow[];
  readonly unembeddedSummaries: readonly SummaryRow[];
  readonly scrubDays: readonly string[];
  readonly forgottenText?: string;
}

export type MemoryCheckoutResult =
  | { readonly ok: true; readonly plan: MemoryWorkPlan }
  | { readonly ok: false; readonly skipped: "busy" | "nothing" | "budget" };

export interface MemoryCommitDelta {
  readonly jobId?: string;
  readonly now?: number;
  readonly today?: string;
  readonly fileNotes?: readonly {
    readonly id: string;
    readonly result: { readonly note: string; readonly memorable: boolean } | null;
    readonly skip?: boolean;
    /** What a voice note says, when it couldn't be written out as it was sent. */
    readonly transcript?: string;
  }[];
  readonly adds?: readonly {
    readonly text: string;
    readonly kind: TiboMemoryKind;
    readonly importance: number;
    readonly sourceMessageIds: readonly string[];
    readonly source?: MemorySource;
    readonly eventDate?: string | null;
    readonly expiresAt?: number | null;
    readonly at?: number;
  }[];
  readonly updates?: readonly {
    readonly id: string;
    readonly text?: string;
    readonly kind?: TiboMemoryKind;
    readonly importance?: number;
    readonly eventDate?: string | null;
    readonly expiresAt?: number | null;
    readonly sourceMessageIds?: readonly string[];
  }[];
  readonly supersedes?: readonly {
    readonly targetIds: readonly string[];
    readonly text: string;
    readonly kind: TiboMemoryKind;
    readonly importance: number;
    readonly sourceMessageIds: readonly string[];
    readonly eventDate?: string | null;
    readonly expiresAt?: number | null;
    readonly at?: number;
  }[];
  readonly confirms?: readonly {
    readonly id: string;
    readonly sourceMessageIds: readonly string[];
    readonly expiresAt?: number | null;
  }[];
  readonly expireIds?: readonly string[];
  readonly summaries?: readonly {
    readonly level: SummaryLevel;
    readonly periodStart: string;
    readonly text: string;
    readonly throughMessageId: string;
    readonly throughSeq: number;
  }[];
  readonly deleteSummaries?: readonly {
    readonly level: SummaryLevel;
    readonly periodStart: string;
  }[];
  readonly addDirtyRollups?: readonly string[];
  readonly clearDirtyRollups?: readonly string[];
  readonly extractedSeq?: number;
  readonly summarizedSeq?: number;
  readonly lastConsolidatedAt?: number;
  readonly spent?: { readonly modelCalls: number; readonly embeddings: number };
}

export interface MemoryMarkEmbeddedInput {
  readonly memoryIds?: readonly string[];
  readonly summaryDays?: readonly string[];
  readonly deletedVectorIds?: readonly string[];
  readonly spent?: { readonly embeddings: number };
  readonly today?: string;
}

export type MemoryCommitResult =
  | {
      readonly ok: true;
      /** Messages that now have the words of their voice notes. */
      readonly transcribed: readonly TiboMessage[];
      readonly upsertMemories: readonly MemoryRow[];
      readonly upsertSummaries: readonly SummaryRow[];
      readonly deleteVectorIds: readonly string[];
    }
  | { readonly ok: false; readonly reason: "lease_lost" };

function collectExistingSummaries(
  store: MemoryStore,
  input: {
    readonly unsummarizedDays: ReadonlySet<string>;
    readonly scrubDays: readonly string[];
    readonly dirtyRollups: readonly string[];
  },
): SummaryRow[] {
  const byKey = new Map<string, SummaryRow>();
  const add = (row: SummaryRow | null) => {
    if (row) byKey.set(`${row.level}:${row.periodStart}`, row);
  };
  const monthStarts = new Set<string>();
  const yearStarts = new Set<string>();

  for (const day of input.unsummarizedDays) {
    add(store.summary("day", day));
    monthStarts.add(periodStart("month", day));
    yearStarts.add(periodStart("year", day));
  }
  for (const day of input.scrubDays) {
    add(store.summary("day", day));
    monthStarts.add(periodStart("month", day));
    yearStarts.add(periodStart("year", day));
  }
  for (const key of input.dirtyRollups) {
    if (key.startsWith("month:")) {
      const mStart = key.slice("month:".length);
      monthStarts.add(mStart);
      yearStarts.add(periodStart("year", mStart));
    } else if (key.startsWith("year:")) {
      yearStarts.add(key.slice("year:".length));
    }
  }
  for (const mStart of monthStarts) {
    add(store.summary("month", mStart));
    for (const dayRow of store.summariesBetween("day", mStart, periodEnd("month", mStart))) add(dayRow);
  }
  for (const yStart of yearStarts) {
    add(store.summary("year", yStart));
    for (const monthRow of store.summariesBetween("month", yStart, periodEnd("year", yStart))) add(monthRow);
  }
  return [...byKey.values()];
}

export function memoryCheckout(
  deps: { readonly store: MemoryStore; readonly thread: Thread; readonly files: AttachmentStore },
  input: MemoryCheckoutInput,
): MemoryCheckoutResult {
  const { store, thread, files } = deps;
  if (!store.acquireLease(input.leaseId, input.now, JOB_LEASE_MS)) {
    return { ok: false, skipped: "busy" };
  }

  const timeZone = store.get("time_zone") ?? "UTC";
  const firstName = store.get("first_name") ?? "the user";
  const today = dayIn(timeZone, new Date(input.now));
  const budget = store.budgetRemaining(today, input.cap);
  const extractedSeq = store.getNumber("extracted_seq");
  const summarizedSeq = store.getNumber("summarized_seq");
  const lastConsolidatedRaw = store.get("last_consolidated_at");
  const lastConsolidatedAt = lastConsolidatedRaw === null ? null : Number(lastConsolidatedRaw);
  const activeCount = store.countActive(input.now);
  const unembeddedMemories = store.memoriesToEmbed(50, input.now);
  const unembeddedSummaries = store.summariesToEmbed(50);

  // If this exact job already committed and is retrying after a Phase 4 Vectorize error,
  // skip all LLM work and return only the remaining Vectorize upserts/deletes.
  if (input.jobId && store.hasCommittedJob(input.jobId)) {
    const pendingVectorDeletes = store.pendingVectorDeletes();
    if (unembeddedMemories.length === 0 && unembeddedSummaries.length === 0 && pendingVectorDeletes.length === 0) {
      store.releaseLease(input.leaseId);
      return { ok: false, skipped: "nothing" };
    }
    return {
      ok: true,
      plan: {
        leaseId: input.leaseId,
        leaseUntil: input.now + JOB_LEASE_MS,
        trigger: input.trigger,
        now: input.now,
        timeZone,
        firstName,
        today,
        alreadyCommitted: true,
        budget,
        watermarks: { extractedSeq, summarizedSeq, lastConsolidatedAt },
        expiredVectorIds: [],
        pendingVectorDeletes,
        pendingFiles: [],
        fileNotes: {},
        extractMessages: [],
        unsummarizedMessages: [],
        dirtyRollups: [],
        existingSummaries: [],
        activeCount,
        activeMemories: [],
        recentMemories: [],
        consolidationCandidates: [],
        unembeddedMemories,
        unembeddedSummaries,
        scrubDays: [],
      },
    };
  }

  const expiredIds = store.sweepExpired(input.now);
  const expiredVectorIds = expiredIds.map(memoryVectorId);
  if (expiredVectorIds.length > 0) store.addPendingVectorDeletes(expiredVectorIds);
  const pendingVectorDeletes = store.pendingVectorDeletes();

  // Defense in depth: never let files on flagged messages enter noting or extraction.
  const rawPending = files.pendingNotes(NOTES_PER_RUN * 2);
  const pendingFiles: (StoredAttachment & { readonly messageId: string; readonly messageBody: string })[] = [];
  for (const stored of rawPending) {
    const message = thread.get(stored.messageId);
    if (!message || message.flagged) {
      files.skipNote(stored.attachment.id);
      continue;
    }
    if (pendingFiles.length < NOTES_PER_RUN) {
      pendingFiles.push({ ...stored, messageBody: message.body.trim() });
    }
  }

  // A call counts as what was said on it, line by line.
  const readForExtract = thread.after(extractedSeq, EXTRACT_MAX).flatMap(spokenMessages);
  const waitingIndex = readForExtract.findIndex((message) => {
    if (message.flagged || !message.attachments || message.attachments.length === 0) return false;
    return [...files.notes(message.attachments.map((attachment) => attachment.id)).values()].some(
      (note) => note.pending,
    );
  });
  const extractMessages = waitingIndex === -1 ? readForExtract : readForExtract.slice(0, waitingIndex);
  const unsummarizedMessages = thread
    .after(summarizedSeq, 600)
    .map((message) =>
      message.call ? { ...message, body: `The user and Tibo talked on a voice call. ${message.body}` } : message,
    );
  const dirtyRollups = [...store.dirtyRollups()].sort();

  const attachmentIds = new Set<string>();
  for (const message of [...extractMessages, ...unsummarizedMessages]) {
    for (const attachment of message.attachments ?? []) attachmentIds.add(attachment.id);
  }
  const fileNotes: Record<string, FileNote> = Object.fromEntries(files.notes([...attachmentIds]));

  const unsummarizedDays = new Set<string>();
  for (const message of unsummarizedMessages) {
    unsummarizedDays.add(dayIn(timeZone, new Date(message.createdAt)));
  }
  const scrubDays = input.scrubDays ?? [];
  const existingSummaries = collectExistingSummaries(store, { unsummarizedDays, scrubDays, dirtyRollups });

  const activeMemories =
    activeCount <= INLINE_RECONCILE_LIMIT ? store.listActive(INLINE_RECONCILE_LIMIT, input.now) : [];
  const recentMemories = store.recentActive(CHECKOUT_RECENT_LIMIT, input.now);
  const shouldConsolidate =
    (input.trigger === "daily" || activeCount >= CONSOLIDATION_HARD_THRESHOLD) &&
    needsConsolidation({ activeCount, lastConsolidatedAt, now: input.now });
  const consolidationCandidates = shouldConsolidate
    ? store.autoMemoriesForConsolidation(ACTIVE_MEMORY_CAP, input.now)
    : [];

  const hasWork =
    pendingVectorDeletes.length > 0 ||
    pendingFiles.length > 0 ||
    extractMessages.length > 0 ||
    unsummarizedMessages.length > 0 ||
    dirtyRollups.length > 0 ||
    consolidationCandidates.length > 0 ||
    unembeddedMemories.length > 0 ||
    unembeddedSummaries.length > 0 ||
    scrubDays.length > 0 ||
    input.trigger === "daily";

  if (!hasWork) {
    store.releaseLease(input.leaseId);
    return { ok: false, skipped: "nothing" };
  }

  if (pendingVectorDeletes.length === 0 && budget.modelCalls <= 0 && budget.embeddings <= 0) {
    store.releaseLease(input.leaseId);
    return { ok: false, skipped: "budget" };
  }

  const nextDueAt = store.getNumber("next_job_due_at");
  if (nextDueAt > 0 && nextDueAt <= input.now + 60_000) {
    store.deleteState("next_job_due_at");
  }

  return {
    ok: true,
    plan: {
      leaseId: input.leaseId,
      leaseUntil: input.now + JOB_LEASE_MS,
      trigger: input.trigger,
      now: input.now,
      timeZone,
      firstName,
      today,
      alreadyCommitted: false,
      budget,
      watermarks: { extractedSeq, summarizedSeq, lastConsolidatedAt },
      expiredVectorIds,
      pendingVectorDeletes,
      pendingFiles,
      fileNotes,
      extractMessages,
      unsummarizedMessages,
      dirtyRollups,
      existingSummaries,
      activeCount,
      activeMemories,
      recentMemories,
      consolidationCandidates,
      unembeddedMemories,
      unembeddedSummaries,
      scrubDays,
      ...(input.forgottenText !== undefined ? { forgottenText: input.forgottenText } : {}),
    },
  };
}

export function memoryCommit(
  deps: { readonly store: MemoryStore; readonly files?: AttachmentStore; readonly thread?: Thread },
  leaseId: string,
  delta: MemoryCommitDelta,
): MemoryCommitResult {
  const { store, files, thread } = deps;
  const now = delta.now ?? Date.now();
  if (!store.hasLease(leaseId, now)) return { ok: false, reason: "lease_lost" };

  const transcribed: TiboMessage[] = [];
  if (files && delta.fileNotes) {
    for (const entry of delta.fileNotes) {
      if (entry.skip) files.skipNote(entry.id);
      else if (entry.transcript) {
        const messageId = files.saveTranscript(entry.id, entry.transcript);
        const message = messageId && thread?.addTranscript(messageId, entry.id, entry.transcript);
        if (message) transcribed.push(message);
      } else files.saveNote(entry.id, entry.result);
    }
  }

  const upsertMemories: MemoryRow[] = [];
  const upsertSummaries: SummaryRow[] = [];
  const deleteVectorIds: string[] = [];

  for (const add of delta.adds ?? []) {
    upsertMemories.push(store.addMemory({ ...add, at: add.at ?? now }));
  }

  for (const update of delta.updates ?? []) {
    const existing = store.memory(update.id);
    // Skip targets deleted/deactivated during Phase 2, and never auto-overwrite user_edit wording.
    if (!existing || existing.status !== "active" || existing.source === "user_edit") continue;
    const updated = store.updateMemory(update.id, {
      ...(update.text !== undefined ? { text: update.text } : {}),
      ...(update.kind !== undefined ? { kind: update.kind } : {}),
      ...(update.importance !== undefined ? { importance: update.importance } : {}),
      ...(update.eventDate !== undefined ? { eventDate: update.eventDate } : {}),
      ...(update.expiresAt !== undefined ? { expiresAt: update.expiresAt } : {}),
      ...(update.sourceMessageIds !== undefined ? { sourceMessageIds: update.sourceMessageIds } : {}),
      now,
    });
    if (updated) upsertMemories.push(updated);
  }

  for (const sup of delta.supersedes ?? []) {
    // Skip any supersede whose target row was deleted by the user while Phase 2 was running.
    const activeTargets = store.activeMemories(sup.targetIds, now);
    if (sup.targetIds.length > 0 && activeTargets.length !== new Set(sup.targetIds).size) continue;
    const replacement = store.addMemory({
      text: sup.text,
      kind: sup.kind,
      importance: sup.importance,
      sourceMessageIds: sup.sourceMessageIds,
      eventDate: sup.eventDate ?? null,
      expiresAt: sup.expiresAt ?? null,
      at: sup.at ?? now,
    });
    upsertMemories.push(replacement);
    const superseded = store.supersede(
      activeTargets.map((row) => row.id),
      replacement.id,
      now,
    );
    for (const id of superseded) deleteVectorIds.push(memoryVectorId(id));
  }

  for (const confirm of delta.confirms ?? []) {
    store.confirmMemory(confirm.id, confirm.sourceMessageIds, {
      ...(confirm.expiresAt !== undefined ? { expiresAt: confirm.expiresAt } : {}),
      now,
    });
  }

  if (delta.expireIds && delta.expireIds.length > 0) {
    for (const id of store.expireMemories(delta.expireIds, now)) {
      deleteVectorIds.push(memoryVectorId(id));
    }
  }

  for (const summary of delta.summaries ?? []) {
    store.saveSummary({ ...summary, now });
    if (summary.level === "day") {
      const saved = store.summary("day", summary.periodStart);
      if (saved) upsertSummaries.push(saved);
    }
  }

  for (const del of delta.deleteSummaries ?? []) {
    store.deleteSummary(del.level, del.periodStart);
    if (del.level === "day") deleteVectorIds.push(summaryVectorId(del.periodStart));
  }

  if (delta.addDirtyRollups?.length || delta.clearDirtyRollups?.length) {
    const dirty = store.dirtyRollups();
    for (const key of delta.clearDirtyRollups ?? []) dirty.delete(key);
    for (const key of delta.addDirtyRollups ?? []) dirty.add(key);
    store.setDirtyRollups(dirty);
  }

  // Watermarks advance monotonically so a stale slice can never rewind progress.
  if (delta.extractedSeq !== undefined && delta.extractedSeq > store.getNumber("extracted_seq")) {
    store.set("extracted_seq", delta.extractedSeq);
  }
  if (delta.summarizedSeq !== undefined && delta.summarizedSeq > store.getNumber("summarized_seq")) {
    store.set("summarized_seq", delta.summarizedSeq);
  }
  if (delta.lastConsolidatedAt !== undefined) {
    const prev = store.get("last_consolidated_at");
    if (prev === null || delta.lastConsolidatedAt > Number(prev)) {
      store.set("last_consolidated_at", delta.lastConsolidatedAt);
    }
  }

  if (delta.spent) {
    const timeZone = store.get("time_zone") ?? "UTC";
    const today = delta.today ?? dayIn(timeZone, new Date(now));
    store.recordSpend(delta.spent, today);
  }

  if (deleteVectorIds.length > 0) store.addPendingVectorDeletes(deleteVectorIds);
  if (delta.jobId) store.recordCommittedJob(delta.jobId);

  store.releaseLease(leaseId);
  return { ok: true, transcribed, upsertMemories, upsertSummaries, deleteVectorIds };
}

export function memoryMarkEmbedded(store: MemoryStore, input: MemoryMarkEmbeddedInput) {
  if (input.memoryIds && input.memoryIds.length > 0) store.markMemoriesEmbedded(input.memoryIds);
  if (input.summaryDays && input.summaryDays.length > 0) store.markSummariesEmbedded(input.summaryDays);
  if (input.deletedVectorIds && input.deletedVectorIds.length > 0) {
    store.clearPendingVectorDeletes(input.deletedVectorIds);
  }
  if (input.spent && input.spent.embeddings > 0) {
    const timeZone = store.get("time_zone") ?? "UTC";
    const today = input.today ?? dayIn(timeZone, new Date());
    store.recordSpend({ modelCalls: 0, embeddings: input.spent.embeddings }, today);
  }
}

export function memoryReleaseLease(store: MemoryStore, leaseId: string): boolean {
  return store.releaseLease(leaseId);
}
