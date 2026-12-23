import { createContext, useContext, useSyncExternalStore } from "react";
import { useTiboUnreadNotification } from "@/hooks/use-notifications";
import type { TiboStore, TiboThreadState } from "@/lib/tibo-store";

export type TiboState = {
  open: boolean;
  setOpen: (open: boolean) => void;
  store: TiboStore;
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

/** Whether Tibo is working on a reply right now. */
export function useTiboReplying(): boolean {
  const { store } = useTibo();
  return useSyncExternalStore(
    store.subscribe,
    () => store.getState().typing,
    () => false,
  );
}
