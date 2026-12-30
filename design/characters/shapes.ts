/* Shapes on the drawing grid; x runs from the middle, y from the top. */
const { abs, hypot, max } = Math;
export type Test = (x: number, y: number) => boolean;
export const slab =
  (cx: number, cy: number, hx: number, hy: number, r = 0): Test =>
  (x, y) =>
    hypot(max(0, abs(x - cx) - hx + r), max(0, abs(y - cy) - hy + r)) < r + 0.01 ||
    (abs(x - cx) < hx && abs(y - cy) < hy && r === 0);
export const oval =
  (cx: number, cy: number, rx: number, ry = rx): Test =>
  (x, y) =>
    hypot((x - cx) / rx, (y - cy) / ry) < 1;
export const any =
  (...t: Test[]): Test =>
  (x, y) =>
    t.some((f) => f(x, y));
export const both =
  (t: Test): Test =>
  (x, y) =>
    t(abs(x), y);
export const all =
  (...t: Test[]): Test =>
  (x, y) =>
    t.every((f) => f(x, y));
