import type { ComponentType } from "react";
import type { CharacterMarkProps } from "@/components/character-mark";
import { TiboMark } from "@/components/tibo-mark";
import { TometoMark } from "@/components/tometo-mark";
import { cn } from "@/lib/utils";

const MARK: Record<"tibo" | "tometo", ComponentType<CharacterMarkProps>> = { tibo: TiboMark, tometo: TometoMark };

/* A pixel checkbox and its tick, on an 8x7 grid. */
const BOX = "M1 0h5v1h-5zM0 1h1v5h-1zM6 1h1v5h-1zM1 6h5v1h-5z";
const TICK = "M5 1h2v1h-2zM4 2h2v1h-2zM1 3h2v1h-2zM3 3h2v1h-2zM2 4h2v1h-2z";

/** Fills a pane while it loads: its character hops as they check things off a tiny list. */
export function CharacterLoading({
  character,
  label,
  className,
}: {
  character: keyof typeof MARK;
  label: string;
  className?: string;
}) {
  const Mark = MARK[character];
  return (
    <div
      role="status"
      className={cn("flex h-full flex-1 animate-skeleton flex-col items-center justify-center p-6", className)}
    >
      <Mark face="searching" className="size-12 animate-loading-hop" />
      <svg viewBox="0 0 28 7" aria-hidden="true" shapeRendering="crispEdges" className="mt-3 h-3.5 w-14">
        {[0, 10, 20].map((x, box) => (
          <g key={x} transform={`translate(${x} 0)`}>
            <path d={BOX} className="fill-muted-foreground/50" />
            <path d={TICK} className="animate-loading-tick fill-primary" style={{ animationDelay: `${box * 400}ms` }} />
          </g>
        ))}
      </svg>
      <p className="mt-3 text-sm text-muted-foreground">{label}</p>
    </div>
  );
}
