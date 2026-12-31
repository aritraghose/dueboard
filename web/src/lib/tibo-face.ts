import { currentActivity, type TiboActivity } from "@dueboard/api/tibo";
import type { CharacterFace } from "./character-faces.ts";
import type { TiboThreadState } from "./tibo-store.ts";

/** Tools only reach the browser as their label ("Adding a task"), so its wording picks the face. */
function toolFace(label: string): CharacterFace {
  if (/^(Looking at|Reading|Searching|Checking (?!in\b))/.test(label)) return "searching";
  if (/reminder|focus session/.test(label)) return "scheduling";
  if (/^(Writing|Saving|Forgetting|Passing|Sending|Declining|Making)/.test(label)) return "writing";
  if (/^(Working on it|Doing what)/.test(label)) return "thinking";
  return "listing";
}

export function activityFace({ kind, label }: Pick<TiboActivity, "kind" | "label">): CharacterFace {
  switch (kind) {
    case "tool":
      return toolFace(label);
    case "file":
    case "reading":
      return "searching";
    case "writing":
    case "relay":
      return "talking";
    case "memory":
      return "writing";
    case "reminder":
      return "scheduling";
    case "call":
      return "listening";
    default:
      return "thinking";
  }
}

type FaceState = Pick<
  TiboThreadState,
  "connected" | "stopping" | "errorBubble" | "typing" | "awaitingReply" | "activities"
>;

/** What Tibo's screen shows for the state of the conversation. */
export function tiboFace(state: FaceState): CharacterFace {
  if (state.errorBubble) return "oops";
  if (!state.connected) return state.awaitingReply ? "listening" : "idle";
  if (state.stopping) return "idle";
  const activity = currentActivity(Object.values(state.activities));
  if (activity) return activityFace(activity);
  if (state.typing) return "thinking";
  return state.awaitingReply ? "listening" : "idle";
}
