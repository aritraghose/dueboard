import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { useSyncExternalStore } from "react";

/**
 * The landing page shows the app itself, not a picture of it: the same routes and components, served under
 * `/demo` and answered in the browser from sample data (`src/demo`). Nothing there reads or writes an account.
 */
export const DEMO_BASE = "/demo";

/** Opens the demo with the sidebar expanded. */
export const DEMO_MENU_PARAM = "menu";

export const isDemoPath = (pathname: string) => pathname === DEMO_BASE || pathname.startsWith(`${DEMO_BASE}/`);

const loadedAsDemo = typeof window !== "undefined" && isDemoPath(window.location.pathname);
const loadedWithMenu =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has(DEMO_MENU_PARAM);

export const isDemo = createIsomorphicFn()
  .server(() => isDemoPath(new URL(getRequest().url).pathname))
  .client(() => loadedAsDemo);

export const demoMenuOpen = createIsomorphicFn()
  .server(() => new URL(getRequest().url).searchParams.has(DEMO_MENU_PARAM))
  .client(() => loadedWithMenu);

export const DEMO_USER = {
  id: "demo-rhys",
  name: "Rhys Sullivan",
  email: "rhys@example.com",
  image: null,
  username: "rhys",
} as const;

export const DEMO_SCENES = [
  "day",
  "plan",
  "live",
  "tibo",
  "relays",
  "ask",
  "notes-sessions",
  "diary",
  "profile",
] as const;
export type DemoScene = (typeof DEMO_SCENES)[number];

export interface DemoState {
  readonly scene: DemoScene;
  readonly playing: boolean;
  /** The visitor took over, so playing again starts from the beginning. */
  readonly touched: boolean;
  readonly ended: boolean;
  /** How far the script has come, from 0 to 1. */
  readonly progress: number;
}

/** What the page around the demo can do with it. */
export interface DemoController {
  readonly getState: () => DemoState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly play: () => void;
  readonly pause: () => void;
  readonly reset: () => void;
  readonly load: (scene: DemoScene) => void;
  /** Holds the script while nobody can see it, without counting as a pause. */
  readonly setOnScreen: (onScreen: boolean) => void;
}

export const DEMO_SCENE_PARAM = "scene";

/** Sent to the `<iframe>` element, carrying its `DemoController`, when the demo inside is ready. */
export const DEMO_READY_EVENT = "dueboard-demo-ready";

let run = 0;
const listeners = new Set<() => void>();

/** Remounts the app, so a reset demo starts with no leftover state. */
export const restartDemoApp = () => {
  run += 1;
  for (const listener of listeners) listener();
};

let mounted: () => void;
/** Settles once the app has hydrated and can be used. */
export const demoMounted = new Promise<void>((resolve) => {
  mounted = resolve;
});

export const useDemoRun = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      mounted();
      return () => listeners.delete(listener);
    },
    () => run,
    () => 0,
  );
