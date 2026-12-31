import { addDays, dayLabel, weekdayOf } from "./dates.ts";
import { callLines, TIBO_CALL_MAX_SECONDS, type TiboCallLine, type TiboMessage } from "./protocol.ts";

export interface ScriptLine {
  readonly id: number;
  readonly who: TiboCallLine["who"];
  text: string;
}

/** A moment in the call. `line` is what Tibo was in the middle of saying, `at` how much of it he had said. */
export interface ScriptMark {
  readonly afterId: number;
  readonly line: ScriptLine | null;
  readonly at: number;
}

export const CALL_START: ScriptMark = { afterId: 0, line: null, at: 0 };

/** A new sentence that arrives without a space, which happens when a tool ran in between. */
const joined = (text: string, delta: string) =>
  /\p{Ll}{2}[.!?…]$/u.test(text) && /^\p{Lu}/u.test(delta) ? `${text} ${delta}` : text + delta;

/** A user line heard this long after Tibo began to speak is them cutting in, not a late transcript. */
const CUT_IN_AFTER_MS = 1_500;

/**
 * What's being said on a call. What the user said is written out a little late, so a line of theirs that
 * comes while Tibo is already answering goes before his answer.
 */
export class CallScript {
  readonly #lines: ScriptLine[] = [];
  #nextId = 1;
  #tibo: ScriptLine | null = null;
  readonly #heard = new Map<string, ScriptLine>();
  /** The answer Tibo is in the middle of, and the lines it has so far. */
  #open: { readonly since: number; readonly lines: Set<ScriptLine> } | null = null;
  /** What Tibo was saying when a tool began. The model starts a new answer after it, mid-sentence. */
  #resume: ScriptLine | null = null;
  #early: { readonly line: ScriptLine; readonly at: number } | null = null;
  /** Whether the user's latest words are already written out. */
  fresh = false;

  get lines(): readonly TiboCallLine[] {
    return this.#lines.map(({ who, text }) => ({ who, text: text.trim() })).filter(({ text }) => text.length > 0);
  }

  /** What Tibo says until `turnDone` or `cut` is one line. The ids the model gives can change halfway through it. */
  say(delta: string, now: number): ScriptLine {
    this.#open ??= { since: now, lines: new Set() };
    if (!this.#tibo) {
      const line = this.#resume ?? { id: this.#nextId++, who: "tibo", text: "" };
      if (line !== this.#resume) this.#lines.push(line);
      else if (!/\s$/.test(line.text) && !/^[\s.,!?;:…'’]/.test(delta)) line.text += " ";
      this.#resume = null;
      this.#tibo = line;
    }
    this.#tibo.text = joined(this.#tibo.text, delta);
    this.#open.lines.add(this.#tibo);
    return this.#tibo;
  }

  /** `text` is all of what they said so far under this `item`. */
  hear(item: string, text: string, now: number): { line: ScriptLine; started: boolean } {
    this.fresh = true;
    if (!this.#heard.has(item)) this.#resume = null;
    const known = this.#heard.get(item);
    if (known) {
      known.text = text;
      return { line: known, started: false };
    }
    const line: ScriptLine = { id: this.#nextId++, who: "user", text };
    this.#heard.set(item, line);
    const answer = this.#open ? this.#lines.findIndex((one) => this.#open!.lines.has(one)) : -1;
    if (answer === -1) this.#lines.push(line);
    else {
      this.#lines.splice(answer, 0, line);
      this.#early = { line, at: now };
    }
    return { line, started: true };
  }

  /** The user cut in, so what they say comes after what Tibo had said. */
  cut() {
    if (this.#open && this.#early && this.#early.at - this.#open.since >= CUT_IN_AFTER_MS) {
      const { line } = this.#early;
      this.#lines.splice(this.#lines.indexOf(line), 1);
      this.#lines.push(line);
    } else this.fresh = false;
    this.#resume = null;
    this.#close();
  }

  /** Tibo began to use a tool, maybe halfway through a sentence. */
  toolStarted() {
    this.#resume = this.#tibo ?? this.#resume;
  }

  turnDone() {
    this.fresh = false;
    this.#close();
  }

  #close() {
    this.#open = null;
    this.#early = null;
    this.#tibo = null;
  }

  /** Remembers this moment, so a question can be told from what Tibo said before asking it. */
  mark(): ScriptMark {
    const line = this.#tibo ?? this.#resume;
    return { afterId: this.#nextId - 1, line, at: line?.text.length ?? 0 };
  }

  /** What Tibo said since `mark`, and what the user answered to it. Null until there are both. */
  answered(mark: ScriptMark): { readonly asked: string; readonly said: string } | null {
    const since = (line: ScriptLine) =>
      line === mark.line ? line.text.slice(mark.at) : line.id > mark.afterId ? line.text : "";
    const from = this.#lines.findIndex((line) => line.who === "tibo" && since(line).trim());
    if (from === -1) return null;
    const after = this.#lines.slice(from).map((line) => ({ who: line.who, text: since(line) }));
    const text = (who: ScriptLine["who"]) =>
      after
        .filter((line) => line.who === who)
        .map((line) => line.text.trim())
        .filter(Boolean)
        .join("\n");
    const said = text("user");
    return said ? { asked: text("tibo"), said } : null;
  }

  /** The user's own latest words, which a message to someone else may draw on. */
  words(count = 10): string {
    return this.lines
      .filter(({ who }) => who === "user")
      .slice(-count)
      .map(({ text }) => text)
      .join("\n");
  }
}

/** The days people say out loud, as the dates tools take. The live model gets them wrong when it has to work them out. */
export const spokenDates = (today: string) =>
  [
    `- yesterday: ${addDays(today, -1)}`,
    `- today, tonight: ${today} (${weekdayOf(today)})`,
    `- tomorrow: ${addDays(today, 1)} (${weekdayOf(addDays(today, 1))})`,
    ...[2, 3, 4, 5, 6, 7].map((days) => `- ${weekdayOf(addDays(today, days))}: ${addDays(today, days)}`),
  ].join("\n");

const NEW_DATES = ["date", "deadline"] as const;

/** A day that's already over in something Tibo is about to save, which is nearly always a slip. */
export const pastDate = (tool: string, input: unknown, today: string): string | null => {
  if (!/^(create|update)_/.test(tool) || typeof input !== "object" || input === null) return null;
  const dates = NEW_DATES.map((key) => (input as Record<string, unknown>)[key]);
  return dates.find((date): date is string => typeof date === "string" && date < today) ?? null;
};

export const pastDateAnswer = (date: string, today: string) => ({
  error: `Nothing was saved: ${date} is over (${dayLabel(date, today)}). Today is ${today} and tomorrow is ${addDays(today, 1)}. Call this again with the day they said. Only if they really meant a day in the past, use the same date again.`,
  code: "PastDate",
});

/** A username spelled out loud ("A R I T R A", "a-r-i-t-r-a"), put back together. */
export const joinSpelled = (to: string) =>
  /^@?[\p{L}\p{N}](?:[\s._,-]+[\p{L}\p{N}]){2,}[\s.]*$/u.test(to.trim())
    ? to.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase()
    : to;

/** Used only when the safety model can't be asked: whether a username was said, spelled out or not. */
export const namesPerson = (asked: string, username: string) => {
  const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return letters(asked).includes(letters(username));
};

/** Used only when the safety model can't be asked: anything that starts like a no isn't a yes. */
export const soundsLikeNo = (said: string) =>
  /^\W*(no|nope|nah|not|wait|wrong|don'?t|stop|cancel|different|other|who|what|which)\b/i.test(said);

const FREE_SECONDS = 10;

/** What a call costs, in messages: one for each minute started. One hung up at once is free. */
export const callMessages = (seconds: number) => (seconds < FREE_SECONDS ? 0 : Math.ceil(seconds / 60));

/** How long a call can last with this many messages left this month. */
export const callSeconds = (messagesLeft: number) => Math.min(TIBO_CALL_MAX_SECONDS, Math.max(0, messagesLeft) * 60);

export const callLength = (seconds: number) => {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
};

/** How much of a past call each turn reads word for word. Search and memory have all of it. */
const NOTE_MAX_CHARS = 4_000;

export const callNote = ({ body, call }: Pick<TiboMessage, "body" | "call">): string => {
  const head = `You two talked on a voice call for ${callLength(call?.seconds ?? 0)}.`;
  if (!body) return `${head} Nothing was said.`;
  const cut = body.length > NOTE_MAX_CHARS;
  const said = cut ? body.slice(body.indexOf("\n", body.length - NOTE_MAX_CHARS) + 1) : body;
  return `${head} What was said${cut ? " toward the end (search the conversation for the rest)" : ""}:\n${said}`;
};

/** A call as the messages it stands for, so memory can tell the user's words from Tibo's. */
export const spokenMessages = <T extends TiboMessage>(message: T): T[] => {
  const { call, receipts: _receipts, confirm: _confirm, ...rest } = message;
  return call ? callLines(message.body).map(({ who, text }) => ({ ...rest, role: who, body: text }) as T) : [message];
};
