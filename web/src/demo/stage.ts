import { scrollParent } from "./install.ts";

/** Hands for a script: finds what is on screen, then points, clicks and types the way a person would. */

export class Stopped extends Error {}

export interface Clock {
  /** Resolves after this much playing time. Rejects with `Stopped` once the script is over. */
  readonly wait: (ms: number) => Promise<void>;
}

type Target = string | (() => Element | null | undefined);

const MOVE_MS = 620;
const KEY_MS = 42;
const FIND_MS = 5000;

const isVisible = (element: Element) => {
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== "hidden";
};

/** The first visible element that matches a selector and, optionally, contains a text. */
export const visible = (selector: string, text?: string) => () =>
  [...document.querySelectorAll(selector)].find(
    (element) => isVisible(element) && (text === undefined || element.textContent?.includes(text)),
  );

const CURSOR = `<svg viewBox="0 0 20 24" width="20" height="24" aria-hidden="true"><path d="M3 2.2v16.4c0 .8.9 1.2 1.5.6l3.9-3.7 2.6 6c.2.5.8.7 1.3.5l1.7-.8c.5-.2.7-.8.5-1.3l-2.6-5.8h5.2c.8 0 1.2-1 .6-1.5L4.4 1.6C3.8 1.1 3 1.5 3 2.2Z"/></svg>`;

export function createCursor() {
  const cursor = document.createElement("div");
  cursor.className = "demo-cursor";
  cursor.setAttribute("aria-hidden", "true");
  cursor.innerHTML = CURSOR;
  return {
    show: () => {
      if (cursor.isConnected) return;
      cursor.dataset.touch = String(window.innerWidth < 768);
      cursor.style.translate = `${window.innerWidth * 0.55}px ${window.innerHeight * 0.6}px`;
      document.body.appendChild(cursor);
    },
    hide: () => cursor.remove(),
    moveTo: (x: number, y: number) => {
      cursor.style.translate = `${x}px ${y}px`;
    },
    press: (down: boolean) => {
      cursor.dataset.pressed = String(down);
    },
  };
}

export type Stage = ReturnType<typeof createStage>;

export function createStage({ wait }: Clock, cursor: ReturnType<typeof createCursor>) {
  const find = async (target: Target): Promise<HTMLElement> => {
    const look = typeof target === "string" ? visible(target) : target;
    for (let waited = 0; waited < FIND_MS; waited += 60) {
      const element = look();
      if (element instanceof HTMLElement) return element;
      await wait(60);
    }
    throw new Error(`The demo couldn't find ${target}`);
  };

  const reveal = async (element: HTMLElement) => {
    const scroller = scrollParent(element);
    if (!scroller) return;
    const box = element.getBoundingClientRect();
    const frame =
      scroller === document.scrollingElement
        ? { top: 0, bottom: window.innerHeight }
        : scroller.getBoundingClientRect();
    if (box.top >= frame.top + 8 && box.bottom <= frame.bottom - 8) return;
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    await wait(450);
  };

  const pointAt = async (target: Target) => {
    const element = await find(target);
    cursor.show();
    await reveal(element);
    const place = () => {
      const box = element.getBoundingClientRect();
      const wide = box.width > 260;
      cursor.moveTo(box.left + (wide ? Math.min(140, box.width / 3) : box.width / 2), box.top + box.height / 2);
    };
    place();
    await wait(MOVE_MS);
    if (!element.isConnected) return find(target);
    return element;
  };

  const click = async (target: Target) => {
    const element = await pointAt(target);
    const init = { bubbles: true, cancelable: true, composed: true, button: 0 };
    const pointer = { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true };
    cursor.press(true);
    element.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, buttons: 1 }));
    element.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
    await wait(110);
    cursor.press(false);
    element.dispatchEvent(new PointerEvent("pointerup", pointer));
    element.dispatchEvent(new MouseEvent("mouseup", init));
    element.click();
    return element;
  };

  const type = async (target: Target, text: string) => {
    const field = await click(target);
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
    field.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
    await wait(200);
    for (let length = 1; length <= text.length; length++) {
      setValue.call(field, text.slice(0, length));
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      await wait(text[length - 1] === " " ? KEY_MS * 1.6 : KEY_MS);
    }
    await wait(350);
  };

  const scroll = async (target: Target, distance: number) => {
    const element = await find(target);
    const scroller = scrollParent(element);
    scroller?.scrollBy({ top: distance, behavior: "smooth" });
    await wait(900);
  };

  return { wait, find, pointAt, click, type, scroll };
}
