import { TIBO_CALL_REJOIN_MS, type TiboCallEnd, type TiboCallEvent, type TiboCallLine } from "@dueboard/api/tibo";
import { CallAudio } from "./call-audio.ts";
import { microphoneProblem } from "./microphone.ts";
import type { TiboStore } from "./tibo-store.ts";

const PICK_UP_MS = 35_000;
/** How long "Call ended" stays before the screen closes itself. */
const GOODBYE_MS = 1_600;
const KEPT_LINES = 6;

export interface TiboCallState {
  readonly id: string;
  /** `asking` for the microphone, `ringing`, `live`, `waiting` for a dropped connection, or `ended`. */
  readonly phase: "asking" | "ringing" | "live" | "waiting" | "ended";
  /** When it was picked up, on this device's clock. */
  readonly since: number | null;
  readonly endedAt: number | null;
  readonly muted: boolean;
  readonly minimized: boolean;
  readonly talking: boolean;
  /** The last few things said, with the one being said now at the end. */
  readonly lines: readonly (TiboCallLine & { readonly id: number })[];
  /** What Tibo did on the call, oldest first. */
  readonly did: readonly string[];
  readonly end?: TiboCallEnd;
  /** What went wrong, when it didn't just end. */
  readonly problem?: string;
}

const CAPTION_MAX_CHARS = 56;

/**
 * The bit of a line that's being said now, like a film subtitle: a few words fill up, then make way for the next few.
 * `part` goes up each time that happens.
 */
export function caption(text: string): { readonly text: string; readonly part: number } {
  let part = 0;
  let shown = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const full = shown.length + word.length + 1 > CAPTION_MAX_CHARS;
    if (shown && (full || /[.!?…]$/.test(shown))) {
      part += 1;
      shown = word;
    } else shown = shown ? `${shown} ${word}` : word;
  }
  return { text: shown, part };
}

/** The parts of `CallAudio` a call uses, so tests can do without sound. */
export type CallSound = Pick<
  CallAudio,
  "open" | "ring" | "stopRinging" | "play" | "hush" | "level" | "close" | "muted" | "talking"
>;

export type TiboCalls = ReturnType<typeof createTiboCalls>;

/** The call with Tibo, if there is one. It lives next to the chat, so it goes on while the user moves around. */
export function createTiboCalls(
  store: TiboStore,
  createSound: (onTalking: (talking: boolean) => void) => CallSound = (onTalking) => new CallAudio(onTalking),
) {
  let state: TiboCallState | null = null;
  let sound: CallSound | null = null;
  let started = false;
  let leaving = false;
  let connected = store.getState().connected;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const set = (next: TiboCallState | null) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const patch = (change: Partial<TiboCallState>) => state && set({ ...state, ...change });
  const wait = (ms: number, then: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(then, ms);
  };

  const finish = (end: TiboCallEnd, problem?: string) => {
    if (!state || state.phase === "ended") return;
    clearTimeout(timer);
    sound?.close();
    sound = null;
    patch({
      phase: "ended",
      endedAt: Date.now(),
      talking: false,
      end,
      ...(problem ? { problem, minimized: false } : {}),
    });
    if (!problem) wait(GOODBYE_MS, () => set(null));
  };

  const hangUp = () => {
    if (!state || state.phase === "ended") return;
    if (started) store.sendCall({ type: "callEnd", callId: state.id });
    finish(leaving ? "tibo" : "you");
  };

  const begin = () => {
    if (!state || started || !connected || state.phase !== "ringing") return;
    started = true;
    store.sendCall({ type: "callStart", callId: state.id });
  };

  // The server's side of the call, and a connection that comes and goes.
  store.onCall((callId, event: TiboCallEvent) => {
    if (!state || state.id !== callId) return;
    if (event.kind === "ended") {
      if (state.phase !== "ended") finish(event.end, event.problem);
      else if (event.problem) {
        clearTimeout(timer);
        patch({ problem: event.problem, minimized: false });
      }
      return;
    }
    if (state.phase === "ended") return;
    switch (event.kind) {
      case "live":
        clearTimeout(timer);
        sound?.stopRinging();
        patch({ phase: "live", since: Date.now() - event.seconds * 1000 });
        return;
      case "waiting":
        sound?.hush();
        patch({ phase: "waiting" });
        return;
      case "said": {
        const { id, who, text } = event;
        patch({ lines: [...state.lines.filter((line) => line.id !== id), { id, who, text }].slice(-KEPT_LINES) });
        return;
      }
      case "cut":
        sound?.hush();
        return;
      case "did":
        patch({ did: [...state.did, event.text] });
        return;
      case "bye":
        leaving = true;
        if (!sound?.talking) wait(600, hangUp);
        return;
    }
  });
  store.onSound((piece) => {
    if (state?.phase === "live") sound?.play(piece);
  });
  store.subscribe(() => {
    const now = store.getState().connected;
    if (now === connected) return;
    connected = now;
    if (!state || state.phase === "ended") return;
    if (!started) return begin();
    if (now) store.sendCall({ type: "callResume", callId: state.id });
    else {
      sound?.hush();
      if (state.since !== null) patch({ phase: "waiting" });
      wait(TIBO_CALL_REJOIN_MS, () => finish("lost", "The connection was lost, so the call ended."));
    }
  });

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Calls Tibo, or goes back to the call that's on. Must run on a tap or key press, or no sound may play. */
    async start() {
      if (state && state.phase !== "ended") {
        patch({ minimized: false });
        return;
      }
      clearTimeout(timer);
      started = false;
      leaving = false;
      const id = crypto.randomUUID();
      set({
        id,
        phase: "asking",
        since: null,
        endedAt: null,
        muted: false,
        minimized: false,
        talking: false,
        lines: [],
        did: [],
      });
      let mine: CallSound;
      try {
        mine = createSound((talking) => {
          if (state?.id !== id || state.phase === "ended") return;
          patch({ talking });
          if (!talking && leaving) wait(400, hangUp);
        });
        sound = mine;
        await mine.open(
          (piece) => {
            if (state?.id === id && state.phase === "live") store.sendSound(piece);
          },
          () => {
            if (state?.id !== id) return;
            if (started) store.sendCall({ type: "callEnd", callId: id });
            finish("lost", "The microphone was disconnected, so the call ended.");
          },
        );
      } catch (error) {
        if (state?.id === id) finish("lost", microphoneProblem(error));
        return;
      }
      if (state?.id !== id || state.phase !== "asking") return;
      patch({ phase: "ringing" });
      mine.ring();
      wait(PICK_UP_MS, () => {
        if (started) store.sendCall({ type: "callEnd", callId: id });
        finish("lost", "Tibo couldn't pick up. Try again in a moment.");
      });
      begin();
    },
    hangUp,
    mute(muted: boolean) {
      if (!state || !sound) return;
      sound.muted = muted;
      patch({ muted });
    },
    minimize(minimized: boolean) {
      if (state?.phase === "ended") {
        // Nothing left to come back to.
        clearTimeout(timer);
        set(null);
        return;
      }
      patch({ minimized });
    },
    /** How loud Tibo is right now, 0 to 1. */
    level: () => sound?.level() ?? 0,
  };
}
