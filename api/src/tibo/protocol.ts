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
  | { readonly type: "stop" };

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
  /** With a `clientId`, that message wasn't saved. */
  | { readonly type: "error"; readonly message: string; readonly bubble?: string; readonly clientId?: string };

export type TiboActivityKind =
  | "reply"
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
