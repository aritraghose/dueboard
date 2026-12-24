import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { toModelMessages, waitingLast } from "./context.ts";
import { Thread } from "./thread.ts";

function setup() {
  const db = new Database(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (query.includes("CREATE TABLE")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.query(query).all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const thread = new Thread(sql);
  thread.migrate();
  return thread;
}

describe("messages waiting for a reply", () => {
  test("one sent while Tibo was still replying comes last, after the rest of that reply", () => {
    const thread = setup();
    thread.add({ role: "user", body: "first" });
    const answered = thread.lastUserSeq();
    thread.add({ role: "tibo", body: "reply, part 1", turnId: "a" });
    thread.add({ role: "user", body: "second" });
    thread.add({ role: "tibo", body: "reply, part 2", turnId: "a" });
    const recent = waitingLast(thread.after(0, 10), answered);
    expect(recent.map((message) => message.body)).toEqual(["first", "reply, part 1", "reply, part 2", "second"]);
    expect(toModelMessages(recent).at(-1)).toEqual({ role: "user", content: "second" });
  });

  test("the order stays the same when nothing waits", () => {
    const thread = setup();
    thread.add({ role: "user", body: "a" });
    thread.add({ role: "tibo", body: "b" });
    expect(waitingLast(thread.after(0, 10), thread.lastUserSeq()).map((message) => message.body)).toEqual(["a", "b"]);
  });

  test("marks only later user messages, once, and clears them", () => {
    const thread = setup();
    thread.add({ role: "user", body: "old" });
    const answered = thread.lastUserSeq();
    thread.add({ role: "tibo", body: "reply" });
    const waiting = thread.add({ role: "user", body: "new", meta: { clientId: "c1" } });
    expect(thread.setUnanswered(answered, true).map((message) => message.id)).toEqual([waiting.id]);
    expect(thread.setUnanswered(answered, true)).toEqual([]);
    expect(thread.latest(10).messages.map((message) => message.unanswered)).toEqual([undefined, undefined, true]);
    expect(thread.setUnanswered(answered, false)).toEqual([waiting]);
  });

  test("finds a message sent again by its client id", () => {
    const thread = setup();
    const message = thread.add({ role: "user", body: "hi", meta: { clientId: "c1" } });
    thread.add({ role: "user", body: "no id" });
    expect(thread.findSent("c1")).toEqual(message);
    expect(thread.findSent("c2")).toBeNull();
  });
});
