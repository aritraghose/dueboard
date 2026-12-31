/// <reference types="@cloudflare/workers-types" />

import type {
  Experimental_RealtimeModelV4ServerEvent as ServerEvent,
  Experimental_RealtimeModelV4ToolDefinition as ToolDefinition,
} from "@ai-sdk/provider";
import type { Connection } from "agents";
import { asSchema, type ToolSet } from "ai";
import type { TurnLedger } from "./actions.ts";
import type { Activity } from "./activity.ts";
import { toolLabel } from "./activity-rules.ts";
import { CallScript, type ScriptMark } from "./call-rules.ts";
import type { TurnLog } from "./journal.ts";
import { fromBase64, type LiveEnv, LiveSession } from "./live.ts";
import {
  TIBO_CALL_FRAME_MAX_BYTES,
  TIBO_CALL_REJOIN_MS,
  TIBO_VOICE_RATE,
  type TiboCallEnd,
  type TiboCallEvent,
  type TiboCallLine,
  type TiboServerFrame,
} from "./protocol.ts";

const TICK_MS = 1_000;
const SAVE_EVERY_TICKS = 5;
/** Sound stops this long before the model is told the microphone paused. */
const MIC_PAUSE_MS = 1_000;
const KEEP_ALIVE_MS = 30_000;
const NUDGE_AFTER_MS = 2 * 60_000;
const QUIET_AFTER_MS = 3 * 60_000;
const WARN_BEFORE_MS = 60_000;
/** Time for the goodbye to finish playing, if the caller's app doesn't hang up by itself. */
const GOODBYE_MS = 12_000;
const MAX_RECONNECTS = 4;
const BYTES_PER_SECOND = TIBO_VOICE_RATE * 2;
/** The sound taken in may run ahead of real time by this much, for a connection that catches up. */
const AHEAD_BYTES = BYTES_PER_SECOND * 5;

/** What a call needs, gathered while it rings. */
export interface CallSetup {
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly ledger: TurnLedger;
  readonly log: TurnLog;
  readonly act: Activity;
  readonly maxSeconds: number;
}

/** What's kept in the journal during a call, to save its card after a restart. */
export interface CallPayload {
  readonly startedAt: number;
  readonly savedAt: number;
  readonly lines: readonly TiboCallLine[];
}

export interface CallHooks {
  readonly env: LiveEnv;
  readonly userId: string;
  readonly prepare: (call: Call) => Promise<CallSetup>;
  /** Saves the call once it's over, when it was picked up at all. */
  readonly save: (setup: CallSetup, ended: CallPayload & { readonly end: TiboCallEnd }) => Promise<void>;
  readonly changed: (keys: readonly string[]) => void;
}

/** Why a call couldn't start, in words for the caller. */
export class CallRefused extends Error {
  constructor(
    message: string,
    readonly end: TiboCallEnd = "lost",
  ) {
    super(message);
  }
}

/** One voice call: the caller's app on one side, the live model on the other. */
export class Call {
  readonly script = new CallScript();
  readonly done: Promise<void>;
  #finished!: () => void;
  #setup: CallSetup | null = null;
  #live: LiveSession | null = null;
  #definitions: ToolDefinition[] = [];
  #handle: string | null = null;
  #reconnects = 0;
  #startedAt: number | null = null;
  #lostAt: number | null = null;
  #end: TiboCallEnd | null = null;
  #leaving = false;
  #ticker: ReturnType<typeof setInterval> | undefined;
  #ticks = 0;
  #dirty = false;
  #heardBytes = 0;
  #lastSoundAt = 0;
  #micOpen = false;
  #lastUserAt = 0;
  #nudged = false;
  #warned = false;
  #told = 0;
  readonly #cancelled = new Set<string>();

  constructor(
    readonly id: string,
    private connection: Connection | null,
    private readonly hooks: CallHooks,
  ) {
    this.done = new Promise((resolve) => {
      this.#finished = resolve;
    });
  }

  get over() {
    return this.#end !== null;
  }

  isWith(connection: Connection) {
    return this.connection?.id === connection.id;
  }

  /** Whether the caller's app dropped off and may still come back. */
  get waiting() {
    return this.connection === null;
  }

  async start() {
    try {
      const setup = await this.hooks.prepare(this);
      this.#setup = setup;
      if (this.over) return;
      this.#definitions = await Promise.all(
        Object.entries(setup.tools).map(async ([name, tool]) => ({
          type: "function" as const,
          name,
          description: typeof tool.description === "string" ? tool.description : "",
          parameters: await asSchema(tool.inputSchema).jsonSchema,
        })),
      );
      await this.#connect();
      if (this.over) return;
      this.#startedAt = Date.now();
      this.#lastUserAt = Date.now();
      this.#keep();
      this.#ticker = setInterval(() => this.#tick(), TICK_MS);
      this.#tell({ kind: "live", seconds: 0 });
      this.#live?.note(
        "the call just connected and they can hear you. Pick up like a friend would, in one short line, then listen.",
      );
    } catch (error) {
      const refused = error instanceof CallRefused ? error : null;
      if (!refused) console.error("Starting a call failed", error);
      this.finish(refused?.end ?? "lost", refused?.message ?? "Tibo couldn't pick up. Try again in a moment.");
    } finally {
      // Whatever ended it while it was still ringing left the tidying up to here.
      if (this.over) await this.#close();
    }
  }

  async #connect() {
    const setup = this.#setup!;
    const resumed = this.#handle !== null;
    const soFar = resumed ? [] : this.script.lines;
    let session: LiveSession | null = null;
    session = await LiveSession.open(this.hooks.env, {
      userId: this.hooks.userId,
      instructions:
        soFar.length > 0
          ? `${setup.instructions}\n\n## This call so far\n${soFar.map(({ who, text }) => `${who === "user" ? "Them" : "You"}: ${text}`).join("\n")}`
          : setup.instructions,
      tools: this.#definitions,
      handle: this.#handle,
      onEvent: (event) => this.#hear(event),
      onClose: (reason) => {
        if (this.#live === session) void this.#reconnect(reason);
      },
    });
    if (this.over) session.close();
    else this.#live = session;
  }

  async #reconnect(reason: string) {
    this.#live = null;
    if (this.over || this.#leaving) return;
    console.warn("The live model dropped a call", reason);
    this.script.turnDone();
    this.#tell({ kind: "waiting" });
    while (!this.over && this.#reconnects < MAX_RECONNECTS) {
      this.#reconnects += 1;
      try {
        const carriesOn = this.#handle !== null;
        await this.#connect();
        if (this.over) return;
        this.#tell({ kind: "live", seconds: this.seconds });
        if (!carriesOn) this.note("the line dropped for a moment and is back. Carry on where you two were.");
        return;
      } catch (error) {
        console.error("Getting a call back failed", error);
        // The old session may be what can't be opened any more.
        this.#handle = null;
        await new Promise((resolve) => setTimeout(resolve, 500 * this.#reconnects));
      }
    }
    this.finish("lost");
  }

  get seconds() {
    return this.#startedAt === null ? 0 : Math.round((Date.now() - this.#startedAt) / 1000);
  }

  /** Tells Tibo something the user didn't say. */
  note(text: string) {
    this.#live?.note(text);
  }

  did(text: string) {
    this.#tell({ kind: "did", text });
  }

  #tell(event: TiboCallEvent) {
    this.#send(JSON.stringify({ type: "call", callId: this.id, event } satisfies TiboServerFrame));
  }

  #send(data: string | Uint8Array) {
    try {
      this.connection?.send(data);
    } catch {
      // The connection is closing. `left` takes it from there.
    }
  }

  // ─── The caller's side ────────────────────────────────────────────────────────────────────────

  sound(data: ArrayBuffer | ArrayBufferView) {
    if (this.#startedAt === null || this.over || this.#leaving) return;
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0 || bytes.byteLength > TIBO_CALL_FRAME_MAX_BYTES) return;
    const now = Date.now();
    if (this.#heardBytes + bytes.byteLength > ((now - this.#startedAt) / 1000) * BYTES_PER_SECOND + AHEAD_BYTES) return;
    this.#heardBytes += bytes.byteLength;
    this.#lastSoundAt = now;
    this.#micOpen = true;
    this.#live?.audio(bytes);
  }

  /** The caller's app dropped off. It has a while to come back. */
  left() {
    this.connection = null;
    this.#lostAt = Date.now();
    if (this.#startedAt === null) this.finish("lost");
  }

  rejoin(connection: Connection) {
    this.connection = connection;
    this.#lostAt = null;
    if (this.#startedAt !== null)
      this.#tell(this.#live ? { kind: "live", seconds: this.seconds } : { kind: "waiting" });
  }

  // ─── The model's side ─────────────────────────────────────────────────────────────────────────

  #hear(event: ServerEvent) {
    if (this.over) return;
    const now = Date.now();
    if (event.type === "audio-delta") {
      this.#send(fromBase64(event.delta));
    } else if (event.type === "audio-transcript-delta") {
      const { id, text } = this.script.say(event.delta, now);
      this.#dirty = true;
      this.#tell({ kind: "said", id, who: "tibo", text: text.trim() });
    } else if (event.type === "input-transcription-completed") {
      const { line, started } = this.script.hear(event.itemId, event.transcript, now);
      if (started && this.#setup) {
        // Each thing they say gets what a message in the chat would.
        this.#setup.ledger.toolCalls = 0;
        this.#setup.ledger.mutations = 0;
      }
      this.#lastUserAt = now;
      this.#nudged = false;
      this.#dirty = true;
      this.#tell({ kind: "said", id: line.id, who: "user", text: line.text.trim() });
    } else if (event.type === "speech-started") {
      this.script.cut();
      this.#lastUserAt = now;
      this.#tell({ kind: "cut" });
    } else if (event.type === "response-done") {
      this.script.turnDone();
    } else if (event.type === "function-call-arguments-done") {
      this.script.toolStarted();
      void this.#run(event.callId, event.name, event.arguments);
    } else if (event.type === "custom") {
      const raw = event.raw as {
        sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
        toolCallCancellation?: { ids?: string[] };
      };
      const { newHandle, resumable } = raw.sessionResumptionUpdate ?? {};
      if (resumable && newHandle) this.#handle = newHandle;
      for (const id of raw.toolCallCancellation?.ids ?? []) this.#cancelled.add(id);
    } else if (event.type === "error") {
      console.error("The live model reported an error", event);
    }
  }

  async #run(callId: string, name: string, args: string) {
    const { tools, ledger, act } = this.#setup!;
    if (name === "end_call") return this.#goodbye();
    const tool = tools[name];
    const step = act.step("tool", toolLabel(name));
    let output: unknown;
    try {
      if (!tool?.execute) output = { error: "There's no such tool." };
      else {
        const { validate } = asSchema(tool.inputSchema);
        const checked = validate
          ? await validate(JSON.parse(args))
          : { success: true as const, value: JSON.parse(args) };
        output = checked.success
          ? await tool.execute(checked.value as never, {
              toolCallId: callId,
              messages: [],
              context: undefined as never,
            })
          : { error: `Those details don't fit: ${checked.error.message.slice(0, 300)}` };
      }
    } catch (error) {
      console.error("A tool failed on a call", name, error);
      output = { error: "That failed. Say so, and offer to try again." };
    }
    // Tools can run side by side, so each receipt is told once, by whichever finishes first.
    const made = ledger.receipts.slice(this.#told).map((receipt) => receipt.text);
    this.#told = ledger.receipts.length;
    const failed = typeof output === "object" && output !== null && "error" in output;
    step.end(failed ? "failed" : "done", made.join("; ") || undefined);
    for (const text of made) this.did(text);
    if (made.length > 0) this.hooks.changed([...ledger.changed]);
    if (this.over) return;
    if (this.#cancelled.delete(callId)) {
      // They talked over it, and the model won't take its answer any more.
      if (made.length > 0) this.note(`what you started before they spoke did go through: ${made.join("; ")}.`);
      else if (name === "relay_message") {
        this.note("the message has NOT been sent, because they spoke first. Listen to them, and carry on from there.");
      }
      return;
    }
    // There's no receipt to look at on a call, so Tibo hears exactly what was saved and can put a slip right.
    const saved = made.length > 0 && !failed && typeof output === "object" ? { ...output, saved: made } : output;
    this.#live?.answer(callId, name, saved);
  }

  /** Whether the user spoke over this tool call, so what it was for may have changed. */
  spokeOver(callId: string) {
    return this.#cancelled.has(callId);
  }

  /** Waits a moment for what the user just said to be written out, which can come after the tool call. */
  async heard() {
    await until(() => this.script.fresh, 1_500);
  }

  answered(mark: ScriptMark) {
    return until(() => this.script.answered(mark), 2_500);
  }

  // ─── Ending ───────────────────────────────────────────────────────────────────────────────────

  #goodbye() {
    if (this.#leaving) return;
    this.#leaving = true;
    this.#tell({ kind: "bye" });
    setTimeout(() => this.finish("tibo"), GOODBYE_MS);
  }

  #tick() {
    if (this.over || this.#startedAt === null) return;
    const now = Date.now();
    this.#ticks += 1;
    if (this.#dirty && this.#ticks % SAVE_EVERY_TICKS === 0) this.#keep();
    if (this.#lostAt !== null && now - this.#lostAt > TIBO_CALL_REJOIN_MS) return this.finish("lost");
    if (this.#leaving) return;
    const left = this.#startedAt + this.#setup!.maxSeconds * 1000 - now;
    if (left <= 0) return this.finish(this.#setup!.maxSeconds % (30 * 60) === 0 ? "time" : "limit");
    if (left <= WARN_BEFORE_MS && !this.#warned) {
      this.#warned = true;
      this.note("this call has to end in about a minute. Tell them, and wrap up.");
    }
    if (now - this.#lastUserAt > QUIET_AFTER_MS) return this.finish("quiet");
    if (now - this.#lastUserAt > NUDGE_AFTER_MS && !this.#nudged) {
      this.#nudged = true;
      this.note("they've been quiet for two minutes. Ask in a few words if they're still there.");
    }
    if (this.#micOpen && now - this.#lastSoundAt > MIC_PAUSE_MS) {
      this.#micOpen = false;
      this.#live?.audioPaused();
    }
    if (this.#live && this.#live.quietMs > KEEP_ALIVE_MS) this.#live.audio(new Uint8Array(BYTES_PER_SECOND / 10));
  }

  #payload(): CallPayload {
    return { startedAt: this.#startedAt!, savedAt: Date.now(), lines: this.script.lines };
  }

  #keep() {
    this.#dirty = false;
    this.#setup!.log.keep(this.#payload());
  }

  /** Ends the call, once. */
  finish(end: TiboCallEnd, problem?: string) {
    if (this.over) return;
    this.#end = this.#leaving && end === "you" ? "tibo" : end;
    clearInterval(this.#ticker);
    this.#live?.close();
    if (this.#startedAt === null) this.#tell({ kind: "ended", end: this.#end, ...(problem ? { problem } : {}) });
    else void this.#close();
  }

  #closed = false;
  async #close() {
    if (this.#closed) return;
    this.#closed = true;
    const setup = this.#setup;
    try {
      if (setup && this.#startedAt !== null) {
        const ended = this.#payload();
        await setup.log.idle(true);
        await this.hooks.save(setup, { ...ended, end: this.#end! });
        this.#tell({ kind: "ended", end: this.#end! });
      } else if (setup) {
        setup.act.end("skipped", "It didn't connect");
        setup.log.close();
      }
    } catch (error) {
      console.error("Saving a call failed", error);
      this.#tell({ kind: "ended", end: this.#end!, problem: "The call ended, but saving it hit a problem." });
    } finally {
      this.#finished();
    }
  }
}

/** The first truthy answer of `check`, or its last one when time runs out. */
async function until<T>(check: () => T, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let value = check();
  while (!value && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    value = check();
  }
  return value;
}
