/// <reference types="@cloudflare/workers-types" />

import { withTranscript } from "./attachment-rules.ts";
import {
  fileNames,
  previewText,
  TIBO_QUOTE_LENGTH,
  type TiboAttachment,
  type TiboCall,
  type TiboConfirm,
  type TiboMessage,
  type TiboQuote,
  type TiboReceipt,
  type TiboRelayCard,
  type TiboRole,
} from "./protocol.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  turn_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'tibo', 'system_event')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS messages_turn_idx ON messages (turn_id);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body, content = 'messages', content_rowid = 'seq', tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, body) VALUES (new.seq, new.body);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.seq, old.body);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.seq, old.body);
  INSERT INTO messages_fts (rowid, body) VALUES (new.seq, new.body);
END;
`;

export type MessageMeta = {
  readonly clientId?: string;
  readonly reaction?: string;
  readonly seen?: boolean;
  readonly replyTo?: TiboQuote;
  readonly receipts?: readonly TiboReceipt[];
  readonly confirm?: TiboConfirm;
  readonly relay?: TiboRelayCard;
  readonly attachments?: readonly TiboAttachment[];
  readonly flagged?: boolean;
  readonly unanswered?: boolean;
  readonly call?: TiboCall;
} & Record<string, unknown>;

/** A voice call is stored as an app event, but it's something the user said. */
const IS_CALL = `json_extract(coalesce(meta, '{}'), '$.call') IS NOT NULL`;

/** How far back a message sent again is recognised. */
const RESEND_WINDOW = 200;

type Row = {
  seq: number;
  id: string;
  turn_id: string;
  role: TiboRole;
  body: string;
  created_at: number;
  meta: string | null;
};

const toMessage = (row: Row): TiboMessage => {
  const meta = row.meta ? (JSON.parse(row.meta) as MessageMeta) : {};
  return {
    id: row.id,
    turnId: row.turn_id,
    role: row.role,
    body: row.body,
    createdAt: row.created_at,
    ...(typeof meta.clientId === "string" ? { clientId: meta.clientId } : {}),
    ...(typeof meta.reaction === "string" ? { reaction: meta.reaction } : {}),
    ...(meta.seen === true ? { seen: true } : {}),
    ...(meta.replyTo ? { replyTo: meta.replyTo } : {}),
    ...(Array.isArray(meta.receipts) && meta.receipts.length > 0 ? { receipts: meta.receipts } : {}),
    ...(meta.confirm ? { confirm: meta.confirm } : {}),
    ...(meta.relay ? { relay: meta.relay } : {}),
    ...(Array.isArray(meta.attachments) && meta.attachments.length > 0 ? { attachments: meta.attachments } : {}),
    ...(meta.flagged === true ? { flagged: true } : {}),
    ...(meta.unanswered === true ? { unanswered: true } : {}),
    ...(meta.call ? { call: meta.call } : {}),
  };
};

export class Thread {
  constructor(private readonly sql: SqlStorage) {}

  migrate() {
    this.sql.exec(SCHEMA);
  }

  add(input: {
    role: TiboRole;
    body: string;
    turnId?: string;
    meta?: MessageMeta;
    id?: string;
    createdAt?: number;
  }): TiboMessage {
    const id = input.id ?? crypto.randomUUID();
    const row = this.sql
      .exec<Row>(
        `INSERT INTO messages (id, turn_id, role, body, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
        id,
        input.turnId ?? id,
        input.role,
        input.body,
        input.createdAt ?? Date.now(),
        input.meta ? JSON.stringify(input.meta) : null,
      )
      .one();
    return toMessage(row);
  }

  latest(limit: number) {
    return this.page(
      this.sql.exec<Row>(`SELECT * FROM messages ORDER BY seq DESC LIMIT ?`, limit + 1).toArray(),
      limit,
    );
  }

  before(beforeId: string, limit: number) {
    return this.page(
      this.sql
        .exec<Row>(
          `SELECT * FROM messages
           WHERE seq < (SELECT seq FROM messages WHERE id = ?)
           ORDER BY seq DESC LIMIT ?`,
          beforeId,
          limit + 1,
        )
        .toArray(),
      limit,
    );
  }

  get(id: string): TiboMessage | null {
    const row = this.sql.exec<Row>(`SELECT * FROM messages WHERE id = ?`, id).toArray()[0];
    return row ? toMessage(row) : null;
  }

  quote(id: string): TiboQuote | null {
    const message = this.get(id);
    if (!message || message.role === "system_event") return null;
    const cut = (text: string) => (text.length > TIBO_QUOTE_LENGTH ? `${text.slice(0, TIBO_QUOTE_LENGTH - 1)}…` : text);
    const body = cut(message.body || fileNames(message.attachments));
    const shown = cut(previewText(message));
    return { id: message.id, role: message.role, body, ...(shown !== body ? { shown } : {}) };
  }

  react(id: string, role: TiboRole, emoji: string | null): TiboMessage | null {
    const row = this.sql
      .exec<Row>(
        emoji === null
          ? `UPDATE messages SET meta = json_remove(coalesce(meta, '{}'), '$.reaction')
             WHERE id = ? AND role = ? RETURNING *`
          : `UPDATE messages SET meta = json_set(coalesce(meta, '{}'), '$.reaction', ?)
             WHERE id = ? AND role = ? RETURNING *`,
        ...(emoji === null ? [id, role] : [emoji, id, role]),
      )
      .toArray()[0];
    return row ? toMessage(row) : null;
  }

  setMeta(id: string, key: "receipts" | "confirm" | "relay" | "flagged", value: unknown): TiboMessage | null {
    const row = this.sql
      .exec<Row>(
        `UPDATE messages SET meta = json_set(coalesce(meta, '{}'), '$.' || ?, json(?))
         WHERE id = ? RETURNING *`,
        key,
        JSON.stringify(value),
        id,
      )
      .toArray()[0];
    return row ? toMessage(row) : null;
  }

  /** Adds what a voice note says to the message it was sent with. */
  addTranscript(id: string, attachmentId: string, transcript: string): TiboMessage | null {
    const message = this.get(id);
    if (!message || message.flagged) return null;
    const { body, attachments } = withTranscript(message, attachmentId, transcript);
    const row = this.sql
      .exec<Row>(
        `UPDATE messages SET body = ?, meta = json_set(coalesce(meta, '{}'), '$.attachments', json(?))
         WHERE id = ? RETURNING *`,
        body,
        JSON.stringify(attachments),
        id,
      )
      .toArray()[0];
    return row ? toMessage(row) : null;
  }

  lastSeq(): number {
    return this.sql.exec<{ seq: number | null }>(`SELECT max(seq) AS seq FROM messages`).one().seq ?? 0;
  }

  lastUserSeq(): number {
    return (
      this.sql.exec<{ seq: number | null }>(`SELECT max(seq) AS seq FROM messages WHERE role = 'user'`).one().seq ?? 0
    );
  }

  lastUserAt(): number | null {
    return this.sql.exec<{ at: number | null }>(`SELECT max(created_at) AS at FROM messages WHERE role = 'user'`).one()
      .at;
  }

  /** Whether Tibo said anything in a turn. */
  saidIn(turnId: string): boolean {
    return (
      this.sql.exec(`SELECT 1 FROM messages WHERE turn_id = ? AND role = 'tibo' LIMIT 1`, turnId).toArray().length > 0
    );
  }

  /** Up to `seq`, or everything sent so far. */
  markSeen(seq = Number.MAX_SAFE_INTEGER): string[] {
    return this.sql
      .exec<{ id: string }>(
        `UPDATE messages SET meta = json_set(coalesce(meta, '{}'), '$.seen', json('true'))
         WHERE role = 'user' AND seq <= ? AND json_extract(coalesce(meta, '{}'), '$.seen') IS NULL
         RETURNING id`,
        seq,
      )
      .toArray()
      .map((row) => row.id);
  }

  lastMessageAt(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>(
          `SELECT max(created_at) AS at FROM messages WHERE role != 'system_event' OR ${IS_CALL}`,
        )
        .one().at ?? null
    );
  }

  tiboAfter(afterSeq: number): boolean {
    return (
      this.sql.exec(`SELECT 1 FROM messages WHERE role = 'tibo' AND seq > ? LIMIT 1`, afterSeq).toArray().length > 0
    );
  }

  remove(id: string) {
    this.sql.exec(`DELETE FROM messages WHERE id = ?`, id);
  }

  /** A recent user message by the id its sender gave it. */
  findSent(clientId: string): TiboMessage | null {
    const row = this.sql
      .exec<Row>(
        `SELECT * FROM messages WHERE seq > ? AND role = 'user' AND json_extract(meta, '$.clientId') = ? LIMIT 1`,
        this.lastSeq() - RESEND_WINDOW,
        clientId,
      )
      .toArray()[0];
    return row ? toMessage(row) : null;
  }

  /** Marks the user messages after `afterSeq` as unanswered or not, and returns the ones that changed. */
  setUnanswered(afterSeq: number, unanswered: boolean): TiboMessage[] {
    return this.sql
      .exec<Row>(
        unanswered
          ? `UPDATE messages SET meta = json_set(coalesce(meta, '{}'), '$.unanswered', json('true'))
             WHERE role = 'user' AND seq > ? AND json_extract(coalesce(meta, '{}'), '$.unanswered') IS NULL
             RETURNING *`
          : `UPDATE messages SET meta = json_remove(meta, '$.unanswered')
             WHERE role = 'user' AND seq > ? AND json_extract(coalesce(meta, '{}'), '$.unanswered') IS NOT NULL
             RETURNING *`,
        afterSeq,
      )
      .toArray()
      .map(toMessage);
  }

  after(afterSeq: number, limit: number): (TiboMessage & { readonly seq: number })[] {
    return this.sql
      .exec<Row>(`SELECT * FROM messages WHERE seq > ? ORDER BY seq LIMIT ?`, afterSeq, limit)
      .toArray()
      .map((row) => ({ ...toMessage(row), seq: row.seq }));
  }

  countAfter(afterSeq: number): number {
    return this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE seq > ?`, afterSeq).one().n;
  }

  /** The messages with something the user said, calls included. */
  countUserAfter(afterSeq: number): number {
    return this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM messages WHERE (role = 'user' OR ${IS_CALL}) AND seq > ?`,
        afterSeq,
      )
      .one().n;
  }

  search(
    match: string,
    options: { from?: number; to?: number; limit: number },
  ): { id: string; role: TiboRole; call: boolean; createdAt: number; snippet: string }[] {
    return this.sql
      .exec<{ id: string; role: TiboRole; call: number; created_at: number; snippet: string }>(
        `SELECT m.id, m.role, m.created_at, json_extract(coalesce(m.meta, '{}'), '$.call') IS NOT NULL AS call, snippet(messages_fts, 0, '', '', '…', 24) AS snippet
         FROM messages_fts f JOIN messages m ON m.seq = f.rowid
         WHERE messages_fts MATCH ? AND m.created_at >= ? AND m.created_at < ?
           AND json_extract(coalesce(m.meta, '{}'), '$.flagged') IS NOT 1
         ORDER BY bm25(messages_fts) LIMIT ?`,
        match,
        options.from ?? 0,
        options.to ?? Number.MAX_SAFE_INTEGER,
        options.limit,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        role: row.role,
        call: row.call === 1,
        createdAt: row.created_at,
        snippet: row.snippet,
      }));
  }

  clear() {
    this.sql.exec(`DELETE FROM messages`);
  }

  private page(rows: Row[], limit: number) {
    return {
      messages: rows.slice(0, limit).reverse().map(toMessage),
      hasMore: rows.length > limit,
    };
  }
}
