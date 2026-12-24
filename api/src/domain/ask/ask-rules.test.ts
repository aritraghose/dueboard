import { describe, expect, test } from "bun:test";
import {
  type AskGateInput,
  askGate,
  askRetentionCutoff,
  cleanAskText,
  documentText,
  groupAskThreads,
} from "./ask-rules.ts";

const open: AskGateInput = {
  found: true,
  enabled: true,
  blocked: false,
  self: false,
  used: 0,
  cap: 50,
};

describe("groupAskThreads", () => {
  const row = (id: string, minutesAgo: number, threadId: string | null, askerId: string | null = null) => ({
    id,
    threadId,
    askerId,
    createdAt: new Date(Date.UTC(2026, 0, 10, 12) - minutesAgo * 60_000),
  });
  const shape = (rows: Parameters<typeof groupAskThreads>[0]) =>
    groupAskThreads(rows).map((thread) => thread.rows.map((entry) => entry.id));

  test("keeps overlapping visits apart, latest activity first, each oldest first", () => {
    expect(shape([row("a2", 0, "a"), row("b2", 1, "b"), row("a1", 2, "a"), row("b1", 3, "b")])).toEqual([
      ["a1", "a2"],
      ["b1", "b2"],
    ]);
  });

  test("starts a new thread for the same person's later visit", () => {
    expect(shape([row("2", 0, "b", "bea"), row("1", 5, "a", "bea")])).toEqual([["2"], ["1"]]);
  });

  test("joins older rows without a thread by signed-in visitor and visit", () => {
    expect(
      shape([
        row("4", 0, null, "bea"),
        row("3", 40, null, "bea"),
        row("2", 90, null, "bea"),
        row("1", 150, null, "bea"),
      ]),
    ).toEqual([["2", "3", "4"], ["1"]]);
  });

  test("never joins logged-out rows without a thread", () => {
    expect(shape([row("2", 0, null), row("1", 1, null)])).toEqual([["2"], ["1"]]);
  });
});

describe("askGate", () => {
  test("lets a question through when everything allows it", () => {
    expect(askGate(open)).toBe("ok");
  });

  test("is off by default, for unknown owners and blocks", () => {
    expect(askGate({ ...open, enabled: false })).toBe("off");
    expect(askGate({ ...open, found: false })).toBe("off");
    expect(askGate({ ...open, blocked: true })).toBe("off");
  });

  test("the owner can preview their page, even while it's off, until its answers run out", () => {
    expect(askGate({ ...open, self: true, enabled: false })).toBe("ok");
    expect(askGate({ ...open, self: true, enabled: false, used: 150, cap: 150 })).toBe("unavailable");
  });

  test("stops at the month's cap", () => {
    expect(askGate({ ...open, used: 49 })).toBe("ok");
    expect(askGate({ ...open, used: 50 })).toBe("unavailable");
    expect(askGate({ ...open, used: 149, cap: 150 })).toBe("ok");
    expect(askGate({ ...open, used: 150, cap: 150 })).toBe("unavailable");
  });

  test("says off before anything else, so a disabled page never hints at usage", () => {
    expect(askGate({ ...open, enabled: false, used: 99 })).toBe("off");
  });
});

describe("askRetentionCutoff", () => {
  test("is 30 days back", () => {
    const now = new Date("2026-11-30T12:00:00Z");
    expect(askRetentionCutoff(now).toISOString()).toBe("2026-10-31T12:00:00.000Z");
  });
});

describe("cleanAskText", () => {
  test("trims and drops control characters but keeps newlines", () => {
    expect(cleanAskText("  hi\u0000 there\u0007\nnext  ")).toBe("hi there\nnext");
  });
});

describe("documentText", () => {
  test("drops the converter's headings and metadata, keeps the content", () => {
    const converted = [
      "# cv.pdf",
      "## Metadata",
      "- PDFFormatVersion=1.4",
      "- Title=CV",
      "",
      "## Contents",
      "### Page 1",
      "Bea Kim — Product designer",
      "",
      "",
      "",
      "### Page 2",
      "Experience: 6 years",
    ].join("\n");
    expect(documentText(converted, 1000)).toEqual({
      text: "Bea Kim — Product designer\n\nExperience: 6 years",
      truncated: false,
    });
  });

  test("drops the title line for names with spaces too", () => {
    expect(documentText("# Sam test CV.pdf\nSam Rivera - Test CV", 1000).text).toBe("Sam Rivera - Test CV");
  });

  test("cuts long text and says so", () => {
    expect(documentText("a".repeat(50), 20)).toEqual({ text: "a".repeat(20), truncated: true });
  });
});
