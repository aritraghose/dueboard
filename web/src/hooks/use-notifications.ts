import type { NotificationItem } from "@dueboard/api/rpc";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Reactivity from "effect/reactivity/Reactivity";
import { useCallback, useContext, useEffect, useRef } from "react";
import { ApiClient } from "../rpc-client.ts";
import { useIdlePoll } from "./use-idle-poll.ts";
import { useRun } from "./use-tasks.ts";

const UNSEEN_KEY = "notifications:unseen";
const LIST_KEY = "notifications:list";
const ALL_NOTIFICATIONS = [UNSEEN_KEY, LIST_KEY];
const LIST_KEYS = [LIST_KEY, "social"];
const UNSEEN_KEYS = [UNSEEN_KEY, "social"];
const POLL_MS = 90_000;

const listAtom = ApiClient.query("ListNotifications", undefined, { reactivityKeys: LIST_KEYS });
const unseenAtom = ApiClient.query("GetUnseenNotifications", undefined, { reactivityKeys: UNSEEN_KEYS });
const suppressedTiboUnreadAtom = Atom.make<unknown>(null).pipe(Atom.keepAlive);

export function useNotifications() {
  const run = useRun();
  const result = useAtomValue(listAtom);
  const unseen = useUnseenNotifications();
  const last = useRef<readonly NotificationItem[] | undefined>(undefined);
  if (AsyncResult.isSuccess(result)) last.current = result.value;

  const prevUnseen = useRef(unseen);
  useEffect(() => {
    if (unseen > prevUnseen.current) void run(Reactivity.invalidate([LIST_KEY]));
    prevUnseen.current = unseen;
  }, [unseen, run]);

  const reload = useCallback(() => void run(Reactivity.invalidate(ALL_NOTIFICATIONS)), [run]);
  return {
    items: last.current,
    failed: !last.current && AsyncResult.isFailure(result),
    reload,
  };
}

export function useUnseenNotifications(): number {
  const result = useAtomValue(unseenAtom);
  const last = useRef(0);
  if (AsyncResult.isSuccess(result)) last.current = result.value.count;
  return last.current;
}

export function useTiboUnreadNotification(): boolean {
  const result = useAtomValue(unseenAtom);
  const suppressed = useAtomValue(suppressedTiboUnreadAtom);
  const last = useRef(false);
  if (result === suppressed) {
    last.current = false;
    return false;
  }
  if (AsyncResult.isSuccess(result) && !result.waiting) last.current = result.value.tiboUnread;
  return last.current;
}

export function useSuppressTiboUnread(): () => void {
  const registry = useContext(RegistryContext);
  return useCallback(() => {
    registry.set(suppressedTiboUnreadAtom, registry.get(unseenAtom));
  }, [registry]);
}

export function useMarkNotificationsSeen() {
  const run = useRun();
  return useCallback(
    () =>
      run(
        ApiClient.use((client) => client("MarkNotificationsSeen", undefined)).pipe(
          Reactivity.mutation(ALL_NOTIFICATIONS),
        ),
      ),
    [run],
  );
}

export function NotificationsSync() {
  const run = useRun();
  const poll = useCallback(() => void run(Reactivity.invalidate([UNSEEN_KEY])), [run]);
  useIdlePoll(poll, POLL_MS);
  return null;
}
