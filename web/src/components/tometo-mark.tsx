import picture from "@/assets/characters/tometo.webp";
import { CharacterMark, type CharacterMarkProps } from "@/components/character-mark";

/** Tometo, who answers on Ask pages: a red bob, overalls and a light tomato screen. */
export function TometoMark(props: CharacterMarkProps) {
  return <CharacterMark picture={picture} color="var(--tometo-face)" cheek="var(--tometo-cheek)" {...props} />;
}
