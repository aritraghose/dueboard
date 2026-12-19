import { useEffect, useRef } from "react";

const IDLE_AFTER_MS = 3 * 60_000;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "scroll", "touchstart"] as const;

/**
 * Polls on `intervalMs` while the tab is visible and the user has been active
 * within the last few minutes. Pauses when hidden or idle so background tabs
 * don't keep the database awake, and catches up immediately on return.
 */
export function useIdlePoll(onPoll: () => void, intervalMs: number) {
  const callback = useRef(onPoll);
  callback.current = onPoll;

  useEffect(() => {
    let lastPoll = Date.now();
    let lastActivity = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const poll = () => {
      lastPoll = Date.now();
      callback.current();
    };

    const schedule = () => {
      clear();
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastActivity >= IDLE_AFTER_MS) return;
      const wait = Math.max(0, intervalMs - (now - lastPoll));
      timer = setTimeout(() => {
        timer = undefined;
        if (document.visibilityState !== "visible") return;
        if (Date.now() - lastActivity >= IDLE_AFTER_MS) return;
        poll();
        schedule();
      }, wait);
    };

    const wake = () => {
      const now = Date.now();
      lastActivity = now;
      if (document.visibilityState !== "visible") return;
      if (timer === undefined) {
        if (now - lastPoll >= intervalMs) poll();
        schedule();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") return clear();
      wake();
    };

    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, wake, { passive: true });
    return () => {
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, wake);
    };
  }, [intervalMs]);
}
