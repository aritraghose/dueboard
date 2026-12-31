import { createContext, useContext, useSyncExternalStore } from "react";
import { useCharacterFace } from "@/hooks/use-character-face";
import { useTiboUnreadNotification } from "@/hooks/use-notifications";
import type { CharacterFace } from "@/lib/character-faces";
import type { TiboCallState, TiboCalls } from "@/lib/tibo-call";
import { tiboFace } from "@/lib/tibo-face";
import { canStop, type TiboStore, type TiboThreadState } from "@/lib/tibo-store";

export type TiboState = {
  open: boolean;
  setOpen: (open: boolean) => void;
  store: TiboStore;
  calls: TiboCalls;
};

export const TiboContext = createContext<TiboState | undefined>(undefined);

export function useTibo(): TiboState {
  const context = useContext(TiboContext);
  if (!context) throw new Error("useTibo must be used within a TiboProvider");
  return context;
}

export function useTiboThread(): TiboThreadState {
  const { store } = useTibo();
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

/** The call with Tibo, if there is one. */
export function useTiboCall(): TiboCallState | null {
  const { calls } = useTibo();
  return useSyncExternalStore(calls.subscribe, calls.getState, () => null);
}

export function useTiboUnread(): boolean {
  const { open, store } = useTibo();
  const localUnread = useSyncExternalStore(
    store.subscribe,
    () => store.getState().unread,
    () => false,
  );
  const serverUnread = useTiboUnreadNotification();
  return !open && (localUnread || serverUnread);
}

/** What Tibo's screen shows right now, following the step he is on. */
export function useTiboFace(): CharacterFace {
  const { store } = useTibo();
  const face = useSyncExternalStore<CharacterFace>(
    store.subscribe,
    () => tiboFace(store.getState()),
    () => "idle",
  );
  const replying = useSyncExternalStore(
    store.subscribe,
    () => store.getState().typing || canStop(store.getState()),
    () => false,
  );
  const endedWell = useSyncExternalStore(
    store.subscribe,
    () => store.getState().connected && !store.getState().stopping && !store.getState().errorBubble,
    () => false,
  );
  return useCharacterFace(face, replying, endedWell);
}
