import type { DemoScene } from "../lib/demo.ts";
import { addTheirEvent, demoData } from "./backend.ts";
import { refreshDemo } from "./client.ts";
import { TASK_ID } from "./data.ts";
import { type Stage, visible } from "./stage.ts";

/** What each demo shows, played on the real app. */

export interface Scene {
  readonly to: string;
  /** Roughly how long the script takes, for the progress bar. */
  readonly seconds: number;
  /** Preferences the visitor would have set earlier. */
  readonly storage?: Readonly<Record<string, string>>;
  readonly play: (stage: Stage) => Promise<void>;
}

const taskTitle = (id: string) => demoData().tasks.find((task) => task.id === id)?.title ?? "";
const settle = (id: string) => `[aria-label='Settle "${taskTitle(id).replaceAll("'", "\\'")}"']`;
const checkIn = (title: string) => `[aria-label^='Check in "${title}"']`;
const button = (text: string) => visible("button", text);
const tab = (text: string) => visible('[role="tab"], [role="radio"], button', text);

const tellTibo = async (stage: Stage, text: string) => {
  await stage.type('textarea[aria-label="Message"]', text);
  await stage.click('button[aria-label="Send"]');
};

const startSession = async (stage: Stage, label: string) => {
  await stage.click(visible("button", "Start"));
  await stage.wait(700);
  await stage.type('input[aria-label="Label, optional"]', label);
  await stage.click('form:has(input[aria-label="Label, optional"]) button[type="submit"]');
};

export const SCENES: Record<DemoScene, Scene> = {
  day: {
    to: "/now",
    seconds: 25,
    play: async (stage) => {
      await stage.wait(900);
      await stage.click(settle(TASK_ID.oauth));
      await stage.wait(1500);
      await stage.click(checkIn("Evening walk with Hannah"));
      await stage.wait(1500);
      await stage.click('button[aria-label^="Open Tibo"]');
      await stage.wait(900);
      await tellTibo(stage, "add pancake mix for saturday");
      await stage.wait(4600);
      await stage.click('button[aria-label="Close Tibo"], [data-slot="sheet-overlay"]');
      await stage.wait(900);
      await startSession(stage, "Draft the v2 changelog");
      await stage.wait(3500);
    },
  },
  plan: {
    to: "/now",
    seconds: 12,
    play: async (stage) => {
      await stage.wait(800);
      await stage.click(settle(TASK_ID.cupcakes));
      await stage.wait(1200);
      await stage.click(checkIn("Read 20 pages"));
      await stage.wait(1300);
      await stage.click(`[aria-label='Move "Ship v2 release" forward by one']`);
      await stage.wait(1300);
      await stage.click('button[aria-label="Upcoming"]');
      await stage.wait(3600);
    },
  },
  live: {
    to: "/live",
    seconds: 15,
    play: async (stage) => {
      await stage.wait(1200);
      addTheirEvent({ actor: "hannah", kind: "task_settled", title: "Pick up balloons" });
      refreshDemo(["live"]);
      await stage.wait(1900);
      await stage.type('input[aria-label^="Note for today"]', "Cupcakes secured. Nobody tell Maya.");
      await stage.click('button[aria-label="Post note"]');
      await stage.wait(1800);
      await stage.click(tab("Connections"));
      await stage.wait(1800);
      await stage.click(tab("Path"));
      await stage.wait(2600);
    },
  },
  tibo: {
    to: "/inbox",
    seconds: 18,
    play: async (stage) => {
      await stage.wait(900);
      await tellTibo(stage, "what should i do first?");
      await stage.wait(4600);
      await tellTibo(stage, "ok start a 25 min focus session");
      await stage.wait(5200);
    },
  },
  relays: {
    to: "/inbox",
    seconds: 15.5,
    storage: { "dueboard:tibo-side": "open" },
    play: async (stage) => {
      await stage.wait(900);
      await tellTibo(stage, "ask @hannah if thai works for dinner tonight");
      await stage.wait(9800);
    },
  },
  ask: {
    to: "/@rhys/ask",
    seconds: 16.5,
    play: async (stage) => {
      const ask = async (question: string) => {
        await stage.type('textarea[aria-label^="Your question about"]', question);
        await stage.click('button[aria-label="Ask"]');
        await stage.wait(3900);
      };
      await stage.wait(900);
      await ask("What does Rhys build?");
      await ask("What did Rhys buy for Leo's birthday?");
    },
  },
  "notes-sessions": {
    to: "/notes",
    seconds: 16.5,
    play: async (stage) => {
      await stage.wait(900);
      await stage.type('input[placeholder="What happened today?"]', "Leo says the bug was a dinosaur.");
      await stage.click(visible('button[type="submit"]', "Post"));
      await stage.wait(1900);
      await stage.click('a[href$="/now"]');
      await stage.wait(900);
      await startSession(stage, "Quiet hour");
      await stage.wait(3600);
    },
  },
  diary: {
    to: "/diary",
    seconds: 10.5,
    play: async (stage) => {
      await stage.wait(1500);
      await stage.scroll("main h1", 260);
      await stage.wait(1500);
      await stage.click(button("Jump to a date"));
      await stage.wait(1100);
      const { today } = demoData();
      const picked = new Date(`${today}T12:00:00`);
      picked.setDate(picked.getDate() - 2);
      const day = `[data-day="${picked.toLocaleDateString()}"], [data-day="${picked.toISOString().slice(0, 10)}"] button`;
      if (document.querySelector(day)) await stage.click(day);
      else await stage.click(button("Jump to a date"));
      await stage.wait(3200);
    },
  },
  profile: {
    to: "/@rhys",
    seconds: 10.5,
    play: async (stage) => {
      await stage.wait(1500);
      const { today } = demoData();
      const graphDay = () => {
        const cells = [...document.querySelectorAll<HTMLElement>('[aria-label^="Days of the last year"] button')];
        return cells.filter((cell) => !cell.ariaLabel?.includes(today)).at(-4);
      };
      await stage.click(graphDay);
      await stage.wait(1600);
      await stage.scroll("main h1", 420);
      await stage.wait(2600);
      await stage.scroll("main h1", -900);
      await stage.wait(1500);
    },
  },
};
