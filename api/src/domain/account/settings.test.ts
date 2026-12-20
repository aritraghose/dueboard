import { describe, expect, test } from "bun:test";
import { USER_COLOR } from "../tags/model.ts";
import { LAST_ACTIVE_STALE_MS, randomUserColor, shouldStampLastActive } from "./settings.ts";

describe("randomUserColor", () => {
  test("picks every palette color except gray", () => {
    const seen = new Set(Array.from({ length: 2000 }, randomUserColor));
    expect([...seen].sort()).toEqual([...USER_COLOR].sort());
    expect(seen.has("gray" as never)).toBe(false);
  });
});

describe("shouldStampLastActive", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");

  test("stamps when never recorded or older than the stale window", () => {
    expect(shouldStampLastActive(null, now)).toBe(true);
    expect(shouldStampLastActive(new Date(now - LAST_ACTIVE_STALE_MS), now)).toBe(true);
    expect(shouldStampLastActive(new Date(now - LAST_ACTIVE_STALE_MS - 1), now)).toBe(true);
  });

  test("skips writes when stamped recently", () => {
    expect(shouldStampLastActive(new Date(now - 60_000), now)).toBe(false);
    expect(shouldStampLastActive(new Date(now - LAST_ACTIVE_STALE_MS + 1), now)).toBe(false);
  });
});
