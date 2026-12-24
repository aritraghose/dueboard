import { CharacterMark, type CharacterMarkProps, type Sprite } from "@/components/character-mark";

/* Tometo, who answers on Ask pages: a 16x16 pixel sprite, one path per color (design/characters/tometo.svg). */
const SPRITE: Sprite = [
  {
    color: "var(--tometo-outline)",
    d: "M7 0h2v1h-2zM2 1h5v1h-5zM9 1h5v1h-5zM1 2h1v1h-1zM14 2h1v1h-1zM0 3h1v1h-1zM15 3h1v1h-1zM0 4h1v1h-1zM15 4h1v1h-1zM0 5h1v1h-1zM15 5h1v1h-1zM0 6h1v1h-1zM15 6h1v1h-1zM0 7h1v1h-1zM15 7h1v1h-1zM0 8h1v1h-1zM15 8h1v1h-1zM0 9h1v1h-1zM10 9h1v1h-1zM13 9h1v1h-1zM15 9h1v1h-1zM0 10h1v1h-1zM10 10h1v1h-1zM13 10h1v1h-1zM15 10h1v1h-1zM0 11h1v1h-1zM10 11h1v1h-1zM13 11h1v1h-1zM15 11h1v1h-1zM0 12h1v1h-1zM10 12h1v1h-1zM13 12h1v1h-1zM15 12h1v1h-1zM1 13h1v1h-1zM13 13h2v1h-2zM1 14h1v1h-1zM10 14h1v1h-1zM13 14h2v1h-2zM2 15h12v1h-12z",
  },
  {
    color: "var(--tometo-skin)",
    d: "M8 6h4v1h-4zM3 7h1v1h-1zM5 7h6v1h-6zM12 7h1v1h-1zM3 8h1v1h-1zM5 8h6v1h-6zM12 8h1v1h-1zM4 9h2v1h-2zM3 10h4v1h-4zM9 10h1v1h-1zM6 11h4v1h-4zM10 13h3v1h-3z",
  },
  {
    color: "var(--tometo-mouth)",
    d: "M6 9h1v1h-1zM9 9h1v1h-1zM7 10h2v1h-2z",
  },
  {
    color: "var(--tometo-blush)",
    d: "M3 9h1v1h-1z",
  },
  {
    color: "var(--tometo-hair)",
    d: "M2 2h3v1h-3zM11 2h3v1h-3zM1 3h2v1h-2zM6 3h1v1h-1zM9 3h1v1h-1zM12 3h3v1h-3zM1 4h1v1h-1zM4 4h10v1h-10zM1 5h1v1h-1zM3 5h11v1h-11zM1 6h7v1h-7zM12 6h2v1h-2zM1 7h2v1h-2zM13 7h1v1h-1zM1 8h2v1h-2zM13 8h1v1h-1zM1 9h2v1h-2zM1 10h2v1h-2zM1 11h2v1h-2zM1 12h1v1h-1zM14 12h1v1h-1z",
  },
  {
    color: "var(--tometo-hair-shade)",
    d: "M14 4h1v1h-1zM14 5h1v1h-1zM14 6h1v1h-1zM14 7h1v1h-1zM14 8h1v1h-1zM14 9h1v1h-1zM14 10h1v1h-1zM14 11h1v1h-1z",
  },
  {
    color: "var(--tometo-hair-light)",
    d: "M3 3h1v1h-1zM2 4h2v1h-2zM2 5h1v1h-1z",
  },
  {
    color: "var(--tometo-leaf)",
    d: "M7 1h2v1h-2zM5 2h6v1h-6zM4 3h2v1h-2zM10 3h2v1h-2z",
  },
  {
    color: "var(--tometo-leaf-shade)",
    d: "M7 3h2v1h-2z",
  },
  {
    color: "var(--tometo-eye)",
    d: "M4 8h1v1h-1zM11 8h1v1h-1z",
  },
  {
    // Closed eyes: skin over the top half, seen while the top half below blinks out.
    color: "var(--tometo-skin)",
    d: "M4 7h1v1h-1zM11 7h1v1h-1z",
  },
  {
    color: "var(--tometo-eye)",
    d: "M4 7h1v1h-1zM11 7h1v1h-1z",
    idle: "animate-tibo-blink",
  },
  {
    color: "var(--tometo-shirt)",
    d: "M7 9h2v1h-2zM3 11h2v1h-2zM2 12h3v1h-3zM2 13h1v1h-1zM4 13h2v1h-2zM2 14h5v1h-5zM9 14h1v1h-1z",
  },
  {
    color: "var(--tometo-overalls)",
    d: "M5 11h1v1h-1zM5 12h5v1h-5zM6 13h4v1h-4zM7 14h2v1h-2z",
  },
  {
    color: "var(--tometo-phone-grip)",
    d: "M11 12h2v1h-2zM11 14h2v1h-2z",
  },
  {
    color: "var(--tometo-phone)",
    d: "M11 9h2v1h-2zM11 10h1v1h-1z",
  },
  {
    color: "var(--tometo-phone-shade)",
    d: "M12 10h1v1h-1zM11 11h2v1h-2z",
  },
  {
    color: "var(--tometo-button)",
    d: "M3 13h1v1h-1z",
  },
];

export function TometoMark(props: CharacterMarkProps) {
  return <CharacterMark sprite={SPRITE} disc="var(--tometo-disc)" outline="var(--tometo-outline)" {...props} />;
}
