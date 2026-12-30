import picture from "@/assets/characters/tibo.webp";
import { CharacterMark, type CharacterMarkProps } from "@/components/character-mark";

/** Tibo, everyone's personal agent: black hair, a navy t-shirt and a pale blue screen. */
export function TiboMark(props: CharacterMarkProps) {
  return <CharacterMark picture={picture} color="var(--tibo-face)" cheek="var(--tibo-cheek)" {...props} />;
}
