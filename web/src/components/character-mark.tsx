import { type CSSProperties, useId } from "react";
import { cn } from "@/lib/utils";

/** A 16x16 pixel character: one path per color. `idle` is the part's own animation. */
export type Sprite = readonly { color: string; d: string; idle?: string }[];

export interface CharacterMarkProps {
  className?: string;
  /** Keeps the character bobbing and blinking. */
  idle?: boolean;
  /** Puts a thought bubble beside their head while they work on a reply. */
  thinking?: boolean;
  thoughtSide?: "left" | "right";
}

/* The thought bubble, on the same pixel grid, just outside the disc. */
const THOUGHT = {
  cloud: "M20 -5h7v1h-7zM19 -4h9v1h-9zM19 -3h9v1h-9zM19 -2h9v1h-9zM20 -1h7v1h-7z",
  cloudOutline:
    "M20 -6h3v1h-3zM24 -6h3v1h-3zM19 -5h1v1h-1zM23 -5h1v1h-1zM27 -5h1v1h-1zM18 -4h1v1h-1zM28 -4h1v1h-1zM18 -3h1v1h-1zM28 -3h1v1h-1zM18 -2h1v1h-1zM28 -2h1v1h-1zM19 -1h1v1h-1zM23 -1h1v1h-1zM27 -1h1v1h-1zM20 0h3v1h-3zM24 0h3v1h-3z",
  puffOutline: "M17 -1h1v3h-1zM16 0h3v1h-3zM15 2h1v1h-1z",
  puff: "M17 0h1v1h-1z",
};

function Thought() {
  const outline = { fill: "var(--character-outline)" };
  const paper = { fill: "var(--tibo-thought)" };
  return (
    <g shapeRendering="crispEdges">
      <path d={THOUGHT.puffOutline} style={outline} />
      <path d={THOUGHT.puff} style={paper} />
      <g className="animate-tibo-thought">
        <path d={THOUGHT.cloud} style={paper} />
        <path d={THOUGHT.cloudOutline} style={outline} />
        {[21, 23, 25].map((x, dot) => (
          <rect
            key={x}
            x={x}
            y={-3}
            width={1}
            height={1}
            style={{ ...outline, animationDelay: `${dot * 200}ms` }}
            className="animate-tibo-thought-dot"
          />
        ))}
      </g>
    </g>
  );
}

/** A character's avatar: their sprite on a colored disc. */
export function CharacterMark({
  sprite,
  disc,
  outline,
  className,
  idle = true,
  thinking = false,
  thoughtSide = "right",
}: CharacterMarkProps & { sprite: Sprite; disc: string; outline: string }) {
  const clip = useId();
  return (
    <svg
      viewBox="0 0 18 18"
      aria-hidden="true"
      className={cn("size-5 shrink-0 overflow-visible", className)}
      style={{ "--character-outline": outline } as CSSProperties}
    >
      <clipPath id={clip}>
        <circle cx="9" cy="9" r="9" />
      </clipPath>
      <circle cx="9" cy="9" r="9" style={{ fill: disc }} />
      <g clipPath={`url(#${clip})`} shapeRendering="crispEdges">
        <g className={cn(idle && "animate-tibo-bob")}>
          <g transform="translate(1 1)">
            {sprite.map((part, index) => (
              <path key={index} d={part.d} style={{ fill: part.color }} className={idle ? part.idle : undefined} />
            ))}
          </g>
        </g>
      </g>
      {thinking && (
        <g transform={thoughtSide === "left" ? "translate(18 0) scale(-1 1)" : undefined}>
          <Thought />
        </g>
      )}
    </svg>
  );
}
