import { toast } from "sonner";
import { setTopBarHidden } from "../hooks/use-top-bar-hidden.ts";
import {
  DEMO_READY_EVENT,
  DEMO_SCENE_PARAM,
  DEMO_SCENES,
  type DemoController,
  type DemoState,
  demoMounted,
  restartDemoApp,
} from "../lib/demo.ts";
import type { AppRouter } from "../router.tsx";
import { resetBackend } from "./backend.ts";
import { resetBrowserState } from "./install.ts";
import { setRepliesPaused } from "./pause.ts";
import { SCENES } from "./scenes.ts";
import { createCursor, createStage, Stopped } from "./stage.ts";

/** Plays the scenes, and lets the page around the demo play, pause and reset them. */
export function startDirector(router: AppRouter) {
  const frame = window.frameElement;
  if (!frame) return;

  const asked = new URLSearchParams(window.location.search).get(DEMO_SCENE_PARAM);
  const scene = DEMO_SCENES.find((id) => id === asked) ?? "day";
  let state: DemoState = { scene, playing: false, touched: false, ended: false, progress: 0 };
  let onScreen = true;
  let take = 0;
  let running = false;
  const listeners = new Set<() => void>();
  const cursor = createCursor();

  /** Once the visitor has taken over, replies always arrive. */
  const holdReplies = () => setRepliesPaused(!state.touched && !(state.playing && onScreen));

  const set = (patch: Partial<DemoState>) => {
    state = { ...state, ...patch };
    holdReplies();
    for (const listener of listeners) listener();
  };

  /** Playing time only: it stands still while paused, off screen, or in a background tab. */
  const clockFor = (mine: number) => {
    let played = 0;
    const length = SCENES[state.scene].seconds * 1000;
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        let left = ms;
        let last = performance.now();
        const tick = (now: number) => {
          if (mine !== take) return reject(new Stopped());
          const step = state.playing && onScreen ? Math.min(100, Math.max(0, now - last)) : 0;
          last = now;
          left -= step;
          const before = Math.floor(played / 250);
          played += step;
          if (Math.floor(played / 250) !== before) set({ progress: Math.min(0.98, played / length) });
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    return { wait };
  };

  const stop = () => {
    take += 1;
    running = false;
    cursor.hide();
  };

  const perform = async () => {
    if (running) return;
    running = true;
    const mine = ++take;
    try {
      await SCENES[state.scene].play(createStage(clockFor(mine), cursor));
    } catch (error) {
      if (error instanceof Stopped) return;
      console.error(error);
    }
    if (mine !== take) return;
    stop();
    set({ progress: 1, ended: true });
  };

  const rewind = async () => {
    stop();
    const mine = take;
    const { to, storage } = SCENES[state.scene];
    toast.dismiss();
    resetBackend();
    resetBrowserState();
    setTopBarHidden(false);
    for (const [key, value] of Object.entries(storage ?? {})) window.localStorage.setItem(key, value);
    set({ touched: false, ended: false, progress: 0 });
    await router.navigate({ href: to, replace: true });
    if (mine !== take) return;
    restartDemoApp();
    window.scrollTo(0, 0);
    if (state.playing) void perform();
  };

  const controller: DemoController = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play: () => {
      if (state.playing) return;
      set({ playing: true });
      if (state.touched || state.ended) void rewind();
      else void perform();
    },
    pause: () => set({ playing: false }),
    reset: () => void rewind(),
    load: (scene) => {
      set({ scene });
      void rewind();
    },
    setOnScreen: (next) => {
      onScreen = next;
      holdReplies();
    },
  };

  const takeOver = (event: Event) => {
    if (!event.isTrusted) return;
    stop();
    if (state.playing || !state.touched) set({ playing: false, touched: true });
  };
  window.addEventListener("pointerdown", takeOver, { capture: true });
  window.addEventListener("keydown", takeOver, { capture: true });

  void demoMounted.then(() => {
    frame.dispatchEvent(new CustomEvent(DEMO_READY_EVENT, { detail: controller }));
  });
}
