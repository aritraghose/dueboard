/* People whose head is a screen: tinted glass from hairline to jaw, with hair falling over it.
   The body is drawn once with the screen off; the face is drawn live on top (web/src/lib/character-faces.ts),
   so it can change with what they are doing. */
import type { Plate } from "./relief";
import { all, any, both, oval, slab, type Test } from "./shapes";

/** A square window onto the drawing: `size` cells wide, starting at row `top`. */
export const FORMS = {
  bust: { size: 50, top: -1 },
  head: { size: 50, top: -5 },
  whole: { size: 61, top: -1 },
  /** The bust with less room around it: what the app shows, in character-mark.tsx. */
  avatar: { size: 46, top: 3 },
};
export type Form = keyof typeof FORMS;
type Colors = Record<string, string>;

const { abs, max } = Math;
/** The head itself, x from the middle, y from the top. */
const HEAD = slab(0, 23.5, 15.6, 13.6, 9);
const POTATO = any(oval(-1.5, 22, 17.4, 14.5), oval(2.5, 25, 15.6, 12.6));
const shift =
  (t: Test, dx: number, dy: number): Test =>
  (x, y) =>
    t(x - dx, y - dy);

export function draw(name: string, form: Form, c: Colors): Plate[] {
  const { size, top } = FORMS[form];
  const put = (t: Test, color: string, height: number, more: Partial<Plate> = {}): Plate => ({
    cells: Array.from({ length: size }, (_, y) =>
      Array.from({ length: size }, (_, x) => t(x + 0.5 - size / 2, y + 0.5 + top)),
    ),
    color,
    top: height,
    round: 0.9,
    puff: 0.7,
    gloss: 0.35,
    soften: 0.3,
    ...more,
  });
  const flat = { round: 0.45, puff: 0 };
  const strands = { round: 1, puff: 0.5, gloss: 0.5 };
  const head = (shape = HEAD) => put(shape, c.glass, 4, { round: 2, puff: 1.2, gloss: 0.7, glass: "plain" });

  const whole = form === "whole";
  const bare = form === "head";
  const torso = whole ? slab(0, 43, 9.6, 6.4, 3) : slab(0, 42.4, 12, 5, 4);
  const arm = whole ? slab(12, 43.2, 2.7, 7, 2.2) : slab(13.4, 42.8, 3, 4.6, 2);
  const legs = whole
    ? [
        put(both(slab(4.5, 51, 3.5, 4)), c.legs, 1.6),
        put(both(slab(5, 55.4, 4.5, 2.2, 1.5)), c.shoes, 2.2),
        put(both(slab(5, 57, 4.5, 0.6)), c.soles, 2.4, flat),
      ]
    : [];
  const neck = put(slab(0, 37.4, 4, 2.5), c.skin, 2.2);
  const above =
    (row: number): Test =>
    (_x, y) =>
      y < row;
  const below =
    (row: number): Test =>
    (_x, y) =>
      y > row;
  /** Both arms, sleeved down to `row`. */
  const arms = (sleeve: string, row: number) => [
    put(both(arm), c.skin, 2.6),
    put(all(both(arm), above(row)), sleeve, 3.6, { gloss: c.matte ? 0 : 0.35 }),
  ];
  const phone = (hand: string) => [
    put(slab(16, 39, 3.4, 5.4, 1), c.phone, 6, { round: 0.6, puff: 0 }),
    put(slab(16, 38.5, 2, 3.6), c.phoneLight, 6.4, { ...flat, glow: 0.8 }),
    put(slab(16, 44, 3, 2, 1), hand, 7),
  ];

  if (name === "tibo") {
    // Soft hair swept from a low part, longer at the temples.
    const crown = any(slab(0, 19, 17.4, 14.5, 12), slab(-3, 6, 9, 2.4, 2));
    return [
      put(all(crown, above(24)), c.hair, 2.4, { round: 1.3 }),
      ...(bare
        ? []
        : [
            ...legs,
            ...arms(c.tee, 45),
            put(torso, c.tee, 3),
            neck,
            put(
              all(slab(0, 38.6, 5.4, 1.7), (x, y) => y > 39 || abs(x) > 4),
              c.trim,
              4,
              flat,
            ),
          ]),
      head(),
      put(
        any(
          all(crown, (x, y) => y < 14 + 0.016 * (x - 6) ** 2 - ((x + 40) % 6 < 1 && x < 4 ? 1 : 0)),
          both(slab(16, 20, 1.5, 5, 1)),
        ),
        c.hair,
        5.4,
        strands,
      ),
      put(any(slab(-6, 8, 4, 0.6), slab(-10.5, 9.4, 1.5, 0.6), slab(9.5, 9.4, 1.5, 0.6)), c.hairLight, 7, flat),
    ];
  }

  /** A chin-length bob: the part behind the head, then the fringe and locks in front of it.
      `side` is where the part sits: -1 left, 1 right. */
  const BOB = slab(0, 21, 18.4, 17, 13);
  const bobBack = put(
    all(any(BOB, both(slab(16.2, 29, 3.4, 7, 2.4))), (x, y) => y < 33 || abs(x) > 12),
    c.hair,
    2.2,
    { round: 1.4, gloss: 0.5 },
  );
  const bobFront = (side: number) => [
    put(
      any(
        all(BOB, (x, y) => y < 14 + 0.015 * (x - side * 6) ** 2 - ((x + 40) % 6 < 1 && x * side < 3 ? 1 : 0)),
        both(slab(16.6, 25, 2, 9.4, 1.6)),
      ),
      c.hair,
      5.4,
      strands,
    ),
    put(
      any(slab(-side * 4, 7, 4, 0.6), slab(-side * 9, 8.4, 1.4, 0.6), slab(side * 9, 9.4, 2, 0.6)),
      c.hairLight,
      7,
      flat,
    ),
  ];

  if (name === "tometo") {
    return [
      bobBack,
      ...(bare
        ? []
        : [
            ...legs,
            ...arms(c.shirt, whole ? 47 : 60),
            put(torso, c.shirt, 3),
            put(any(all(torso, below(42)), slab(0, 42, 6, 3)), c.denim, 3.8, { puff: 0.3 }),
            put(both(slab(7, 40, 1, 2.6)), c.denim, 4, flat),
            put(both(slab(6, 41, 1, 1)), c.button, 4.8, flat),
            put(both(slab(3, 38.6, 3, 1.4, 1)), c.shirt, 4.6, { round: 0.6, puff: 0 }),
          ]),
      head(),
      ...bobFront(-1),
      put(any(slab(-13, 11.5, 2, 0.6), slab(-14, 13.5, 2, 0.6)), c.clip, 7, { round: 0.6, puff: 0.1 }),
      ...(bare ? [] : phone(c.skin)),
    ];
  }

  if (name === "poteto") {
    const bow: Test = (x, y) =>
      (abs(x) < 4 && abs(x) > 1 && abs(y) < 2) ||
      (abs(x) < 5 && abs(x) > 3 && abs(y) < 3) ||
      (abs(x) < 1.5 && abs(y) < 1.2);
    return [
      bobBack,
      ...(bare
        ? []
        : [
            // A puff-sleeved dress; standing, it flares into a skirt.
            ...legs,
            put(torso, c.dress, 3),
            ...(whole
              ? [
                  put((x, y) => y > 42 && y < 53 && abs(x) < 8.6 + (y - 42) * 0.5, c.dress, 3.2, { puff: 1 }),
                  put((x, y) => y > 51 && y < 53 && abs(x) < 8.6 + (y - 42) * 0.5, c.cream, 4.6, flat),
                ]
              : []),
            put(both(arm), c.skin, 4),
            put(both(oval(whole ? 11.5 : 12.8, 40.4, 3.8, 3.4)), c.dress, 5, { round: 1, puff: 0.5 }),
            put(both(slab(3.6, 38.8, 3.4, 1.6, 1)), c.cream, 5.2, { round: 0.6, puff: 0 }),
            put((x, y) => abs(x) < 1 && ((y > 41 && y < 42) || (y > 43 && y < 44)), c.cream, 5, flat),
          ]),
      head(POTATO),
      put(
        any(slab(-11.5, 21.5, 1, 1), slab(11, 20, 1, 1), slab(9.5, 32, 1, 1), slab(-7, 33, 1.6, 0.6)),
        c.spot,
        5.6,
        flat,
      ),
      ...bobFront(1),
      put(shift(bow, 12, 10.5), c.accent, 7.4, { round: 0.8, puff: 0.4 }),
      put(slab(12, 10.5, 1.1, 1.6), c.cream, 8.4, flat),
    ];
  }

  const matte = { gloss: 0, puff: 0.4 };
  // Short, combed back from a side part.
  const neat = slab(0, 19.5, 16.8, 15, 11);
  return [
    put(all(neat, above(22)), c.hair, 2.4, { round: 1.3 }),
    ...(bare
      ? []
      : [
          ...legs,
          ...arms(c.jacket, whole ? 48 : 60),
          put(torso, c.shirt, 2.8, { gloss: 0.1 }),
          put(
            (x, y) => abs(x) < 0.8 && (whole ? [41, 44, 47] : [42, 45]).some((r) => y > r && y < r + 1),
            c.shade,
            3.7,
            flat,
          ),
          put(
            all(torso, (x) => abs(x) > 3.4),
            c.jacket,
            4.2,
            matte,
          ),
          neck,
          put(
            both((x, y) => y > 37 && y < 41 && x > (y - 37) * 0.3 && x < 5 - (y - 37) * 0.5),
            c.shirt,
            4.8,
            { round: 0.6, puff: 0, gloss: 0.1 },
          ),
          // Lapels, a shade lighter so the black still shows its folds.
          put(
            both((x, y) => y > 38 && y < 44 && x > 3.4 && x < 7 - max(0, y - 40) * 0.8),
            c.lapel,
            5.2,
            { round: 0.6, puff: 0, gloss: 0 },
          ),
        ]),
    head(),
    put(
      any(
        all(neat, (x, y) => y < 13.4 + 0.012 * x * x),
        both(slab(15.6, 18.5, 1.5, 4.5, 1)),
      ),
      c.hair,
      5.2,
      strands,
    ),
    put((x, y) => y > 6 && y < 12 && abs(x - 7.5) < 0.6, c.part, 6.6, flat),
    // Comb lines, all running away from the part.
    put(
      any(slab(-3, 7.5, 5, 0.6), slab(-6, 9.5, 5, 0.6), slab(-9, 11.5, 4, 0.6), slab(11, 9.5, 1.5, 0.6)),
      c.hairLight,
      6.6,
      flat,
    ),
  ];
}

const BLACK = { hair: "#2d2733", hairLight: "#6a5a72" };
const POTETO = {
  ...BLACK,
  skin: "#ffd0a8",
  accent: "#ff7d3a",
  dress: "#ff8636",
  cream: "#fff3df",
  glass: "#ffe78f",
  spot: "#e3b953",
  legs: "#ffd0a8",
  shoes: "#fff3df",
  soles: "#ff8636",
};
const PIXEL = {
  ...BLACK,
  skin: "#f3b98d",
  part: "#17141c",
  shirt: "#b4b8be",
  shade: "#7d828b",
  jacket: "#232327",
  lapel: "#38383f",
  matte: "yes",
  glass: "#d2f7f0",
  legs: "#5a6072",
  shoes: "#fffaf0",
  soles: "#2fb3a0",
};
/** Every look, by picture name: who draws it and in which colors. */
export const LOOKS: Record<string, { who: string; colors: Colors }> = {
  tibo: {
    who: "tibo",
    colors: {
      ...BLACK,
      skin: "#f7c49a",
      glass: "#d2e2ff",
      tee: "#11172f",
      trim: "#252f57",
      legs: "#a9b1c6",
      shoes: "#fffaf0",
      soles: "#ff7a35",
    },
  },
  tometo: {
    who: "tometo",
    colors: {
      hair: "#cf3527",
      hairLight: "#ff7f66",
      skin: "#dd9c69",
      glass: "#ff9b80",
      clip: "#fff3dc",
      shirt: "#fff3dc",
      denim: "#3f58a6",
      button: "#ffcb3d",
      phone: "#333a63",
      phoneLight: "#ffe0a3",
      legs: "#3f58a6",
      shoes: "#cf3527",
      soles: "#fff3dc",
    },
  },
  poteto: { who: "poteto", colors: POTETO },
  pixel: { who: "pixel", colors: PIXEL },
};
