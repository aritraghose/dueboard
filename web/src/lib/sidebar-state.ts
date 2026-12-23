import { createIsomorphicFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { demoMenuOpen, isDemo } from "./demo.ts";

const SIDEBAR_COOKIE = "sidebar_state";

export const readSidebarOpen = createIsomorphicFn()
  .server(() => (isDemo() ? demoMenuOpen() : getCookie(SIDEBAR_COOKIE) === "true"))
  .client(() => document.cookie.split("; ").includes(`${SIDEBAR_COOKIE}=true`));
