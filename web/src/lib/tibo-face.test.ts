import { describe, expect, test } from "bun:test";
import type { TiboActivity } from "@dueboard/api/tibo";
import { type CharacterFace, drawFace, FACES } from "./character-faces.ts";
import { activityFace, tiboFace } from "./tibo-face.ts";

const activity = (more: Partial<TiboActivity>): TiboActivity => ({
  id: "a",
  kind: "reply",
  label: "Replying to you",
  status: "running",
  startedAt: 1,
  ...more,
});
const calm = {
  connected: true,
  stopping: false,
  errorBubble: null,
  typing: false,
  awaitingReply: false,
  activities: {},
};

describe("activityFace", () => {
  test.each([
    ["Looking at your tasks", "searching"],
    ["Checking your focus session", "searching"],
    ["Looking at your reminders", "searching"],
    ["Searching our past chats", "searching"],
    ["Adding a task", "listing"],
    ["Checking in a habit", "listing"],
    ["Updating a goal", "listing"],
    ["Setting a reminder", "scheduling"],
    ["Starting a focus session", "scheduling"],
    ["Writing a note", "writing"],
    ["Saving a memory", "writing"],
    ["Passing a message on", "writing"],
    ["Doing what you confirmed", "thinking"],
    ["Working on it", "thinking"],
  ] as [string, CharacterFace][])("%s shows %s", (label, face) => {
    expect(activityFace({ kind: "tool", label })).toBe(face);
  });
});

describe("tiboFace", () => {
  test("follows the step he is on, not the reply around it", () => {
    const step = activity({ id: "b", parentId: "a", kind: "writing", label: "Writing back", startedAt: 2 });
    expect(tiboFace({ ...calm, activities: { a: activity({}), b: step } })).toBe("talking");
  });

  test("listens once a message is sent, then thinks", () => {
    expect(tiboFace({ ...calm, awaitingReply: true })).toBe("listening");
    expect(tiboFace({ ...calm, awaitingReply: true, typing: true })).toBe("thinking");
  });

  test("rests when nothing runs, he is stopped, or the panel is closed", () => {
    const activities = { a: activity({}) };
    expect(tiboFace({ ...calm, activities: { a: activity({ status: "done" }) } })).toBe("idle");
    expect(tiboFace({ ...calm, stopping: true, activities })).toBe("idle");
    expect(tiboFace({ ...calm, connected: false, activities })).toBe("idle");
  });

  test("shows when something went wrong", () => {
    expect(tiboFace({ ...calm, errorBubble: { id: "e", body: "Oh no", createdAt: 1 } })).toBe("oops");
  });
});

test("every face stays on the screen, moving or still", () => {
  for (const face of Object.keys(FACES) as CharacterFace[]) {
    expect(drawFace(face).main).not.toBe("");
    for (let t = 0; t < 12; t += 0.09) {
      for (const loud of [undefined, 0, 1]) {
        const { main, soft } = FACES[face].cells(t, loud);
        for (const [x, y] of [...main, ...soft]) {
          expect(x >= -12 && x <= 12 && y >= 18 && y <= 33).toBe(true);
        }
      }
    }
  }
});
