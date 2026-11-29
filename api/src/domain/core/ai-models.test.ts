import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MODEL_FAMILY,
  effectiveFamily,
  isFamilyAvailable,
  MODEL_FAMILIES,
  MODEL_FAMILY_INFO,
  modelForFamily,
} from "./ai-models.ts";

describe("model families", () => {
  test("the default family is one users can pick", () => {
    expect(isFamilyAvailable(DEFAULT_MODEL_FAMILY)).toBe(true);
  });

  test("a family that's turned off, or none at all, falls back to the default", () => {
    for (const family of MODEL_FAMILIES) {
      expect(effectiveFamily(family)).toBe(isFamilyAvailable(family) ? family : DEFAULT_MODEL_FAMILY);
    }
    expect(effectiveFamily(null)).toBe(DEFAULT_MODEL_FAMILY);
    expect(modelForFamily(undefined)).toBe(MODEL_FAMILY_INFO[DEFAULT_MODEL_FAMILY].model);
  });
});
