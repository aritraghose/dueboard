import { ASK_AGENT, ASK_QUESTION_PATH, type AskExchange, type AskResponse, type AskThread } from "@dueboard/api/ask";
import {
  TIBO_ACTIVITY_PATH,
  TIBO_AGENT,
  TIBO_FILES_PATH,
  TIBO_MEMORIES_PATH,
  type TiboMemoryPatch,
} from "@dueboard/api/tibo";
import { THEME_STORAGE_KEY } from "../components/theme-provider.tsx";
import { DEMO_BASE, demoMenuOpen } from "../lib/demo.ts";
import { later } from "./pause.ts";
import { demoMemories } from "./tibo.ts";

/**
 * Cuts the demo off from the visitor's own Dueboard, which shares this origin: its preferences and cookies stay
 * in memory, and no request reaches an account.
 */

const memory = new Map<string, string>();
let cookies = new Map<string, string>();
let exchanges: AskExchange[] = [];
let memories = demoMemories();

export function resetBrowserState() {
  memory.clear();
  cookies = new Map(demoMenuOpen() ? [["sidebar_state", "true"]] : []);
  exchanges = [];
  memories = demoMemories();
}

function isolateStorage() {
  const real = window.localStorage;
  const storage: Storage = {
    get length() {
      return memory.size;
    },
    key: (index) => [...memory.keys()][index] ?? null,
    // The theme is shared, so the demo always matches the page around it.
    getItem: (key) => (key === THEME_STORAGE_KEY ? real.getItem(key) : (memory.get(key) ?? null)),
    setItem: (key, value) => {
      if (key === THEME_STORAGE_KEY) real.setItem(key, value);
      else memory.set(key, String(value));
    },
    removeItem: (key) => void memory.delete(key),
    clear: () => memory.clear(),
  };
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    set: (line: string) => {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    },
  });
}

const ASK_ANSWERS: readonly { readonly matches: RegExp; readonly answer: string }[] = [
  {
    matches: /build|work|do for/i,
    answer: "Rhys builds developer tools, and **v2** ships this month. I've been dying for someone to ask.",
  },
  { matches: /session|focus|today|now/i, answer: "Rhys spent 25 minutes on webhook retries earlier today." },
];

const ASK_UNKNOWN = "I don't know that one. You could reach out to @rhys directly.";

async function askAgent(route: string | undefined, request: Request): Promise<Response> {
  if (route !== ASK_QUESTION_PATH) {
    return Response.json({ exchanges, needsVerification: false, siteKey: "" } satisfies AskThread);
  }
  const { question } = (await request.json()) as { question: string };
  const asked = exchanges;
  await new Promise<void>((resolve) => later(1500, resolve));
  // The demo was reset while this was being answered.
  if (exchanges !== asked) return unavailable();
  const answer = ASK_ANSWERS.find(({ matches }) => matches.test(question))?.answer ?? ASK_UNKNOWN;
  const exchange = { id: crypto.randomUUID(), question, answer, createdAt: Date.now() };
  exchanges = [...exchanges, exchange];
  return Response.json({ ok: true, exchange } satisfies AskResponse);
}

async function tiboAgent(route: string | undefined, id: string | undefined, request: Request): Promise<Response> {
  if (route === TIBO_MEMORIES_PATH) {
    const current = memories.find((entry) => entry.id === id);
    if (request.method === "GET") return Response.json({ memories });
    if (!current) return unavailable();
    if (request.method === "DELETE") {
      memories = memories.filter((entry) => entry !== current);
      return Response.json({ ok: true });
    }
    const patch = (await request.json()) as TiboMemoryPatch;
    const saved = { ...current, ...patch, source: "user_edit" as const, updatedAt: Date.now() };
    memories = memories.map((entry) => (entry === current ? saved : entry));
    return Response.json({ memory: saved });
  }
  if (request.method !== "GET") return unavailable();
  if (route === TIBO_ACTIVITY_PATH) return Response.json({ threads: [], hasMore: false });
  if (route === TIBO_FILES_PATH) return Response.json({ files: [] });
  return unavailable();
}

const unavailable = () => new Response("Not available in the demo", { status: 403 });

const PRIVATE = ["/api/", "/rpc", "/agents/", "/_serverFn"];

function isolateNetwork() {
  const realFetch = window.fetch.bind(window);
  const demoFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.origin !== window.location.origin || !PRIVATE.some((prefix) => url.pathname.startsWith(prefix))) {
      return realFetch(input, init);
    }
    const [, root, agent, , route, id] = url.pathname.split("/");
    if (root !== "agents") return unavailable();
    const request = new Request(input instanceof Request ? input : url, init);
    if (agent === ASK_AGENT) return askAgent(route, request);
    if (agent === TIBO_AGENT) return tiboAgent(route, id, request);
    return unavailable();
  };
  window.fetch = demoFetch as typeof fetch;
}

/** A script playing in the background must not scroll the page around it or take the keyboard from it. */
function isolateFocus() {
  const { focus } = HTMLElement.prototype;
  HTMLElement.prototype.focus = function (options) {
    if (document.hasFocus()) focus.call(this, { ...options, preventScroll: true });
  };
  Element.prototype.scrollIntoView = function (options) {
    const scroller = scrollParent(this);
    if (!scroller) return;
    const box = this.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    const { block = "start", behavior } = typeof options === "object" ? options : {};
    const offset =
      block === "center"
        ? box.top + box.height / 2 - (frame.top + frame.height / 2)
        : block === "end" || (block === "nearest" && box.bottom > frame.bottom)
          ? box.bottom - frame.bottom
          : block === "nearest" && box.top >= frame.top
            ? 0
            : box.top - frame.top;
    scroller.scrollBy({ top: offset, ...(behavior ? { behavior } : {}) });
  };
}

export function scrollParent(element: Element): Element | null {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return document.scrollingElement;
}

export function installDemo() {
  resetBrowserState();
  isolateStorage();
  isolateNetwork();
  if (window.parent !== window) {
    isolateFocus();
    // Moving around the demo must not add steps to the visitor's Back button.
    window.history.pushState = window.history.replaceState.bind(window.history);
  }
  // A copy of the demo that is being left shouldn't come back half-played.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.replace(`${DEMO_BASE}/now`);
  });
}
