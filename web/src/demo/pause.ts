/** Time for the demo's made-up replies. It stands still while the demo is paused. */

const STEP_MS = 50;
let paused = false;

export const setRepliesPaused = (next: boolean) => {
  paused = next;
};

/** Runs `then` after this much unpaused time. Returns a function that cancels it. */
export function later(ms: number, then: () => void): () => void {
  let left = ms;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    if (!paused) left -= now - last;
    last = now;
    if (left > 0) return;
    clearInterval(timer);
    then();
  }, STEP_MS);
  return () => clearInterval(timer);
}
