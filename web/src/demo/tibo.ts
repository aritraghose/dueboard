import {
  TIBO_QUOTE_LENGTH,
  type TiboActivity,
  type TiboClientFrame,
  type TiboMemory,
  type TiboMessage,
  type TiboReceipt,
  type TiboServerFrame,
} from "@dueboard/api/tibo";
import { addDays } from "../lib/dates.ts";
import { createTask, demoData, startSession } from "./backend.ts";
import { later } from "./pause.ts";

/** Tibo's side of the chat, with written answers in place of a model. */

type Send = (frame: TiboServerFrame) => void;

interface Bubble {
  readonly body: string;
  readonly receipts?: readonly TiboReceipt[];
}

interface Reply {
  /** What Tibo is seen doing before it answers. */
  readonly step?: { readonly kind: TiboActivity["kind"]; readonly label: string };
  readonly bubbles: () => readonly Bubble[];
  readonly changed?: readonly string[];
  /** What comes back later, such as a connection's answer. */
  readonly later?: { readonly label: string; readonly bubbles: readonly Bubble[] };
}

const REPLIES: readonly { readonly matches: RegExp; readonly reply: Reply }[] = [
  {
    matches: /hannah/i,
    reply: {
      step: { kind: "relay", label: "Passing a message on" },
      bubbles: () => [{ body: "On it, asking Hannah now. I'll tell you the moment she answers." }],
      later: {
        label: "Hannah answered",
        bubbles: [{ body: "Hannah says yes! Extra pad see ew, and spring rolls for Leo. 🥡" }],
      },
    },
  },
  {
    matches: /focus|session|\b25\b/i,
    reply: {
      step: { kind: "tool", label: "Starting a focus session" },
      changed: ["sessions", "active-session"],
      bubbles: () => {
        const label = "Fix OAuth redirect bug";
        const { id } = startSession({ minutes: 25, label, replaceActive: true });
        return [
          {
            body: "Timer's running. 25 minutes, just you and that redirect.",
            receipts: [
              { text: `Started: ${label}, 25 min`, verb: "Started", item: { kind: "session", id, title: label } },
            ],
          },
        ];
      },
    },
  },
  {
    matches: /pancake|saturday|\badd\b/i,
    reply: {
      step: { kind: "tool", label: "Adding a task" },
      changed: ["tasks"],
      bubbles: () => {
        const { today } = demoData();
        const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
        const title = "Buy pancake mix";
        const { id } = createTask({
          title,
          assignedDate: addDays(today, (6 - weekday + 7) % 7 || 7),
          tagId: "tag-family",
          expectedMinutes: 15,
        });
        return [
          {
            body: "Added for Saturday. Leo's going to want the chocolate chips too. 🥞",
            receipts: [{ text: `Created: ${title}`, verb: "Created", item: { kind: "task", id, title } }],
          },
        ];
      },
    },
  },
  {
    matches: /first|today|plan|week|start\?|deadline/i,
    reply: {
      step: { kind: "context", label: "Looking at your day" },
      bubbles: () => [
        { body: "The OAuth bug first. It's before standup and it moves your v2 goal." },
        { body: "Then cupcakes at 4, a walk with Hannah, and Leo's story. That's a good day." },
      ],
    },
  },
];

const UNKNOWN: Reply = {
  bubbles: () => [
    {
      body: "I only know a few answers in this demo. Try asking what to do first, or ask me to start a focus session.",
    },
  ],
};

export const MEMORIES: readonly Pick<TiboMemory, "text" | "kind">[] = [
  { text: "Works best before lunch and hates afternoon meetings.", kind: "preference" },
  { text: "Married to Hannah. They walk together in the evening.", kind: "person" },
  { text: "Leo is their son and loves dinosaurs.", kind: "person" },
  { text: "Is shipping v2 of a developer tool this month.", kind: "plan" },
];

export const demoMemories = (): TiboMemory[] =>
  MEMORIES.map((memory, index) => {
    const createdAt = Date.now() - (index + 1) * 3 * 86_400_000;
    return {
      ...memory,
      id: `memory-${index}`,
      source: "auto",
      eventDate: null,
      expiresAt: null,
      createdAt,
      updatedAt: createdAt,
    };
  });

export function connectDemoTibo(send: Send) {
  const waits = new Set<() => void>();
  const { messages } = demoData();
  let closed = false;
  let stopReply: (() => void) | null = null;

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const cancel = later(ms, () => {
        waits.delete(cancel);
        resolve();
      });
      waits.add(cancel);
    });

  const say = (message: Omit<TiboMessage, "id" | "createdAt">) => {
    const full = { ...message, id: crypto.randomUUID(), createdAt: Date.now() };
    messages.push(full);
    send({ type: "bubble", message: full });
    return full;
  };

  const act = (kind: TiboActivity["kind"], label: string, parentId?: string) => {
    const activity = { id: crypto.randomUUID(), kind, label, startedAt: Date.now(), ...(parentId ? { parentId } : {}) };
    send({ type: "activity", activity: { ...activity, status: "running" } });
    return {
      id: activity.id,
      done: () => send({ type: "activity", activity: { ...activity, status: "done", endedAt: Date.now() } }),
    };
  };

  const speak = async (turnId: string, bubbles: readonly Bubble[], stopped = () => false) => {
    for (const [index, bubble] of bubbles.entries()) {
      if (index > 0) {
        send({ type: "typing", on: true });
        await wait(900);
      }
      if (stopped()) return;
      send({ type: "typing", on: false });
      say({ turnId, role: "tibo", ...bubble });
    }
  };

  const respond = async (text: string, messageId: string) => {
    const turnId = crypto.randomUUID();
    const reply = REPLIES.find(({ matches }) => matches.test(text))?.reply ?? UNKNOWN;
    await wait(350);
    send({ type: "seen", messageIds: [messageId] });
    const turn = act("reply", "Replying to you");
    let stopped = false;
    stopReply = () => {
      stopped = true;
      stopReply = null;
      send({ type: "typing", on: false });
      turn.done();
      send({ type: "turnDone", turnId });
    };
    send({ type: "typing", on: true });
    await wait(650);
    const step = reply.step && act(reply.step.kind, reply.step.label, turn.id);
    await wait(850);
    if (stopped) return step?.done();
    const bubbles = reply.bubbles();
    if (reply.changed) send({ type: "changed", keys: reply.changed });
    step?.done();
    await speak(turnId, bubbles, () => stopped);
    if (stopped) return;
    stopReply = null;
    turn.done();
    send({ type: "turnDone", turnId });

    if (!reply.later) return;
    await wait(2600);
    const news = act("relay", reply.later.label);
    send({ type: "typing", on: true });
    await wait(1100);
    await speak(crypto.randomUUID(), reply.later.bubbles);
    news.done();
  };

  const receive = (frame: TiboClientFrame) => {
    switch (frame.type) {
      case "send": {
        const quoted = frame.replyTo ? messages.find((message) => message.id === frame.replyTo) : undefined;
        const message = say({
          turnId: frame.clientId,
          role: "user",
          body: frame.text,
          clientId: frame.clientId,
          ...(quoted
            ? { replyTo: { id: quoted.id, role: quoted.role, body: quoted.body.slice(0, TIBO_QUOTE_LENGTH) } }
            : {}),
        });
        void respond(frame.text, message.id);
        return;
      }
      case "react":
        send({ type: "reaction", messageId: frame.messageId, emoji: frame.emoji });
        return;
      case "loadOlder":
        send({ type: "older", messages: [], hasMore: false });
        return;
      case "read":
        send({ type: "read" });
        return;
      case "stop":
        stopReply?.();
        return;
      case "confirm":
      case "retry":
        return;
    }
  };

  send({ type: "history", messages: [...messages], hasMore: false, unread: false });

  return {
    send: (data: string) => queueMicrotask(() => !closed && receive(JSON.parse(data) as TiboClientFrame)),
    close: () => {
      closed = true;
      for (const cancel of waits) cancel();
    },
  };
}
