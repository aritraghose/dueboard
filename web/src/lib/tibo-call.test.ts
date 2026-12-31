import { describe, expect, test } from "bun:test";
import type { TiboCallEvent } from "@dueboard/api/tibo";
import { type CallSound, caption, createTiboCalls } from "./tibo-call.ts";
import { createTiboStore } from "./tibo-store.ts";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function setup({ mic }: { mic?: Error } = {}) {
  const store = createTiboStore();
  const sent: unknown[] = [];
  const log: string[] = [];
  const socket = {
    send: (data: string | ArrayBuffer) => sent.push(typeof data === "string" ? JSON.parse(data) : data),
  };
  let speak = (_: ArrayBuffer) => {};
  let talk = (_: boolean) => {};
  const sound = {
    talking: false as boolean,
    muted: false,
    open: async (onSound) => {
      if (mic) throw mic;
      speak = onSound;
    },
    ring: () => log.push("ring"),
    stopRinging: () => log.push("quiet"),
    play: () => log.push("play"),
    hush: () => log.push("hush"),
    level: () => 0,
    close: () => log.push("close"),
  } satisfies CallSound;
  const calls = createTiboCalls(store, (onTalking) => {
    talk = onTalking;
    return sound;
  });
  const event = (event: TiboCallEvent) =>
    store.receiveRaw(JSON.stringify({ type: "call", callId: calls.getState()?.id, event }));
  return {
    store,
    calls,
    sent,
    log,
    socket,
    sound,
    event,
    speak: () => speak(new ArrayBuffer(4)),
    talk: (on: boolean) => talk(on),
  };
}

describe("calling Tibo", () => {
  test("rings until he picks up, then sends sound", async () => {
    const { store, calls, sent, log, socket, event, speak } = setup();
    await calls.start();
    expect(calls.getState()?.phase).toBe("ringing");
    expect(sent).toEqual([]);
    store.attach(socket);
    const callId = calls.getState()?.id;
    expect(sent).toEqual([{ type: "callStart", callId }]);
    speak();
    expect(sent).toHaveLength(1);
    event({ kind: "live", seconds: 0 });
    speak();
    expect(sent).toHaveLength(2);
    expect(log).toEqual(["ring", "quiet"]);
    calls.hangUp();
    expect(sent.at(-1)).toEqual({ type: "callEnd", callId });
    expect(log.at(-1)).toBe("close");
  });

  test("says why when the microphone is blocked", async () => {
    const { calls, sent } = setup({ mic: new DOMException("no", "NotAllowedError") });
    await calls.start();
    expect(calls.getState()).toMatchObject({ phase: "ended", minimized: false });
    expect(calls.getState()?.problem).toContain("microphone is blocked");
    expect(sent).toEqual([]);
  });

  test("comes back to the same call after the connection drops", async () => {
    const { store, calls, sent, socket, event } = setup();
    store.attach(socket);
    await calls.start();
    event({ kind: "live", seconds: 0 });
    store.attach(null);
    expect(calls.getState()?.phase).toBe("waiting");
    store.attach(socket);
    expect(sent.at(-1)).toEqual({ type: "callResume", callId: calls.getState()?.id });
    event({ kind: "live", seconds: 30 });
    expect(calls.getState()?.phase).toBe("live");
    calls.hangUp();
  });

  test("lets Tibo finish his goodbye before hanging up", async () => {
    const { store, calls, sound, socket, event, talk } = setup();
    store.attach(socket);
    await calls.start();
    event({ kind: "live", seconds: 0 });
    sound.talking = true;
    talk(true);
    event({ kind: "bye" });
    await tick(700);
    expect(calls.getState()?.phase).toBe("live");
    talk(false);
    await tick(500);
    expect(calls.getState()).toMatchObject({ phase: "ended", end: "tibo" });
  });

  test("keeps going while minimized, and grows lines in place", async () => {
    const { store, calls, socket, event } = setup();
    store.attach(socket);
    await calls.start();
    event({ kind: "live", seconds: 0 });
    calls.minimize(true);
    event({ kind: "said", id: 1, who: "tibo", text: "Hey" });
    event({ kind: "said", id: 1, who: "tibo", text: "Hey you" });
    event({ kind: "did", text: "Created task: Milk" });
    expect(calls.getState()).toMatchObject({
      phase: "live",
      minimized: true,
      lines: [{ id: 1, who: "tibo", text: "Hey you" }],
      did: ["Created task: Milk"],
    });
    await calls.start();
    expect(calls.getState()?.minimized).toBe(false);
    calls.hangUp();
  });
});

describe("captions", () => {
  test("show one short piece at a time", () => {
    expect(caption("Hey, I'm here.")).toEqual({ text: "Hey, I'm here.", part: 0 });
    expect(caption("Hey, I'm here. You alright?")).toEqual({ text: "You alright?", part: 1 });
    const long = "I moved the dentist to Friday and put a reminder on it for the evening before so you will not forget";
    const words = long.split(" ");
    for (let count = 1; count <= words.length; count += 1) {
      const { text } = caption(words.slice(0, count).join(" "));
      expect(text.length).toBeLessThanOrEqual(56);
      expect(text.endsWith(words[count - 1]!)).toBe(true);
    }
  });

  test("put whoever is talking last", async () => {
    const { store, calls, socket, event } = setup();
    store.attach(socket);
    await calls.start();
    event({ kind: "live", seconds: 0 });
    event({ kind: "said", id: 1, who: "tibo", text: "Hang on," });
    event({ kind: "said", id: 2, who: "user", text: "Add milk" });
    event({ kind: "said", id: 1, who: "tibo", text: "Hang on, done." });
    expect(calls.getState()?.lines.at(-1)?.text).toBe("Hang on, done.");
    calls.hangUp();
  });
});
