/// <reference types="@cloudflare/workers-types" />

import type { AssistantContent, ModelMessage, ToolContent, ToolExecutionOptions, ToolSet } from "ai";
import type { AiModel } from "../domain/core/ai-models.ts";
import type { DomainCall, LedgerState, TurnLedger } from "./actions.ts";
import type { TiboAttachment } from "./protocol.ts";

/** Restarts one turn survives. More than this and the turn itself is probably what crashes. */
export const MAX_RESUMES = 3;
/** Past this the user has moved on, so the turn is wrapped up rather than carried on. */
export const RESUME_WITHIN_MS = 10 * 60_000;

/**
 * `running`: the model still has work to do. `written`: everything to say is saved, some of it may not
 * be shown yet. `stopped`: the user stopped it, so nothing more is said or changed. `settled`: shown, with
 * its receipts; only the charge may be missing.
 */
export type TurnStage = "running" | "written" | "stopped" | "settled";
export type TurnKind = "reply" | "relay" | "confirm" | "call";

/** What a tool call was about to change, saved before it does. */
export type Intent =
  | { readonly kind: "domain"; readonly call: DomainCall }
  /** Changes that waited for the user's yes on a call. */
  | { readonly kind: "held"; readonly calls: readonly DomainCall[] }
  | { readonly kind: "relay_send"; readonly to: string; readonly message: string }
  | { readonly kind: "relay_answer"; readonly relayId: string; readonly answer: string }
  | { readonly kind: "relay_decline"; readonly relayId: string }
  | { readonly kind: "reminder"; readonly reminderId: string }
  | { readonly kind: "confirm"; readonly actionId: string };

/** Where the thread stood when the turn read it, so a resumed turn reads the same messages. */
export interface TurnView {
  readonly readSeq: number;
  readonly cutSeq: number;
  readonly answeredSeq: number;
  readonly model: AiModel;
}

export interface OpenTurn {
  readonly id: string;
  readonly kind: TurnKind;
  readonly payload: unknown;
  readonly stage: TurnStage;
  readonly startedAt: number;
  readonly resumes: number;
  readonly view: TurnView | null;
}

export interface ToolRow {
  readonly callId: string;
  readonly name: string;
  readonly input: unknown;
  readonly metadata: unknown;
  readonly intent: Intent | null;
  readonly output: unknown;
  readonly finished: boolean;
}

export type Said = string | { readonly picture: TiboAttachment };

export interface SavedBubble {
  readonly id: string;
  readonly step: number;
  readonly said: Said;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS open_turns (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT,
  stage TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL,
  resumes INTEGER NOT NULL DEFAULT 0,
  view TEXT,
  steps INTEGER NOT NULL DEFAULT 0,
  messages TEXT,
  ledger TEXT,
  refs TEXT
);
CREATE TABLE IF NOT EXISTS open_turn_tools (
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  name TEXT NOT NULL,
  input TEXT,
  metadata TEXT,
  intent TEXT,
  output TEXT,
  finished INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (turn_id, call_id)
);
CREATE TABLE IF NOT EXISTS open_turn_bubbles (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  turn_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  said TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS open_turn_bubbles_turn_idx ON open_turn_bubbles (turn_id);
`;

type TurnRow = {
  id: string;
  kind: TurnKind;
  payload: string | null;
  stage: TurnStage;
  started_at: number;
  resumes: number;
  view: string | null;
  steps: number;
  messages: string | null;
  ledger: string | null;
  refs: string | null;
};

type ToolDbRow = {
  call_id: string;
  name: string;
  input: string | null;
  metadata: string | null;
  intent: string | null;
  output: string | null;
  finished: number;
};

const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));
const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

const toTurn = (row: TurnRow): OpenTurn => ({
  id: row.id,
  kind: row.kind,
  payload: parse(row.payload),
  stage: row.stage,
  startedAt: row.started_at,
  resumes: row.resumes,
  view: parse<TurnView>(row.view),
});

/** Turns that started and haven't ended. One still here when the agent starts was cut off by a restart. */
export class TurnJournal {
  constructor(private readonly sql: SqlStorage) {}

  migrate() {
    this.sql.exec(SCHEMA);
  }

  /** Opens a turn, or finds the one a restart cut off under the same id. */
  open(id: string, kind: TurnKind, payload?: unknown, now = Date.now()): TurnLog {
    this.sql.exec(
      `INSERT INTO open_turns (id, kind, payload, started_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      id,
      kind,
      json(payload),
      now,
    );
    return new TurnLog(this.sql, id);
  }

  cutOff(): OpenTurn[] {
    return this.sql.exec<TurnRow>(`SELECT * FROM open_turns ORDER BY rowid`).toArray().map(toTurn);
  }

  view(id: string): TurnView | null {
    const row = this.sql.exec<{ view: string | null }>(`SELECT view FROM open_turns WHERE id = ?`, id).toArray()[0];
    return parse<TurnView>(row?.view ?? null);
  }

  /** Counts one more try at a cut-off turn, before trying: a try that crashes has to count too. */
  resume(id: string) {
    this.sql.exec(`UPDATE open_turns SET resumes = resumes + 1 WHERE id = ?`, id);
  }
}

export const canResume = (turn: OpenTurn, now: number) =>
  turn.resumes < MAX_RESUMES && now - turn.startedAt < RESUME_WITHIN_MS;

/** Thrown in place of a change the user may no longer want, before anything of it happens. */
export class Held extends Error {}

/** One open turn's saved steps. */
export class TurnLog {
  private readonly started = new Set<string>();
  private readonly running = new Map<string, Promise<unknown>>();
  private halted = false;
  /** Says why a change can't be made yet, if it can't. */
  hold: (() => string | null) | undefined;

  constructor(
    private readonly sql: SqlStorage,
    readonly id: string,
  ) {}

  private get row(): TurnRow | undefined {
    return this.sql.exec<TurnRow>(`SELECT * FROM open_turns WHERE id = ?`, this.id).toArray()[0];
  }

  get steps(): number {
    return this.row?.steps ?? 0;
  }

  get stage(): TurnStage {
    return this.row?.stage ?? "running";
  }

  /** The id the database knows a change by, the same however often the turn is resumed. */
  key(callId: string): string {
    return `${this.id}:${callId}`;
  }

  /** Replaces what the turn was opened with, such as what has been said on a call so far. */
  keep(payload: unknown) {
    this.sql.exec(`UPDATE open_turns SET payload = ? WHERE id = ?`, json(payload), this.id);
  }

  read(view: TurnView) {
    this.sql.exec(`UPDATE open_turns SET view = ? WHERE id = ?`, json(view), this.id);
  }

  reach(stage: TurnStage) {
    if (this.halted && stage === "written") return;
    this.sql.exec(`UPDATE open_turns SET stage = ? WHERE id = ?`, stage, this.id);
  }

  /** The user stopped the turn. Calls still running can't start a change after this. */
  stop() {
    this.halted = true;
    this.reach("stopped");
  }

  get stopped(): boolean {
    return this.halted;
  }

  /** Runs one call, so `idle` can wait for it. */
  track<T>(callId: string, call: Promise<T>): Promise<T> {
    const done = call.finally(() => this.running.delete(callId));
    this.running.set(callId, done);
    return done;
  }

  /** Waits for the calls still running, or only for the ones already making their change. */
  async idle(changesOnly = false) {
    const waitFor = changesOnly
      ? new Set(this.tools().flatMap((tool) => (tool.intent ? [tool.callId] : [])))
      : new Set(this.running.keys());
    await Promise.allSettled([...this.running].flatMap(([callId, call]) => (waitFor.has(callId) ? [call] : [])));
  }

  /** Saves the conversation with the model so far, before each request. It covers the calls up to here. */
  checkpoint(messages: readonly ModelMessage[], steps: number, ledger: TurnLedger, refs: readonly string[]) {
    this.sql.exec(
      `UPDATE open_turns SET messages = ?, steps = ?, ledger = ?, refs = ? WHERE id = ?`,
      json(messages),
      steps,
      json(ledger.save()),
      json(refs),
      this.id,
    );
    this.sql.exec(`DELETE FROM open_turn_tools WHERE turn_id = ?`, this.id);
  }

  start(callId: string, name: string, input: unknown) {
    this.refuseStopped();
    this.started.add(callId);
    this.called(callId, name, input);
  }

  /** Keeps what the provider wants back with a call. The stream can tell of it after a checkpoint has passed. */
  signed(callId: string, name: string, input: unknown, metadata: unknown) {
    const known = this.tools().some((tool) => tool.callId === callId);
    if (known || !this.started.has(callId)) this.called(callId, name, input, metadata);
  }

  private called(callId: string, name: string, input: unknown, metadata?: unknown) {
    this.sql.exec(
      `INSERT INTO open_turn_tools (turn_id, call_id, ord, name, input, metadata)
       VALUES (?, ?, (SELECT count(*) FROM open_turn_tools WHERE turn_id = ?), ?, ?, ?)
       ON CONFLICT (turn_id, call_id) DO UPDATE SET metadata = coalesce(excluded.metadata, metadata)`,
      this.id,
      callId,
      this.id,
      name,
      json(input),
      json(metadata),
    );
  }

  private refuseStopped() {
    if (this.halted) throw new Error("The user stopped this reply");
  }

  intend(callId: string, intent: Intent) {
    this.refuseStopped();
    const held = this.hold?.();
    if (held) throw new Held(held);
    this.sql.exec(
      `UPDATE open_turn_tools SET intent = ? WHERE turn_id = ? AND call_id = ?`,
      json(intent),
      this.id,
      callId,
    );
  }

  finished(callId: string, output: unknown, ledger: TurnLedger, refs: readonly string[]) {
    this.sql.exec(
      `UPDATE open_turn_tools SET output = ?, finished = 1 WHERE turn_id = ? AND call_id = ?`,
      json(output),
      this.id,
      callId,
    );
    this.sql.exec(`UPDATE open_turns SET ledger = ?, refs = ? WHERE id = ?`, json(ledger.save()), json(refs), this.id);
  }

  tools(): ToolRow[] {
    return this.sql
      .exec<ToolDbRow>(`SELECT * FROM open_turn_tools WHERE turn_id = ? ORDER BY ord`, this.id)
      .toArray()
      .map((row) => ({
        callId: row.call_id,
        name: row.name,
        input: parse(row.input),
        metadata: parse(row.metadata),
        intent: parse<Intent>(row.intent),
        output: parse(row.output),
        finished: row.finished === 1,
      }));
  }

  /** Saves a bubble before it's shown. The message that shows it gets the same id. */
  say(step: number, said: Said): SavedBubble {
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO open_turn_bubbles (id, turn_id, step, said) VALUES (?, ?, ?, ?)`,
      id,
      this.id,
      step,
      json(said),
    );
    return { id, step, said };
  }

  bubbles(): SavedBubble[] {
    return this.sql
      .exec<{ id: string; step: number; said: string }>(
        `SELECT id, step, said FROM open_turn_bubbles WHERE turn_id = ? ORDER BY seq`,
        this.id,
      )
      .toArray()
      .map((row) => ({ id: row.id, step: row.step, said: JSON.parse(row.said) as Said }));
  }

  ledger(): LedgerState | null {
    return parse<LedgerState>(this.row?.ledger ?? null);
  }

  refs(): string[] {
    return parse<string[]>(this.row?.refs ?? null) ?? [];
  }

  /** Whether the model did anything the turn would lose by starting over. */
  get begun(): boolean {
    const row = this.row;
    // The first step can already have taken in a message sent after the turn started.
    const saved = parse<ModelMessage[]>(row?.messages ?? null) ?? [];
    return (row?.steps ?? 0) > 0 || saved.length > 0 || this.tools().length > 0 || this.bubbles().length > 0;
  }

  /** The conversation to carry on from: whole steps as they were, then what the cut-off step got done. */
  messages(): ModelMessage[] {
    const row = this.row;
    const saved = parse<ModelMessage[]>(row?.messages ?? null) ?? [];
    return [...saved, ...cutOffStep(this.tools(), this.bubbles(), row?.steps ?? 0)];
  }

  /** Steps `messages` covers, the cut-off one included. */
  get stepsTaken(): number {
    const { steps } = this;
    return steps + (cutOffStep(this.tools(), this.bubbles(), steps).length > 0 ? 1 : 0);
  }

  close() {
    this.sql.exec(`DELETE FROM open_turn_bubbles WHERE turn_id = ?`, this.id);
    this.sql.exec(`DELETE FROM open_turn_tools WHERE turn_id = ?`, this.id);
    this.sql.exec(`DELETE FROM open_turns WHERE id = ?`, this.id);
  }
}

/** Saves every call of `tools` as it starts, and its answer as it ends. */
export function journaled(tools: ToolSet, log: TurnLog, ledger: TurnLedger, refs: () => readonly string[]): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, entry]) => {
      const { execute } = entry;
      if (!execute) return [name, entry];
      return [
        name,
        {
          ...entry,
          execute: (input: unknown, options: ToolExecutionOptions<never>) => {
            const { toolCallId } = options;
            const run = async () => {
              log.start(toolCallId, name, input);
              try {
                const output: unknown = await execute(input as never, options);
                log.finished(toolCallId, output, ledger, refs());
                return output;
              } catch (error) {
                if (error instanceof Held) {
                  const output = { error: error.message };
                  log.finished(toolCallId, output, ledger, refs());
                  return output;
                }
                log.finished(toolCallId, { error: "That failed." }, ledger, refs());
                throw error;
              }
            };
            return log.track(toolCallId, run());
          },
        },
      ];
    }),
  ) as ToolSet;
}

export const CARRY_ON =
  "[You were cut off while replying, so this isn't from the user. They already have everything you wrote above. Continue from there with only what's still missing: no apology, no repeating. If nothing is missing, answer with a single short closing line.]";

/** The messages of a step a restart cut off, rebuilt from its saved calls and bubbles. */
export function cutOffStep(
  tools: readonly ToolRow[],
  bubbles: readonly SavedBubble[],
  savedSteps: number,
): ModelMessage[] {
  const text = bubbles
    .filter((bubble) => bubble.step > savedSteps)
    .flatMap((bubble) => (typeof bubble.said === "string" ? [bubble.said] : []))
    .join("\n---\n");
  if (!text && tools.length === 0) return [];
  const content: Exclude<AssistantContent, string> = [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...tools.map((tool) => ({
      type: "tool-call" as const,
      toolCallId: tool.callId,
      toolName: tool.name,
      input: tool.input ?? {},
      ...(tool.metadata ? { providerOptions: tool.metadata as never } : {}),
    })),
  ];
  const results: ToolContent = tools.map((tool) => ({
    type: "tool-result",
    toolCallId: tool.callId,
    toolName: tool.name,
    output: { type: "json", value: (tool.output ?? null) as never },
  }));
  return [
    { role: "assistant", content },
    results.length > 0 ? { role: "tool", content: results } : { role: "user", content: CARRY_ON },
  ];
}
