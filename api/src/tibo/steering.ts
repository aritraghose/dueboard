import { type Experimental_Steering, experimental_createSteering, type ModelMessage, type UserModelMessage } from "ai";
import { toModelMessages } from "./context.ts";
import type { TiboMessage } from "./protocol.ts";

type ThreadMessage = TiboMessage & { readonly seq: number };

/** How many messages one reply takes in. Later ones get a reply of their own. */
export const MAX_STEERS = 5;

const STEER_NOTE =
  "[App note: the user sent this while you were working. If it changes what they asked for, follow this instead and put right anything you already did that no longer fits. Otherwise do it as well.]";

/** What a tool answers when a newer message arrived before its change was made. */
export const HELD_FOR_MESSAGE =
  "Not done: the user just sent another message, which comes next. Read it, then make this change only if they still want it.";

export const steerMessage = (message: TiboMessage): UserModelMessage => ({
  role: "user",
  content: `${STEER_NOTE}\n\n${toModelMessages([message])[0]?.content as string}`,
});

/** The messages sent while a reply is being worked on. It takes them in, in order, before its next step. */
export class Steers {
  private waiting: { readonly message: ThreadMessage; readonly sent: UserModelMessage }[] = [];
  private request: Experimental_Steering | null = null;
  private accepted = 0;
  private closed = false;
  private checking: Promise<void> = Promise.resolve();

  /** `isSafe` is the check every message gets before the model may read it. */
  constructor(private readonly isSafe: (message: TiboMessage) => Promise<boolean>) {}

  /** Lines up a message. One that can't be taken in waits for the next reply, and so do all after it. */
  add(message: ThreadMessage): Promise<void> {
    this.checking = this.checking.then(async () => {
      if (this.closed) return;
      // Files are opened when a reply starts.
      const fits = this.accepted < MAX_STEERS && !message.attachments?.length;
      if (!fits || !(await this.isSafe(message).catch(() => false))) {
        this.closed = true;
        return;
      }
      this.accepted += 1;
      const sent = steerMessage(message);
      this.waiting.push({ message, sent });
      void this.request?.steer(sent, { id: message.id, interrupt: true });
    });
    return this.checking;
  }

  /** For one request to the model, which starts with whatever an earlier one didn't get to. */
  attach(): Experimental_Steering {
    this.request = experimental_createSteering();
    for (const { message, sent } of this.waiting) void this.request.steer(sent, { id: message.id });
    return this.request;
  }

  /** The messages now going to the model for the first time. */
  take(delivered: readonly ModelMessage[]): ThreadMessage[] {
    const taken = this.waiting.filter(({ sent }) => delivered.includes(sent));
    this.waiting = this.waiting.filter(({ sent }) => !delivered.includes(sent));
    return taken.map(({ message }) => message);
  }

  /** Whether the model has yet to read a message lined up for it. */
  get pending(): boolean {
    return this.waiting.length > 0;
  }
}
