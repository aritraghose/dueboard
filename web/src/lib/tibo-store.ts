import {
  previewText,
  type TiboActivity,
  type TiboAttachment,
  type TiboCallEvent,
  type TiboClientFrame,
  type TiboMessage,
  type TiboQuote,
  type TiboServerFrame,
} from "@dueboard/api/tibo";

export interface PendingMessage {
  readonly clientId: string;
  readonly body: string;
  readonly createdAt: number;
  readonly replyTo?: TiboQuote;
  readonly attachments?: readonly TiboAttachment[];
  /** Tibo's side refused it, so it was never saved. */
  readonly failed?: boolean;
}

export interface EphemeralBubble {
  readonly id: string;
  readonly body: string;
  readonly createdAt: number;
}

export interface TiboThreadState {
  readonly connected: boolean;
  readonly loaded: boolean;
  readonly messages: readonly TiboMessage[];
  readonly pending: readonly PendingMessage[];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly typing: boolean;
  readonly awaitingReply: boolean;
  /** Stop was pressed, and Tibo is still winding down. */
  readonly stopping: boolean;
  readonly limitReached: boolean;
  readonly errorBubble: EphemeralBubble | null;
  readonly notice: string | null;
  readonly usage: { readonly remaining: number; readonly limit: number } | null;
  readonly unread: boolean;
  readonly activities: Readonly<Record<string, TiboActivity>>;
}

const LIVE_ACTIVITY_LIMIT = 400;

const initial: TiboThreadState = {
  connected: false,
  loaded: false,
  messages: [],
  pending: [],
  hasMore: false,
  loadingOlder: false,
  typing: false,
  awaitingReply: false,
  stopping: false,
  limitReached: false,
  errorBubble: null,
  notice: null,
  usage: null,
  unread: false,
  activities: {},
};

/** Whether Tibo is working on a reply that can still be stopped. */
export const canStop = ({ activities, connected, stopping }: TiboThreadState): boolean =>
  connected &&
  !stopping &&
  Object.values(activities).some((activity) => activity.kind === "reply" && activity.status === "running");

/** The open connection. Calls also send sound over it. */
export interface TiboSocket {
  readonly send: (data: string | ArrayBuffer) => void;
}

export type TiboStore = ReturnType<typeof createTiboStore>;

export function createTiboStore() {
  let state = initial;
  const listeners = new Set<() => void>();
  let socket: TiboSocket | null = null;
  let viewers = 0;
  let onCharged: (() => void) | undefined;
  let onChanged: ((keys: readonly string[]) => void) | undefined;
  let onRead: (() => void) | undefined;
  let onCall: ((callId: string, event: TiboCallEvent) => void) | undefined;
  let onSound: ((sound: ArrayBuffer) => void) | undefined;

  const set = (patch: Partial<TiboThreadState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const markRead = () => socket?.send(JSON.stringify({ type: "read" }));

  const deliver = ({ clientId, body, replyTo, attachments = [] }: PendingMessage) =>
    socket?.send(
      JSON.stringify({
        type: "send",
        text: body,
        clientId,
        ...(replyTo ? { replyTo: replyTo.id } : {}),
        ...(attachments.length > 0 ? { attachments: attachments.map((attachment) => attachment.id) } : {}),
      }),
    );

  const receive = (frame: TiboServerFrame) => {
    switch (frame.type) {
      case "history":
        set({
          loaded: true,
          stopping: false,
          messages: frame.messages,
          hasMore: frame.hasMore,
          loadingOlder: false,
          pending: state.pending.filter(
            (pending) => !frame.messages.some((message) => message.clientId === pending.clientId),
          ),
          unread: viewers === 0 && (frame.unread || state.unread),
          activities: {
            ...Object.fromEntries(
              Object.entries(state.activities).filter(([, activity]) => activity.status !== "running"),
            ),
            ...Object.fromEntries((frame.activity ?? []).map((activity) => [activity.id, activity])),
          },
        });
        if (viewers > 0 && frame.unread) markRead();
        // Whatever is still pending was lost with the last connection. A repeat isn't saved twice.
        for (const pending of state.pending) if (!pending.failed) deliver(pending);
        return;
      case "read":
        onRead?.();
        if (state.unread) set({ unread: false });
        return;
      case "older": {
        const known = new Set(state.messages.map((message) => message.id));
        set({
          messages: [...frame.messages.filter((message) => !known.has(message.id)), ...state.messages],
          hasMore: frame.hasMore,
          loadingOlder: false,
        });
        return;
      }
      case "typing":
        set({ typing: frame.on && !state.stopping });
        return;
      case "bubble": {
        const { message } = frame;
        const pending = state.pending.filter((pending) => pending.clientId !== message.clientId);
        if (state.messages.some((existing) => existing.id === message.id)) {
          if (pending.length !== state.pending.length) set({ pending });
          return;
        }
        set({
          messages: [...state.messages, message],
          pending,
          ...(message.role === "tibo" ? { errorBubble: null } : {}),
          ...(message.role === "tibo" && viewers === 0 ? { unread: true } : {}),
        });
        if (message.role === "tibo" && viewers > 0) markRead();
        return;
      }
      case "updated":
        set({
          messages: state.messages.map((message) => (message.id === frame.message.id ? frame.message : message)),
        });
        return;
      case "call":
        onCall?.(frame.callId, frame.event);
        return;
      case "changed":
        onChanged?.(frame.keys);
        return;
      case "activity": {
        let activities: Record<string, TiboActivity> = { ...state.activities, [frame.activity.id]: frame.activity };
        const ids = Object.keys(activities);
        if (ids.length > LIVE_ACTIVITY_LIMIT) {
          const finished = Object.values(activities)
            .filter((activity) => activity.status !== "running")
            .sort((a, b) => a.startedAt - b.startedAt);
          const drop = new Set(finished.slice(0, ids.length - LIVE_ACTIVITY_LIMIT).map((activity) => activity.id));
          activities = Object.fromEntries(Object.entries(activities).filter(([id]) => !drop.has(id)));
        }
        set({ activities });
        return;
      }
      case "reaction":
        set({
          messages: state.messages.map((message) => {
            if (message.id !== frame.messageId) return message;
            const { reaction: _old, ...rest } = message;
            return frame.emoji === null ? rest : { ...rest, reaction: frame.emoji };
          }),
        });
        return;
      case "seen": {
        const ids = new Set(frame.messageIds);
        set({
          messages: state.messages.map((message) => (ids.has(message.id) ? { ...message, seen: true } : message)),
        });
        return;
      }
      case "turnDone":
        set({ typing: false, awaitingReply: false, stopping: false });
        return;
      case "usage":
        onCharged?.();
        set({
          usage: { remaining: frame.remaining, limit: frame.limit },
          limitReached: frame.remaining <= 0,
        });
        return;
      case "limitReached":
        set({ limitReached: true, typing: false, awaitingReply: false });
        return;
      case "error":
        set(
          frame.bubble
            ? {
                typing: false,
                awaitingReply: false,
                errorBubble: { id: crypto.randomUUID(), body: frame.bubble, createdAt: Date.now() },
                ...(viewers === 0 ? { unread: true } : {}),
              }
            : {
                awaitingReply: false,
                notice: frame.message,
                pending: state.pending.map((pending) =>
                  pending.clientId === frame.clientId ? { ...pending, failed: true } : pending,
                ),
              },
        );
        return;
    }
  };

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    attach(next: TiboSocket | null) {
      socket = next;
      set({ connected: next !== null, ...(next === null ? { typing: false, loadingOlder: false } : {}) });
    },
    receiveRaw(data: unknown) {
      if (data instanceof ArrayBuffer) onSound?.(data);
      if (typeof data !== "string") return;
      try {
        const frame = JSON.parse(data) as TiboServerFrame;
        if (frame && typeof frame.type === "string") receive(frame);
      } catch {}
    },

    send(text: string, replyTo?: TiboMessage, attachments: readonly TiboAttachment[] = []): boolean {
      const body = text.trim();
      if ((!body && attachments.length === 0) || !socket) return false;
      const quote = replyTo ? { id: replyTo.id, role: replyTo.role, body: previewText(replyTo) } : undefined;
      const pending: PendingMessage = {
        clientId: crypto.randomUUID(),
        body,
        createdAt: Date.now(),
        ...(quote ? { replyTo: quote } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      deliver(pending);
      set({
        pending: [...state.pending, pending],
        awaitingReply: true,
        notice: null,
        errorBubble: null,
      });
      return true;
    },
    /** Sends a refused message again. */
    resend(clientId: string) {
      const refused = state.pending.find((pending) => pending.clientId === clientId);
      if (!refused || !socket) return;
      const { failed: _failed, ...pending } = refused;
      deliver(pending);
      set({
        pending: state.pending.map((existing) => (existing.clientId === clientId ? pending : existing)),
        awaitingReply: true,
        notice: null,
      });
    },
    /** Asks Tibo again for the reply that failed. */
    retry() {
      if (!socket) return;
      socket.send(JSON.stringify({ type: "retry" }));
      set({ awaitingReply: true, notice: null, errorBubble: null });
    },
    /** Stops the reply Tibo is working on. */
    stop() {
      if (!socket || state.stopping) return;
      socket.send(JSON.stringify({ type: "stop" }));
      set({ stopping: true, typing: false, awaitingReply: false });
    },
    clearAwaitingReply() {
      if (state.awaitingReply) set({ awaitingReply: false });
    },
    react(messageId: string, emoji: string | null) {
      socket?.send(JSON.stringify({ type: "react", messageId, emoji }));
    },
    confirm(actionId: string, approve: boolean) {
      if (!socket) return;
      socket.send(JSON.stringify({ type: "confirm", actionId, approve }));
      if (state.notice) set({ notice: null });
    },
    loadOlder() {
      const oldest = state.messages[0];
      if (!socket || !oldest || !state.hasMore || state.loadingOlder) return;
      socket.send(JSON.stringify({ type: "loadOlder", beforeId: oldest.id }));
      set({ loadingOlder: true });
    },
    sendCall(frame: Extract<TiboClientFrame, { type: `call${string}` }>) {
      socket?.send(JSON.stringify(frame));
    },
    sendSound(sound: ArrayBuffer) {
      socket?.send(sound);
    },
    onCall(listener: typeof onCall) {
      onCall = listener;
    },
    onSound(listener: typeof onSound) {
      onSound = listener;
    },
    onCharged(listener: (() => void) | undefined) {
      onCharged = listener;
    },
    onChanged(listener: ((keys: readonly string[]) => void) | undefined) {
      onChanged = listener;
    },
    onRead(listener: (() => void) | undefined) {
      onRead = listener;
    },
    syncUsage(remaining: number, limit: number) {
      if (state.usage) return;
      set({ usage: { remaining, limit }, limitReached: remaining <= 0 });
    },
    view() {
      viewers += 1;
      onRead?.();
      if (state.unread) {
        set({ unread: false });
        markRead();
      }
      return () => {
        viewers -= 1;
      };
    },
  };
}
