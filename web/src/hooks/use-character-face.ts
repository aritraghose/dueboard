import { useEffect, useRef, useState } from "react";
import type { CharacterFace } from "@/lib/character-faces";

/** One tick and a smile. */
const DONE_MS = 3600;

/** Shows "done" for a moment when `working` ends, unless it ended badly. */
export function useCharacterFace(face: CharacterFace, working: boolean, endedWell: boolean): CharacterFace {
  const [done, setDone] = useState(false);
  const wasWorking = useRef(working);

  useEffect(() => {
    const ended = wasWorking.current && !working;
    wasWorking.current = working;
    if (!ended || !endedWell) return;
    setDone(true);
    const timer = setTimeout(() => setDone(false), DONE_MS);
    return () => {
      clearTimeout(timer);
      setDone(false);
    };
  }, [working, endedWell]);

  return done && face === "idle" ? "done" : face;
}
