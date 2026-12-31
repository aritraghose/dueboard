export type TiboRole = "user" | "tibo" | "system_event";

export interface TiboMessage {
  readonly id: string;
  readonly turnId: string;
  readonly role: TiboRole;
  readonly body: string;
  readonly createdAt: number;
  readonly clientId?: string;
  readonly reaction?: string;
  readonly seen?: boolean;
  readonly replyTo?: TiboQuote;
  readonly receipts?: readonly TiboReceipt[];
  readonly confirm?: TiboConfirm;
  readonly relay?: TiboRelayCard;
  readonly attachments?: readonly TiboAttachment[];
  /** The safety check flagged it: its text and files never go back to the model. */
  readonly flagged?: boolean;
  /** Tibo's reply to it failed or never started. The user can ask for it again. */
  readonly unanswered?: boolean;
  /** A voice call that ended. The body is what was said, one line per turn: read it with `callLines`. */
  readonly call?: TiboCall;
}

export type TiboAttachmentKind = "image" | "pdf" | "text" | "document" | "voice" | "other";

export interface TiboAttachment {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
  readonly kind: TiboAttachmentKind;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  /** What a voice note says. The message's body has it too, for the model, memory and search. */
  readonly transcript?: string;
}

type Sent = { readonly body: string; readonly attachments?: readonly TiboAttachment[] };

/** What the user typed: a message's body without the words of its voice notes, which end it. */
export const typedBody = ({ body, attachments = [] }: Sent): string => {
  const said = attachments.flatMap(({ transcript }) => transcript ?? []).join("\n\n");
  return said && body.endsWith(said) ? body.slice(0, -said.length).trimEnd() : body;
};

export const fileNames = (attachments: readonly TiboAttachment[] = []) =>
  attachments.map(({ name, kind }) => (kind === "voice" ? "🎤 Voice note" : `📎 ${name}`)).join(", ");

/** A message in one line, as the app shows it. */
export const previewText = (message: Sent) => typedBody(message) || fileNames(message.attachments);

export type TiboUpload =
  | { readonly ok: true; readonly attachment: TiboAttachment }
  | {
      readonly ok: false;
      readonly error: "too_large" | "empty" | "limited" | "storage_full" | "daily_limit" | "failed";
    };

export const TIBO_FILES_PATH = "files";
export const TIBO_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const TIBO_MAX_ATTACHMENTS = 4;
export const TIBO_FILE_NAME_MAX_LENGTH = 120;

// A voice note is always a WAV file of 16-bit mono sound at this rate, which every browser plays and
// Gemini hears. Its size alone says how long it is.
export const TIBO_VOICE_HEADER = "x-voice-note";
export const TIBO_VOICE_RATE = 16_000;
export const TIBO_VOICE_WAV_HEADER_BYTES = 44;
/** Keeps a voice note under `TIBO_FILE_MAX_BYTES`. */
export const TIBO_VOICE_MAX_SECONDS = 5 * 60;
export const voiceSeconds = (size: number) => Math.max(size - TIBO_VOICE_WAV_HEADER_BYTES, 0) / (TIBO_VOICE_RATE * 2);
export const voiceTime = (seconds: number) => {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

// ─── Voice calls ────────────────────────────────────────────────────────────────────────────────
// The sound goes both ways as binary frames of 16-bit mono sound: the caller's at `TIBO_VOICE_RATE`,
// Tibo's at `TIBO_CALL_RATE`. Everything else about a call is in the `call…` frames.

export const TIBO_CALL_RATE = 24_000;
export const TIBO_CALL_MAX_SECONDS = 30 * 60;
/** How long a call waits for a caller whose connection dropped. */
export const TIBO_CALL_REJOIN_MS = 20_000;
/** The most sound one frame carries: a second of it. */
export const TIBO_CALL_FRAME_MAX_BYTES = TIBO_VOICE_RATE * 2;

/** Who or what ended a call: `you` hung up, `tibo` did, or it ran out of time, messages, talk or connection. */
export type TiboCallEnd = "you" | "tibo" | "time" | "limit" | "quiet" | "lost";

export interface TiboCall {
  readonly startedAt: number;
  readonly seconds: number;
  readonly end: TiboCallEnd;
}

export interface TiboCallLine {
  readonly who: "user" | "tibo";
  readonly text: string;
}

const CALL_SPEAKER = { user: "User", tibo: "Tibo" } as const;

export const callBody = (lines: readonly TiboCallLine[]) =>
  lines.map(({ who, text }) => `${CALL_SPEAKER[who]}: ${text.replace(/\s+/g, " ").trim()}`).join("\n");

export const callLines = (body: string): TiboCallLine[] =>
  body.split("\n").flatMap((line): TiboCallLine[] => {
    const said = /^(User|Tibo): (.*)$/.exec(line);
    return said ? [{ who: said[1] === "User" ? "user" : "tibo", text: said[2]! }] : [];
  });

export type TiboCallEvent =
  /** Tibo picked up, or the call goes on after a gap. `seconds` is how long it has lasted. */
  | { readonly kind: "live"; readonly seconds: number }
  /** The line to the model dropped and is being opened again. */
  | { readonly kind: "waiting" }
  /** A line of the call so far. The same `id` comes again as the line grows. */
  | { readonly kind: "said"; readonly id: number; readonly who: TiboCallLine["who"]; readonly text: string }
  /** The caller cut in: whatever of Tibo's voice hasn't played yet is dropped. */
  | { readonly kind: "cut" }
  | { readonly kind: "did"; readonly text: string }
  /** Tibo said goodbye. The caller hangs up once that has played. */
  | { readonly kind: "bye" }
  /** The call is over, or never started. `problem` says what went wrong, in words for the caller. */
  | { readonly kind: "ended"; readonly end: TiboCallEnd; readonly problem?: string };

export const tiboFileUrl = (id: string, download = false) =>
  `/agents/${TIBO_AGENT}/me/${TIBO_FILES_PATH}/${encodeURIComponent(id)}${download ? "?download=1" : ""}`;

export type TiboRelayStatus = "pending" | "delivered" | "answered" | "declined" | "expired" | "cancelled";

export interface TiboRelayCard {
  readonly id: string;
  readonly direction: "in" | "out";
  readonly person: { readonly username: string; readonly name: string };
  readonly message: string;
  readonly status: TiboRelayStatus;
  readonly answer?: string;
  readonly expiresAt: number;
}

export type TiboItemKind = "task" | "habit" | "goal" | "note" | "session" | "tag";

export interface TiboItemRef {
  readonly kind: TiboItemKind;
  readonly id: string;
  readonly title?: string;
}

export interface TiboReceipt {
  readonly text: string;
  readonly verb?: string;
  readonly item?: TiboItemRef;
  readonly failed?: boolean;
  /** Why it failed. `text` ends with it too. */
  readonly reason?: string;
}

export interface TiboHeldItem {
  readonly text: string;
  readonly item?: TiboItemRef;
}

export interface TiboConfirm {
  readonly actionId: string;
  readonly items: readonly (TiboHeldItem | string)[];
  readonly status: TiboConfirmStatus;
}

export const heldItem = (item: TiboHeldItem | string): TiboHeldItem =>
  typeof item === "string" ? { text: item } : item;

export type TiboConfirmStatus = "pending" | "confirmed" | "cancelled" | "expired";

export interface TiboQuote {
  readonly id: string;
  readonly role: TiboRole;
  readonly body: string;
  /** What the app shows instead of `body`, which has a voice note's words. */
  readonly shown?: string;
}

export type TiboClientFrame =
  | {
      readonly type: "send";
      readonly text: string;
      readonly clientId: string;
      readonly replyTo?: string;
      readonly attachments?: readonly string[];
    }
  | { readonly type: "loadOlder"; readonly beforeId: string }
  | { readonly type: "react"; readonly messageId: string; readonly emoji: string | null }
  | { readonly type: "confirm"; readonly actionId: string; readonly approve: boolean }
  | { readonly type: "read" }
  /** Answer the messages still marked unanswered. */
  | { readonly type: "retry" }
  /** Stop the reply Tibo is working on. What he already did stays done. */
  | { readonly type: "stop" }
  | { readonly type: "callStart"; readonly callId: string }
  /** Takes the call back up on a new connection. */
  | { readonly type: "callResume"; readonly callId: string }
  | { readonly type: "callEnd"; readonly callId: string };

export type TiboServerFrame =
  | {
      readonly type: "history";
      readonly messages: readonly TiboMessage[];
      readonly hasMore: boolean;
      readonly unread: boolean;
      readonly activity?: readonly TiboActivity[];
    }
  | { readonly type: "read" }
  | { readonly type: "older"; readonly messages: readonly TiboMessage[]; readonly hasMore: boolean }
  | { readonly type: "typing"; readonly on: boolean }
  | { readonly type: "bubble"; readonly message: TiboMessage }
  | { readonly type: "reaction"; readonly messageId: string; readonly emoji: string | null }
  | { readonly type: "updated"; readonly message: TiboMessage }
  | { readonly type: "changed"; readonly keys: readonly string[] }
  | { readonly type: "seen"; readonly messageIds: readonly string[] }
  | { readonly type: "turnDone"; readonly turnId: string }
  | { readonly type: "activity"; readonly activity: TiboActivity }
  | { readonly type: "usage"; readonly remaining: number; readonly limit: number }
  | { readonly type: "limitReached"; readonly limit: number }
  /** Only to the connection that is on the call. */
  | { readonly type: "call"; readonly callId: string; readonly event: TiboCallEvent }
  /** With a `clientId`, that message wasn't saved. */
  | { readonly type: "error"; readonly message: string; readonly bubble?: string; readonly clientId?: string };

export type TiboActivityKind =
  | "reply"
  | "call"
  | "check_in"
  | "reminder"
  | "relay"
  | "confirm"
  | "memory"
  | "file"
  | "reading"
  | "context"
  | "thinking"
  | "tool"
  | "writing"
  | "step";

export type TiboActivityStatus = "running" | "done" | "failed" | "skipped";

export interface TiboActivity {
  readonly id: string;
  readonly parentId?: string;
  readonly kind: TiboActivityKind;
  readonly label: string;
  readonly detail?: string;
  readonly status: TiboActivityStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface TiboActivityThread extends TiboActivity {
  readonly steps: readonly TiboActivity[];
}

export function currentActivity(running: readonly TiboActivity[]): TiboActivity | null {
  const live = running.filter((activity) => activity.status === "running");
  const newest = (list: readonly TiboActivity[]) =>
    list.reduce<TiboActivity | null>((best, next) => (!best || next.startedAt >= best.startedAt ? next : best), null);
  return newest(live.filter((activity) => activity.parentId !== undefined)) ?? newest(live);
}

export const TIBO_ACTIVITY_PATH = "activity";
export const TIBO_ACTIVITY_PAGE = 30;

export interface TiboSentFile extends TiboAttachment {
  readonly messageId: string;
  readonly sentAt: number;
}

export const TIBO_MEDIA_LIMIT = 500;

export const TIBO_AGENT = "tibo-agent";
export const TIBO_HISTORY_PAGE = 50;
export const TIBO_OLDER_PAGE = 50;
export const TIBO_MAX_BUBBLES = 5;
export const TIBO_QUICK_REACTIONS = ["❤️", "😂", "👍", "😮", "😢", "🙏"] as const;
export const TIBO_CONFIRM_TTL_MS = 30 * 60 * 1000;
export const TIBO_QUOTE_LENGTH = 280;
export const TIBO_LOW_USAGE = 30;

export const TIBO_MEMORY_KINDS = ["fact", "preference", "person", "event", "plan"] as const;
export type TiboMemoryKind = (typeof TIBO_MEMORY_KINDS)[number];

export const TIBO_MEMORY_SOURCES = ["auto", "explicit", "user_edit"] as const;
export type TiboMemorySource = (typeof TIBO_MEMORY_SOURCES)[number];

export const TIBO_MEMORY_MIN_LENGTH = 3;
export const TIBO_MEMORY_MAX_LENGTH = 300;

export interface TiboMemory {
  readonly id: string;
  readonly text: string;
  readonly kind: TiboMemoryKind;
  readonly source: TiboMemorySource;
  readonly eventDate: string | null;
  readonly expiresAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TiboMemoryPatch {
  readonly text?: string;
  readonly kind?: TiboMemoryKind;
  readonly eventDate?: string | null;
}

export const TIBO_MEMORIES_PATH = "memories";
export const TIBO_MEMORIES_LIMIT = 500;
