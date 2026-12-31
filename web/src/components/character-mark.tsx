import { useEffect, useRef } from "react";
import { type CharacterFace, drawFace } from "@/lib/character-faces";
import { cn } from "@/lib/utils";

export interface CharacterMarkProps {
  className?: string;
  /** What their screen shows. */
  face?: CharacterFace;
  /** Whether the screen moves. Off for avatars that repeat down a list. */
  live?: boolean;
  /** How loud they are right now, 0 to 1, for a talking face that follows a real voice. */
  voice?: () => number;
}

/* One clock moves every live screen on the page. */
const FRAME_MS = 90;
const screens = new Set<(seconds: number) => void>();
let clock: ReturnType<typeof setInterval> | undefined;

function onFrame(paint: (seconds: number) => void) {
  screens.add(paint);
  clock ??= setInterval(() => {
    if (document.hidden) return;
    const now = performance.now() / 1000;
    for (const screen of screens) screen(now);
  }, FRAME_MS);
  return () => {
    screens.delete(paint);
    if (screens.size > 0) return;
    clearInterval(clock);
    clock = undefined;
  };
}

function Screen({
  face,
  live,
  voice,
  color,
  cheek,
}: Required<Pick<CharacterMarkProps, "face" | "live">> &
  Pick<CharacterMarkProps, "voice"> & { color: string; cheek: string }) {
  const main = useRef<SVGPathElement>(null);
  const soft = useRef<SVGPathElement>(null);
  const still = drawFace(face);

  useEffect(() => {
    if (!live || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const since = performance.now() / 1000;
    return onFrame((now) => {
      const next = drawFace(face, now - since, voice?.());
      if (main.current?.getAttribute("d") !== next.main) main.current?.setAttribute("d", next.main);
      if (soft.current?.getAttribute("d") !== next.soft) soft.current?.setAttribute("d", next.soft);
    });
  }, [face, live, voice]);

  return (
    // The avatar's window onto the drawing grid, as in design/characters/characters.ts.
    <svg viewBox="-23 3 46 46" aria-hidden="true" className="absolute inset-0 size-full">
      <path ref={main} d={still.main} style={{ fill: color }} />
      <path ref={soft} d={still.soft} style={{ fill: cheek }} />
    </svg>
  );
}

/** A character's avatar: their picture, with a live face on the screen that is their head. */
export function CharacterMark({
  picture,
  color,
  cheek,
  className,
  face = "idle",
  live = true,
  voice,
}: CharacterMarkProps & { picture: string; color: string; cheek: string }) {
  return (
    <span aria-hidden="true" className={cn("relative block size-5 shrink-0 select-none", className)}>
      <img src={picture} alt="" draggable={false} className="absolute inset-0 size-full dark:character-edge" />
      <Screen key={`${face}-${live}`} face={face} live={live} voice={voice} color={color} cheek={cheek} />
    </span>
  );
}
