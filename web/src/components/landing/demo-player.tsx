import { PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  DEMO_BASE,
  DEMO_MENU_PARAM,
  DEMO_READY_EVENT,
  DEMO_SCENE_PARAM,
  type DemoController,
  type DemoScene,
  type DemoState,
} from "@/lib/demo";
import { cn } from "@/lib/utils";

/** Below this the frame is as wide as the page and the app shows its phone layout. */
const PHONE_BELOW = 700;

const noSubscription = () => () => {};

export interface Demo {
  readonly scene: DemoScene;
  readonly state: DemoState | null;
  readonly controller: DemoController | null;
  readonly setController: (controller: DemoController | null) => void;
}

/** One running copy of the app, playing `scene`. */
export function useDemo(scene: DemoScene, onEnded: (controller: DemoController) => void): Demo {
  const [controller, setController] = useState<DemoController | null>(null);
  const reduced = useReducedMotion();
  const state = useSyncExternalStore(
    controller?.subscribe ?? noSubscription,
    () => controller?.getState() ?? null,
    () => null,
  );

  const started = useRef<DemoController | null>(null);
  useEffect(() => {
    if (!controller || started.current === controller) return;
    started.current = controller;
    if (!reduced) controller.play();
  }, [controller, reduced]);

  useEffect(() => {
    if (controller && controller.getState().scene !== scene) controller.load(scene);
  }, [controller, scene]);

  const ended = useRef(onEnded);
  ended.current = onEnded;
  const isOver = Boolean(state?.ended && state.playing && state.scene === scene);
  useEffect(() => {
    if (isOver && controller) ended.current(controller);
  }, [isOver, controller]);

  return { scene, state, controller, setController };
}

export function DemoFrame({
  demo: { controller, setController },
  scene,
  title,
  minWidth,
  menu = false,
  className,
}: {
  demo: Demo;
  /** The scene it opens on. Later ones are loaded through the controller. */
  scene: DemoScene;
  title: string;
  /** The app is never laid out narrower than this, only drawn smaller. */
  minWidth: number;
  menu?: boolean;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [near, setNear] = useState(false);
  const [shown, setShown] = useState(false);
  const [src] = useState(
    () =>
      `${DEMO_BASE}/now?${new URLSearchParams({ [DEMO_SCENE_PARAM]: scene, ...(menu ? { [DEMO_MENU_PARAM]: "1" } : {}) })}`,
  );

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const resize = new ResizeObserver(() => setSize({ width: node.clientWidth, height: node.clientHeight }));
    resize.observe(node);
    const approach = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setNear(true);
      },
      { rootMargin: "500px 0px" },
    );
    approach.observe(node);
    return () => {
      resize.disconnect();
      approach.disconnect();
    };
  }, []);

  useEffect(() => {
    const node = box.current;
    if (!node || !controller) return;
    const observer = new IntersectionObserver(([entry]) => controller.setOnScreen(entry?.isIntersecting ?? false), {
      threshold: 0.3,
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [controller]);

  const frame = useCallback(
    (node: HTMLIFrameElement | null) => {
      if (!node) return;
      const onReady = (event: Event) => {
        setController((event as CustomEvent<DemoController>).detail);
        setShown(true);
      };
      node.addEventListener(DEMO_READY_EVENT, onReady);
      return () => {
        node.removeEventListener(DEMO_READY_EVENT, onReady);
        setController(null);
      };
    },
    [setController],
  );

  const width = size ? (size.width < PHONE_BELOW ? size.width : Math.max(size.width, minWidth)) : 0;
  const scale = size && width ? size.width / width : 1;

  return (
    <div
      className={cn(
        "rounded-2xl border border-foreground/10 bg-background p-px shadow-(--card-shadow) ring-4 ring-foreground/4",
        className,
      )}
    >
      <div ref={box} className="size-full overflow-hidden rounded-[calc(var(--radius-2xl)-1px)]">
        {near && size && (
          <iframe
            ref={frame}
            src={src}
            title={title}
            className={cn("origin-top-left border-0 transition-opacity duration-300", !shown && "opacity-0")}
            style={{ width, height: size.height / scale, transform: scale === 1 ? undefined : `scale(${scale})` }}
          />
        )}
      </div>
    </div>
  );
}

export function DemoControls({ demo: { controller, state }, className }: { demo: Demo; className?: string }) {
  const playing = state?.playing ?? false;
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Button
        variant="outline"
        size="sm"
        className="rounded-full bg-card/85"
        disabled={!controller}
        onClick={() => (playing ? controller?.pause() : controller?.play())}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
        {playing ? "Pause" : "Play"}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="rounded-full text-muted-foreground"
        disabled={!controller}
        onClick={() => controller?.reset()}
      >
        <RotateCcwIcon />
        Reset
      </Button>
      <p aria-live="polite" className="ml-1 min-w-0 text-sm text-pretty text-muted-foreground max-sm:text-xs">
        {state?.touched
          ? "It's yours now. Play starts the demo over."
          : "This is the real app. Click anything to try it."}
      </p>
    </div>
  );
}
