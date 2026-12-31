import { describe, expect, test } from "bun:test";
import type { TiboClientFrame, TiboMessage, TiboServerFrame } from "@dueboard/api/tibo";
import { canStop, createTiboStore } from "./tibo-store.ts";

function connect(store = createTiboStore()) {
  const sent: TiboClientFrame[] = [];
  const receive = (frame: TiboServerFrame) => store.receiveRaw(JSON.stringify(frame));
  const open = (messages: readonly TiboMessage[] = []) => {
    store.attach({ send: (data) => sent.push(JSON.parse(data as string)) });
    receive({ type: "history", messages, hasMore: false, unread: false });
  };
  open();
  return { store, sent, receive, open };
}

const saved = (clientId: string, body = "hi"): TiboMessage => ({
  id: `saved-${clientId}`,
  turnId: "t",
  role: "user",
  body,
  createdAt: 1,
  clientId,
});

describe("stopping Tibo", () => {
  const replying: TiboServerFrame = {
    type: "activity",
    activity: { id: "a", kind: "reply", label: "Replying to you", status: "running", startedAt: 1 },
  };

  test("only a reply under way can be stopped, and only once", () => {
    const { store, sent, receive } = connect();
    expect(canStop(store.getState())).toBe(false);
    receive(replying);
    expect(canStop(store.getState())).toBe(true);
    store.stop();
    store.stop();
    expect(sent).toEqual([{ type: "stop" }]);
    expect(canStop(store.getState())).toBe(false);
  });

  test("typing stays off until the stopped reply is done", () => {
    const { store, receive } = connect();
    receive(replying);
    store.stop();
    receive({ type: "typing", on: true });
    expect(store.getState().typing).toBe(false);
    receive({ type: "turnDone", turnId: "t" });
    receive({ type: "typing", on: true });
    expect(store.getState().typing).toBe(true);
  });
});

describe("sending to Tibo", () => {
  test("a message lost with the connection goes again under the same id", () => {
    const { store, sent, open } = connect();
    store.send("hi");
    store.attach(null);
    open();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]!);
    expect(store.getState().pending).toHaveLength(1);
  });

  test("a message that was saved before the drop isn't sent again", () => {
    const { store, sent, open } = connect();
    store.send("hi");
    store.attach(null);
    open([saved(store.getState().pending[0]!.clientId)]);
    expect(sent).toHaveLength(1);
    expect(store.getState().pending).toEqual([]);
  });

  test("a refused message is marked, stays put on reconnect, and can be sent again", () => {
    const { store, sent, receive, open } = connect();
    store.send("hi");
    const { clientId } = store.getState().pending[0]!;
    receive({ type: "error", message: "Too fast", clientId });
    expect(store.getState().pending[0]!.failed).toBe(true);
    store.attach(null);
    open();
    expect(sent).toHaveLength(1);
    store.resend(clientId);
    expect(sent).toHaveLength(2);
    expect(store.getState().pending[0]!.failed).toBeUndefined();
    receive({ type: "bubble", message: saved(clientId) });
    expect(store.getState().pending).toEqual([]);
  });

  test("a repeated answer to a resent message clears it without showing it twice", () => {
    const { store, receive } = connect();
    store.send("hi");
    const { clientId } = store.getState().pending[0]!;
    receive({ type: "bubble", message: saved(clientId) });
    receive({ type: "bubble", message: saved(clientId) });
    expect(store.getState().messages).toHaveLength(1);
    expect(store.getState().pending).toEqual([]);
  });
});
