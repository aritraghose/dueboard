import { useId } from "react";
import { cn } from "@/lib/utils";

/* Tibo, the astronaut boy: a 16x16 pixel sprite, one path per color. */
const SPRITE: readonly { color: string; d: string; idle?: string }[] = [
  {
    color: "var(--tibo-outline)",
    d: "M5 0h6v1h-6zM3 1h2v1h-2zM11 1h2v1h-2zM2 2h1v1h-1zM13 2h1v1h-1zM1 3h1v1h-1zM14 3h1v1h-1zM1 4h1v1h-1zM14 4h1v1h-1zM0 5h1v1h-1zM15 5h1v1h-1zM0 6h1v1h-1zM15 6h1v1h-1zM0 7h1v1h-1zM15 7h1v1h-1zM0 8h1v1h-1zM15 8h1v1h-1zM1 9h1v1h-1zM14 9h1v1h-1zM1 10h1v1h-1zM14 10h1v1h-1zM1 11h2v1h-2zM13 11h2v1h-2zM0 12h1v1h-1zM15 12h1v1h-1zM0 13h1v1h-1zM15 13h1v1h-1zM1 14h2v1h-2zM5 14h6v1h-6zM13 14h2v1h-2zM3 15h2v1h-2zM11 15h2v1h-2z",
  },
  {
    color: "var(--tibo-skin)",
    d: "M4 6h1v1h-1zM7 6h2v1h-2zM11 6h1v1h-1zM3 7h1v1h-1zM5 7h6v1h-6zM12 7h1v1h-1zM3 8h1v1h-1zM5 8h1v1h-1zM7 8h2v1h-2zM10 8h1v1h-1zM12 8h1v1h-1zM4 9h3v1h-3zM9 9h3v1h-3zM4 10h8v1h-8z",
  },
  {
    color: "var(--tibo-eye)",
    d: "M4 8h1v1h-1zM11 8h1v1h-1z",
  },
  {
    // Closed eyes: skin over the top half, seen while the top half below blinks out.
    color: "var(--tibo-skin)",
    d: "M4 7h1v1h-1zM11 7h1v1h-1z",
  },
  {
    color: "var(--tibo-eye)",
    d: "M4 7h1v1h-1zM11 7h1v1h-1z",
    idle: "animate-tibo-blink",
  },
  {
    color: "var(--tibo-mouth)",
    d: "M6 8h1v1h-1zM9 8h1v1h-1zM7 9h2v1h-2z",
  },
  {
    color: "var(--tibo-blush)",
    d: "M3 9h1v1h-1zM12 9h1v1h-1z",
  },
  {
    color: "var(--tibo-suit)",
    d: "M5 1h6v1h-6zM3 2h10v1h-10zM2 3h2v1h-2zM12 3h2v1h-2zM2 4h1v1h-1zM13 4h1v1h-1zM1 5h2v1h-2zM1 6h2v1h-2zM1 7h2v1h-2zM1 8h2v1h-2zM2 9h1v1h-1zM2 10h2v1h-2zM3 11h10v1h-10zM3 12h3v1h-3zM10 12h3v1h-3zM1 13h2v1h-2zM4 13h2v1h-2zM10 13h2v1h-2zM13 13h2v1h-2z",
  },
  {
    color: "var(--tibo-suit-shade)",
    d: "M13 5h2v1h-2zM13 6h2v1h-2zM13 7h2v1h-2zM13 8h2v1h-2zM13 9h1v1h-1zM12 10h2v1h-2zM6 12h1v1h-1zM9 12h1v1h-1zM6 13h4v1h-4zM3 14h2v1h-2zM11 14h2v1h-2z",
  },
  {
    color: "var(--tibo-suit-trim)",
    d: "M1 12h2v1h-2zM13 12h2v1h-2zM3 13h1v1h-1zM12 13h1v1h-1z",
  },
  {
    color: "var(--tibo-light-red)",
    d: "M7 12h1v1h-1z",
    idle: "animate-tibo-light",
  },
  {
    color: "var(--tibo-light-green)",
    d: "M8 12h1v1h-1z",
    idle: "animate-tibo-light [animation-delay:-1.05s]",
  },
  {
    color: "var(--tibo-glass)",
    d: "M4 3h8v1h-8zM3 4h1v1h-1zM12 4h1v1h-1z",
  },
  {
    color: "var(--tibo-hair)",
    d: "M5 4h7v1h-7zM3 5h6v1h-6zM11 5h2v1h-2zM3 6h1v1h-1zM5 6h2v1h-2zM9 6h2v1h-2zM12 6h1v1h-1z",
  },
  {
    color: "var(--tibo-hair-shade)",
    d: "M9 5h2v1h-2z",
  },
  {
    color: "var(--tibo-glint)",
    d: "M4 4h1v1h-1z",
  },
];

/** `idle` keeps Tibo bobbing and blinking; each new `spin` value sends him through one somersault. */
export function TiboMark({ className, spin = 0, idle = true }: { className?: string; spin?: number; idle?: boolean }) {
  const clip = useId();
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true" className={cn("size-5 shrink-0", className)}>
      <clipPath id={clip}>
        <circle cx="9" cy="9" r="9" />
      </clipPath>
      <circle cx="9" cy="9" r="9" className="fill-tibo-disc" />
      <g clipPath={`url(#${clip})`} shapeRendering="crispEdges">
        <g key={spin} className={cn("origin-center transform-view", spin > 0 && "animate-tibo-spin")}>
          <g className={cn(idle && "animate-tibo-bob")}>
            <g transform="translate(1 1)">
              {SPRITE.map((part, index) => (
                <path key={index} d={part.d} style={{ fill: part.color }} className={idle ? part.idle : undefined} />
              ))}
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}
