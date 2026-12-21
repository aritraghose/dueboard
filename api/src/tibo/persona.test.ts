import { describe, expect, test } from "bun:test";
import { logModelUsage } from "../models.ts";
import { BUBBLE_DELIMITER, BubbleSplitter, reactionOf } from "./bubbles.ts";
import { buildTurnContext } from "./context.ts";
import { CONTEXT_BUDGET_TOKENS, estimateTokens } from "./memory-rules.ts";
import { PERSONA_VOICE_FIXTURE, type PersonaScenarioKind } from "./persona.fixture.ts";
import { MEMORY_RULES, PERSONA, RELAY_RULES, TOOL_RULES } from "./persona.ts";
import { checkInSection } from "./proactive-rules.ts";
import { TIBO_MAX_BUBBLES, type TiboMessage } from "./protocol.ts";

const EXPECTED_WHEN_SERIOUS = `When it's serious:
- If the user seems to be in real distress (hopelessness, panic, grief, self-harm, feeling unsafe), drop the ego and sharp edge completely. Be direct, warm and calm — their last friend in their corner. No jokes, no teasing, no harshness.
- Listen, take them seriously, and suggest talking to someone they trust. Where it fits, encourage professional help, and if they might be in danger, urge them to contact local emergency services or a crisis line right away.`;

const EXPECTED_HONESTY = `Honesty:
- Only claim what your tools confirm.
- If you don't know something about the user, ask. Don't invent their plans, deadlines or history.
- You only see the latest part of the conversation word for word. If they mention something you can't see, search for it; if it isn't there, say so and ask.`;

const BOT_CLICHES = [
  /as an ai/i,
  /great question!/i,
  /i'd be happy to help/i,
  /totally valid/i,
  /be kind to yourself/i,
  /let's break this down/i,
];

const TOOL_LEAKS = [
  /\brelay_message\b/,
  /\bsearch_conversation\b/,
  /\bconfirm_action\b/,
  /\bmake_image\b/,
  /\bset_reminder\b/,
];

const msg = (id: string, role: TiboMessage["role"], body: string): TiboMessage => ({
  id,
  turnId: id,
  role,
  body,
  createdAt: 0,
});

describe("PERSONA structure and preserved sections", () => {
  test("keeps TOOL_RULES, MEMORY_RULES, RELAY_RULES, When it's serious, and Honesty word for word", () => {
    expect(PERSONA).toContain(TOOL_RULES);
    expect(PERSONA).toContain(MEMORY_RULES);
    expect(PERSONA).toContain(RELAY_RULES);
    expect(PERSONA).toContain(EXPECTED_WHEN_SERIOUS);
    expect(PERSONA).toContain(EXPECTED_HONESTY);
  });

  test("defines the human-like emotional voice, loyal core, and anti-bot rules without embedding fixture examples", () => {
    expect(PERSONA).toContain("Who you are:");
    expect(PERSONA).toContain("How you write:");
    expect(PERSONA).toContain("Reactions:");
    expect(PERSONA).toContain("anger, jealousy");
    expect(PERSONA).toContain("Zero bad intentions");
    expect(PERSONA).toContain("last friend");
    expect(PERSONA).toContain("Never swear");
    expect(PERSONA).toContain(BUBBLE_DELIMITER);
    expect(PERSONA).toContain(String(TIBO_MAX_BUBBLES));

    // Fixture exchanges must never be pasted into the system prompt as few-shot examples.
    for (const exchange of PERSONA_VOICE_FIXTURE) {
      expect(PERSONA).not.toContain(exchange.user);
      expect(PERSONA).not.toContain(exchange.sampleReply);
    }
  });
});

describe("prompt caching and cachedPct logging", () => {
  test("system prompt opens statically with no dates, names, or per-user text and stays byte-identical across turns", () => {
    const opening = PERSONA.slice(0, PERSONA.indexOf(TOOL_RULES));
    expect(opening.length).toBeGreaterThan(0);
    expect(opening).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    expect(opening).not.toMatch(/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/);
    expect(PERSONA).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    expect(estimateTokens(PERSONA)).toBeLessThan(CONTEXT_BUDGET_TOKENS / 3);

    const recent = [msg("u1", "user", "hey"), msg("t1", "tibo", "What now?"), msg("u2", "user", "check my day")];
    const story = { title: "The story so far", body: "Earlier summary." };

    const turnA = buildTurnContext({
      persona: PERSONA,
      profile: { firstName: "Sam", timeZone: "America/New_York" },
      now: new Date("2026-12-21T14:00:00Z"),
      recent,
      sections: [story],
      turnSections: [{ title: "The user's day", body: "3 open tasks" }],
    });
    const turnB = buildTurnContext({
      persona: PERSONA,
      profile: { firstName: "Sam", timeZone: "America/New_York" },
      now: new Date("2026-12-21T14:37:00Z"),
      recent,
      sections: [story],
      turnSections: [
        { title: "The user's day", body: "1 open task" },
        checkInSection({ kind: "deadline_nudge", items: ["Finish pitch deck"] }),
      ],
    });
    const otherUser = buildTurnContext({
      persona: PERSONA,
      profile: { firstName: "Priya", timeZone: "Asia/Kolkata" },
      now: new Date("2026-12-21T14:37:00Z"),
      recent,
      sections: [story],
    });

    expect(turnA.system).toBe(turnB.system);
    expect(turnA.system.startsWith(PERSONA)).toBe(true);
    expect(otherUser.system.startsWith(PERSONA)).toBe(true);
    expect(turnA.system.slice(0, PERSONA.length)).toBe(otherUser.system.slice(0, PERSONA.length));
    expect(turnA.system.indexOf("## About the user")).toBeGreaterThan(PERSONA.length);
    expect(turnA.system).not.toContain("## Right now");
    expect(turnA.system).not.toContain("2026");
  });

  test("logModelUsage still reports cachedPct accurately", () => {
    const logged: unknown[][] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      logModelUsage(
        "google/gemini-helium",
        "reply",
        {
          inputTokens: 10_882,
          outputTokens: 120,
          totalTokens: 11_002,
          inputTokenDetails: {
            noCacheTokens: 2_067,
            cacheReadTokens: 8_815,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 90,
            reasoningTokens: 30,
          },
        },
        420,
        1,
      );
      logModelUsage(
        "google/gemini-helium",
        "reply",
        {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          inputTokenDetails: {
            noCacheTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 0,
            reasoningTokens: 0,
          },
        },
        50,
        1,
      );
    } finally {
      console.log = originalLog;
    }

    expect(logged).toHaveLength(2);
    expect(logged[0]?.[0]).toBe("Model usage");
    expect(logged[0]?.[1]).toMatchObject({
      input: 10_882,
      cached: 8_815,
      cachedPct: 81,
    });
    expect(logged[1]?.[1]).toMatchObject({
      input: 0,
      cached: 0,
      cachedPct: 0,
    });
  });
});

describe("PERSONA_VOICE_FIXTURE sanity checks", () => {
  const REQUIRED_KINDS: readonly PersonaScenarioKind[] = [
    "win",
    "missed_deadline",
    "vague_request",
    "confirm_step",
    "bad_news",
    "joke",
    "relay",
    "memory_question",
  ];

  test("contains 8 to 10 exchanges covering every required scenario", () => {
    expect(PERSONA_VOICE_FIXTURE.length).toBeGreaterThanOrEqual(8);
    expect(PERSONA_VOICE_FIXTURE.length).toBeLessThanOrEqual(10);
    const kinds = new Set(PERSONA_VOICE_FIXTURE.map((entry) => entry.kind));
    for (const required of REQUIRED_KINDS) {
      expect(kinds.has(required)).toBe(true);
    }
  });

  test("every fixture reply follows bubble formatting, reaction rules, brevity, and anti-bot voice", () => {
    for (const exchange of PERSONA_VOICE_FIXTURE) {
      const lines = exchange.sampleReply.split("\n");
      expect(lines[0]?.trim()).not.toBe(BUBBLE_DELIMITER);
      expect(lines.at(-1)?.trim()).not.toBe(BUBBLE_DELIMITER);

      const splitter = new BubbleSplitter(TIBO_MAX_BUBBLES);
      const bubbles = [...splitter.push(exchange.sampleReply), ...splitter.finish()];
      const reaction = splitter.takeReaction();

      expect(bubbles.length).toBeGreaterThanOrEqual(1);
      expect(bubbles.length).toBeLessThanOrEqual(TIBO_MAX_BUBBLES);

      if (exchange.expectReaction) {
        expect(reaction).not.toBeNull();
        expect(reactionOf(lines[0] ?? "")).toBe(reaction);
      }
      if (exchange.forbidPlayfulReaction) {
        expect(reaction).toBeNull();
      }

      for (const bubble of bubbles) {
        expect(bubble.length).toBeLessThanOrEqual(240);
        expect(bubble).not.toMatch(/^#+\s/m);
        for (const pattern of BOT_CLICHES) {
          expect(bubble).not.toMatch(pattern);
        }
        for (const leak of TOOL_LEAKS) {
          expect(bubble).not.toMatch(leak);
        }
      }
    }
  });
});
