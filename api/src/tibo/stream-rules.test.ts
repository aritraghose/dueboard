import { expect, test } from "bun:test";
import { APICallError } from "ai";
import { retryCost, STREAM_RETRIES } from "./stream-rules.ts";

const apiError = (statusCode: number) =>
  new APICallError({ message: "x", url: "x", requestBodyValues: {}, statusCode });

test("a lost connection is tried again, a refusal isn't", () => {
  expect(retryCost(new TypeError("Network connection lost."), null)).toBe(1);
  expect(retryCost(apiError(503), null)).toBe(1);
  expect(retryCost(apiError(400), null)).toBeGreaterThan(STREAM_RETRIES);
});

test("a silent model gets one more try, a hanging tool none", () => {
  const cost = retryCost(new Error("stalled"), "model");
  expect(cost).toBeLessThanOrEqual(STREAM_RETRIES);
  expect(cost * 2).toBeGreaterThan(STREAM_RETRIES);
  expect(retryCost(new Error("stalled"), "tool")).toBeGreaterThan(STREAM_RETRIES);
});
