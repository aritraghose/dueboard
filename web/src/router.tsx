import { createRouter } from "@tanstack/react-router";
import { DefaultCatchBoundary } from "./components/default-catch-boundary.tsx";
import { NotFound } from "./components/not-found.tsx";
import { DEMO_BASE, isDemo, isDemoPath } from "./lib/demo.ts";
import { routeTree } from "./routeTree.gen";

/** Serves the whole app a second time under `/demo`, for the landing page. */
const demoRewrite = {
  input: ({ url }: { url: URL }) => {
    if (isDemoPath(url.pathname)) url.pathname = url.pathname.slice(DEMO_BASE.length) || "/";
    return url;
  },
  output: ({ url }: { url: URL }) => {
    if (!isDemoPath(url.pathname)) url.pathname = `${DEMO_BASE}${url.pathname}`;
    return url;
  },
};

const createAppRouter = (demo: boolean) =>
  createRouter({
    routeTree,
    scrollRestoration: !demo,
    defaultErrorComponent: DefaultCatchBoundary,
    defaultNotFoundComponent: NotFound,
    ...(demo ? { rewrite: demoRewrite } : {}),
  });

export async function getRouter() {
  const demo = isDemo();
  if (!demo || typeof window === "undefined") return createAppRouter(demo);
  const { installDemo } = await import("./demo/install.ts");
  installDemo();
  const router = createAppRouter(demo);
  const { startDirector } = await import("./demo/director.ts");
  startDirector(router);
  return router;
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
