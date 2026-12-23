import { createIsomorphicFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";

const COOKIE = "dueboard_simplified_now";
const MAX_AGE = 60 * 60 * 24 * 365;

/** The setting this browser last saw, so the first paint already has the right layout. */
export const readSimplifiedNow = createIsomorphicFn()
  .server(() => getCookie(COOKIE) === "true")
  .client(() => document.cookie.split("; ").includes(`${COOKIE}=true`));

export const rememberSimplifiedNow = (value: boolean) => {
  // biome-ignore lint/suspicious/noDocumentCookie: the server reads it on the next load
  document.cookie = `${COOKIE}=${value}; path=/; max-age=${MAX_AGE}; samesite=lax`;
};
