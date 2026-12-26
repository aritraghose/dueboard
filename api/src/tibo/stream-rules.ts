import { APICallError, RetryError } from "ai";

/** Tries after the first when the model drops out partway. The SDK retries requests that never start. */
export const STREAM_RETRIES = 2;

/** What a failure uses up of `STREAM_RETRIES`. A silent model costs two minutes, so it gets one more try. */
export const retryCost = (error: unknown, stalledOn: "model" | "tool" | null): number => {
  if (stalledOn === "model") return STREAM_RETRIES;
  // A tool that hangs would hang again.
  if (stalledOn === "tool") return Number.POSITIVE_INFINITY;
  // The SDK has used up its own retries, or the provider said asking again won't help.
  if (RetryError.isInstance(error)) return Number.POSITIVE_INFINITY;
  if (APICallError.isInstance(error)) return error.isRetryable ? 1 : Number.POSITIVE_INFINITY;
  const { isRetryable } = (error ?? {}) as { isRetryable?: unknown };
  return isRetryable === false ? Number.POSITIVE_INFINITY : 1;
};

export const streamRetryDelay = (spent: number) => 1000 * 3 ** (spent - 1);
