import { expect, test } from "bun:test";
import { isStepCount, streamText, tool } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { z } from "zod";
import type { TiboMessage } from "./protocol.ts";
import { HELD_FOR_MESSAGE, MAX_STEERS, Steers } from "./steering.ts";

const message = (seq: number, over: Partial<TiboMessage> = {}) => ({
  id: `m${seq}`,
  turnId: `m${seq}`,
  role: "user" as const,
  body: `message ${seq}`,
  createdAt: seq,
  seq,
  ...over,
});

const setup = (unsafe: string[] = []) => {
  const steers = new Steers(async ({ id }) => !unsafe.includes(id));
  // What the SDK hands to `prepareStep`.
  const deliverable = () => (steers as unknown as { waiting: { sent: never }[] }).waiting.map(({ sent }) => sent);
  return { steers, take: () => steers.take(deliverable()).map(({ seq }) => seq) };
};

test("messages are taken in once, in order, and are pending until then", async () => {
  const { steers, take } = setup();
  steers.add(message(1));
  await steers.add(message(2));
  expect(steers.pending).toBe(true);
  expect(take()).toEqual([1, 2]);
  expect(steers.pending).toBe(false);
  expect(take()).toEqual([]);
});

test("a message that can't be taken in holds back the ones after it", async () => {
  const flagged = setup(["m2"]);
  for (const seq of [1, 2, 3]) await flagged.steers.add(message(seq));
  expect(flagged.take()).toEqual([1]);

  const files = setup();
  await files.steers.add(message(1, { attachments: [{ id: "f" }] as never }));
  await files.steers.add(message(2));
  expect(files.steers.pending).toBe(false);
});

test("one reply takes in only so many", async () => {
  const { steers, take } = setup();
  for (let seq = 1; seq <= MAX_STEERS + 2; seq += 1) await steers.add(message(seq));
  expect(take()).toHaveLength(MAX_STEERS);
});

test("a message an earlier request didn't get to goes with the next", async () => {
  const { steers, take } = setup();
  await steers.add(message(1));
  steers.attach();
  steers.attach();
  expect(take()).toEqual([1]);
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const calls = (id: string) => [
  { type: "tool-call" as const, toolCallId: id, toolName: "change", input: "{}" },
  { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool" }, usage },
];
const says = (text: string) => [
  { type: "text-start" as const, id: "t" },
  { type: "text-delta" as const, id: "t", delta: text },
  { type: "text-end" as const, id: "t" },
  { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage },
];

/** Runs the reply loop as the agent does, sending a message during the given step. */
const run = async (steps: ReturnType<typeof calls | typeof says>[], during: "tool" | "answer") => {
  const { steers } = setup();
  const made: string[] = [];
  let sent = false;
  const send = async () => {
    if (!sent) await steers.add(message(1, { body: "Actually, Friday" }));
    sent = true;
  };
  const model = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: steps.shift()! as never[] }) }),
  });
  const result = streamText({
    model,
    messages: [{ role: "user", content: "Thursday please" }],
    tools: {
      change: tool({
        inputSchema: z.object({}),
        execute: async (_input, { toolCallId }) => {
          if (during === "tool") await send();
          if (steers.pending) return { error: HELD_FOR_MESSAGE };
          made.push(toolCallId);
          return "made";
        },
      }),
    },
    stopWhen: [isStepCount(8), ({ steps }) => steps.at(-1)?.toolCalls.length === 0],
    experimental_steering: steers.attach(),
    prepareStep: ({ experimental_steeringMessages }) => {
      steers.take(experimental_steeringMessages ?? []);
      return undefined;
    },
  });
  for await (const part of result.fullStream) if (part.type === "text-delta" && during === "answer") await send();
  return { steers, made, prompts: model.doStreamCalls.map(({ prompt }) => JSON.stringify(prompt)) };
};

test("a message sent before a change holds it, and the next step reads the message", async () => {
  const { steers, made, prompts } = await run([calls("thursday"), calls("friday"), says("Friday it is")], "tool");
  expect(made).toEqual(["friday"]);
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain("Actually, Friday");
  expect(steers.pending).toBe(false);
});

test("a message sent during the final answer is left for the next reply", async () => {
  const { steers, prompts } = await run([says("Thursday it is"), says("unwanted")], "answer");
  expect(prompts).toHaveLength(1);
  expect(steers.pending).toBe(true);
});
