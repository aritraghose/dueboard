import { describe, expect, test } from "bun:test";
import { confirmsPerson } from "../safety.ts";
import {
  CallScript,
  callMessages,
  callNote,
  callSeconds,
  joinSpelled,
  namesPerson,
  pastDate,
  soundsLikeNo,
  spokenDates,
  spokenMessages,
} from "./call-rules.ts";
import { toModelMessages } from "./context.ts";
import { CALL_PERSONA, CALL_RULES, RELAY_RULES, TOOL_RULES } from "./persona.ts";
import { callBody, callLines, type TiboMessage } from "./protocol.ts";

const call = (body: string): TiboMessage => ({
  id: "call-1",
  turnId: "call-1",
  role: "system_event",
  body,
  createdAt: 5,
  call: { startedAt: 1, seconds: 130, end: "you" },
});

describe("what's said on a call", () => {
  test("puts a late transcript before the answer it led to", () => {
    const script = new CallScript();
    script.say("Hey!", 0);
    script.turnDone();
    script.say("Sure, ", 1000);
    script.hear("u1", "Add milk", 1100);
    script.say("done.", 1200);
    expect(script.lines).toEqual([
      { who: "tibo", text: "Hey!" },
      { who: "user", text: "Add milk" },
      { who: "tibo", text: "Sure, done." },
    ]);
  });

  test("keeps a line that grows as one line", () => {
    const script = new CallScript();
    expect(script.hear("u1", "Add", 0).started).toBe(true);
    expect(script.hear("u1", "Add milk", 10).started).toBe(false);
    expect(script.lines).toEqual([{ who: "user", text: "Add milk" }]);
  });

  test("keeps one line when a tool runs halfway through it", () => {
    const script = new CallScript();
    script.say("Hang on, let me get", 0);
    script.mark();
    script.say(" that down for you.", 100);
    script.mark();
    script.say("Done, it's on the 3", 200);
    script.say(".5 list.", 300);
    expect(script.lines).toEqual([
      { who: "tibo", text: "Hang on, let me get that down for you. Done, it's on the 3.5 list." },
    ]);
  });

  test("keeps one line when the model starts a new answer around a tool", () => {
    const script = new CallScript();
    script.say("Hang on, let me", 0);
    script.toolStarted();
    script.turnDone();
    const mark = script.mark();
    script.say("get that. You mean @bea?", 100);
    script.turnDone();
    script.hear("u1", "Yes", 200);
    script.say("Done.", 300);
    expect(script.lines.map(({ text }) => text)).toEqual(["Hang on, let me get that. You mean @bea?", "Yes", "Done."]);
    expect(script.answered(mark)).toEqual({ asked: "get that. You mean @bea?\nDone.", said: "Yes" });
  });

  test("survives being saved and read back", () => {
    const lines = [
      { who: "user", text: "Tibo: is that\nyou?" },
      { who: "tibo", text: "It is." },
    ] as const;
    expect(callLines(callBody(lines))).toEqual([{ who: "user", text: "Tibo: is that you?" }, lines[1]]);
  });
});

describe("asking who someone means", () => {
  const asked = () => {
    const script = new CallScript();
    script.hear("u1", "Ask Bea if she's free", 0);
    script.say("One sec.", 100);
    return { script, mark: script.mark() };
  };

  test("has no answer until Tibo asked and the user replied", () => {
    const { script, mark } = asked();
    expect(script.answered(mark)).toBeNull();
    script.say("You mean @bea, right?", 200);
    expect(script.answered(mark)).toBeNull();
    script.turnDone();
    script.hear("u2", "Yes", 5000);
    expect(script.answered(mark)).toEqual({ asked: "You mean @bea, right?", said: "Yes" });
  });

  test("doesn't take words said before the question for its answer", () => {
    const script = new CallScript();
    script.say("One sec.", 100);
    const mark = script.mark();
    script.say("You mean @bea, right?", 200);
    script.hear("u1", "Yes ask Bea", 300);
    expect(script.answered(mark)).toBeNull();
  });

  test("takes an answer that cut the question short", () => {
    const { script, mark } = asked();
    script.say("You mean the Bea with the handle", 200);
    script.hear("u2", "Yes yes", 3000);
    script.cut();
    expect(script.answered(mark)?.said).toBe("Yes yes");
  });

  test("goes by the decision model, and says when it can't", async () => {
    const answer = { asked: "You mean @bea, right?", said: "Yep" };
    const says = (asked: number, confirmed: number) => async () => ({
      answers: { asked: { noul: asked }, confirmed: { noul: confirmed } },
    });
    expect(await confirmsPerson(says(0.9, 0.9), answer, "bea")).toBe(true);
    expect(await confirmsPerson(says(0.9, 0.2), answer, "bea")).toBe(false);
    // A yes to anything else isn't a yes to the person.
    expect(await confirmsPerson(says(0.1, 0.9), answer, "bea")).toBe(false);
    expect(namesPerson("You mean at b, e, a, right?", "bea")).toBe(true);
    expect(namesPerson("What's their handle?", "bea")).toBe(false);
    expect(await confirmsPerson(async () => ({}), answer, "bea")).toBeNull();
    expect(soundsLikeNo("No, the other one")).toBe(true);
    expect(soundsLikeNo("yeah, her")).toBe(false);
  });
});

test("puts a spelled username back together, and leaves the rest alone", () => {
  expect(["A_R_I_T_R_A", "A. R. I. T. R. A.", "b-e-a", "@b e a 2"].map(joinSpelled)).toEqual([
    "aritra",
    "aritra",
    "bea",
    "bea2",
  ]);
  expect(["Bea", "@bea_test", "a_b", "Mary Ann", "j.r. smith"].map(joinSpelled)).toEqual([
    "Bea",
    "@bea_test",
    "a_b",
    "Mary Ann",
    "j.r. smith",
  ]);
});

test("gives the dates people say, over the end of a year too", () => {
  const dates = spokenDates("2026-12-31");
  expect(dates).toContain("today, tonight: 2026-12-31 (Thursday)");
  expect(dates).toContain("tomorrow: 2027-01-01 (Friday)");
  expect(dates).toContain("Thursday: 2027-01-07");
});

test("questions something new on a day that's over", () => {
  expect(pastDate("create_task", { title: "x", date: "2026-12-30" }, "2026-12-31")).toBe("2026-12-30");
  expect(pastDate("create_task", { date: "2026-12-31", deadline: "2026-12-01" }, "2026-12-31")).toBe("2026-12-01");
  expect(pastDate("create_task", { date: "2027-01-01" }, "2026-12-31")).toBeNull();
  expect(pastDate("list_tasks", { date: "2026-12-01" }, "2026-12-31")).toBeNull();
});

test("costs one message a minute, and lasts as long as they allow", () => {
  expect([3, 10, 60, 61, 1800].map(callMessages)).toEqual([0, 1, 1, 2, 30]);
  expect([0, 2, 500].map(callSeconds)).toEqual([0, 120, 1800]);
});

describe("a call afterwards", () => {
  test("is told apart line by line for memory", () => {
    expect(
      spokenMessages(call("User: I moved to Pune\nTibo: Nice")).map(({ id, role, body }) => [id, role, body]),
    ).toEqual([
      ["call-1", "user", "I moved to Pune"],
      ["call-1", "tibo", "Nice"],
    ]);
    const plain = { ...call("x"), call: undefined };
    expect(spokenMessages(plain)).toEqual([plain]);
  });

  test("shows in the chat Tibo reads, with what was done on it", () => {
    const [message] = toModelMessages([{ ...call("User: Add milk"), receipts: [{ text: "Created task: Milk" }] }]);
    expect(message?.role).toBe("user");
    expect(message?.content).toContain("voice call for 2 minutes");
    expect(message?.content).toContain("User: Add milk");
    expect(message?.content).toContain("Created task: Milk");
  });

  test("keeps only the end of a long one", () => {
    const note = callNote(call(Array.from({ length: 900 }, (_, index) => `User: line ${index}`).join("\n")));
    expect(note.length).toBeLessThan(4300);
    expect(note).toContain("line 899");
    expect(note).toContain("search the conversation");
  });
});

test("the call persona keeps the chat's rules", () => {
  for (const rules of [TOOL_RULES, RELAY_RULES, CALL_RULES, "When it's serious:", "Honesty:"]) {
    expect(CALL_PERSONA).toContain(rules);
  }
  expect(CALL_PERSONA).not.toContain("How you write:");
});
