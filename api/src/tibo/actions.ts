/// <reference types="@cloudflare/workers-types" />

import type { TiboRpc } from "../domain-client.ts";
import {
  TIBO_CONFIRM_TTL_MS,
  type TiboAttachment,
  type TiboConfirmStatus,
  type TiboItemKind,
  type TiboReceipt,
} from "./protocol.ts";

export const BULK_LIMIT = 3;
export const MAX_TOOL_STEPS = 8;
export const MAX_TOOL_CALLS = 20;

export interface DomainCall {
  readonly rpc: TiboRpc;
  readonly payload: unknown;
  readonly summary: string;
  readonly done: string;
  readonly keys: readonly string[];
  readonly verb: string;
  readonly item?: { readonly kind: TiboItemKind; readonly id?: string; readonly title?: string };
}

export const receiptFor = (call: DomainCall, value: unknown, text: string = call.done): TiboReceipt => {
  const answered = value as { id?: unknown } | null;
  const id = call.item?.id ?? (typeof answered?.id === "string" ? answered.id : undefined);
  return {
    text,
    verb: call.verb,
    ...(call.item && id
      ? { item: { kind: call.item.kind, id, ...(call.item.title ? { title: call.item.title } : {}) } }
      : {}),
  };
};

export const failedReceipt = (call: DomainCall, reason: string): TiboReceipt => ({
  text: `${call.summary}: ${reason}`,
  failed: true,
  reason,
  ...(call.item?.id
    ? { item: { kind: call.item.kind, id: call.item.id, ...(call.item.title ? { title: call.item.title } : {}) } }
    : {}),
});

/** The receipt of a change whose answer came back after a restart, named from the answer itself. */
export const recoveredReceipt = (call: DomainCall, value: unknown): TiboReceipt => {
  const answered = value as { title?: unknown; name?: unknown; habit?: { title?: unknown } } | null;
  const title = [answered?.title, answered?.name, answered?.habit?.title].find((name) => typeof name === "string");
  return receiptFor(call, value, !call.item?.title && title ? `${call.verb}: ${title}` : call.done);
};

export interface LedgerState {
  readonly receipts: readonly TiboReceipt[];
  readonly held: readonly DomainCall[];
  readonly changed: readonly string[];
  readonly images: readonly TiboAttachment[];
  readonly recorded: readonly string[];
  readonly mutations: number;
  readonly toolCalls: number;
  readonly readUntrusted: boolean;
}

export class TurnLedger {
  readonly receipts: TiboReceipt[];
  readonly held: DomainCall[];
  readonly changed: Set<string>;
  readonly images: TiboAttachment[];
  /** The tool calls whose change is in `receipts` already. */
  readonly recorded: Set<string>;
  mutations: number;
  /** Changes started and not answered yet: the model can ask for several at once. */
  making = 0;
  toolCalls: number;
  /** True once read_live or read_diary ran in this turn, gating remember() unless user explicitly asked. */
  readUntrusted: boolean;

  constructor(saved: LedgerState | null = null) {
    this.receipts = [...(saved?.receipts ?? [])];
    this.held = [...(saved?.held ?? [])];
    this.changed = new Set(saved?.changed);
    this.images = [...(saved?.images ?? [])];
    this.recorded = new Set(saved?.recorded);
    this.mutations = saved?.mutations ?? 0;
    this.toolCalls = saved?.toolCalls ?? 0;
    this.readUntrusted = saved?.readUntrusted ?? false;
  }

  save(): LedgerState {
    const { making: _, ...state } = this;
    return { ...state, changed: [...this.changed], recorded: [...this.recorded] };
  }

  record(receipt: TiboReceipt, keys: readonly string[], callId?: string) {
    if (callId) {
      if (this.recorded.has(callId)) return;
      this.recorded.add(callId);
    }
    this.mutations += 1;
    this.receipts.push(receipt);
    for (const key of keys) this.changed.add(key);
  }

  get overBulkLimit() {
    return this.mutations + this.making + this.held.length >= BULK_LIMIT;
  }
}

export interface PendingAction {
  readonly id: string;
  readonly messageId: string;
  readonly afterSeq: number;
  readonly calls: readonly DomainCall[];
  readonly status: TiboConfirmStatus;
  readonly expiresAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  after_seq INTEGER NOT NULL,
  calls TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

type Row = {
  id: string;
  message_id: string;
  after_seq: number;
  calls: string;
  status: TiboConfirmStatus;
  expires_at: number;
};

const toAction = (row: Row): PendingAction => ({
  id: row.id,
  messageId: row.message_id,
  afterSeq: row.after_seq,
  calls: JSON.parse(row.calls) as DomainCall[],
  status: row.status,
  expiresAt: row.expires_at,
});

export class PendingActions {
  constructor(private readonly sql: SqlStorage) {}

  migrate() {
    this.sql.exec(SCHEMA);
  }

  hold(input: { messageId: string; afterSeq: number; calls: readonly DomainCall[]; now: number }) {
    const expired = this.sql
      .exec<Row>(`UPDATE pending_actions SET status = 'expired' WHERE status = 'pending' RETURNING *`)
      .toArray()
      .map(toAction);
    const row = this.sql
      .exec<Row>(
        `INSERT INTO pending_actions (id, message_id, after_seq, calls, status, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?) RETURNING *`,
        crypto.randomUUID(),
        input.messageId,
        input.afterSeq,
        JSON.stringify(input.calls),
        input.now + TIBO_CONFIRM_TTL_MS,
      )
      .one();
    return { action: toAction(row), expired };
  }

  current(now: number): PendingAction | null {
    const row = this.sql
      .exec<Row>(`SELECT * FROM pending_actions WHERE status = 'pending' ORDER BY rowid DESC LIMIT 1`)
      .toArray()[0];
    if (!row) return null;
    return row.expires_at > now ? toAction(row) : null;
  }

  get(id: string): PendingAction | null {
    const row = this.sql.exec<Row>(`SELECT * FROM pending_actions WHERE id = ?`, id).toArray()[0];
    return row ? toAction(row) : null;
  }

  settle(id: string, status: Exclude<TiboConfirmStatus, "pending">): PendingAction | null {
    const row = this.sql
      .exec<Row>(`UPDATE pending_actions SET status = ? WHERE id = ? AND status = 'pending' RETURNING *`, status, id)
      .toArray()[0];
    return row ? toAction(row) : null;
  }
}
