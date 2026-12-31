/* What a character's screen shows. Each face returns the lit cells for a moment in time, in seconds:
   `main` in the character's face color and `soft` in their cheek color. Cells sit on the grid their
   body is drawn on (design/characters): x from -12 to 11 around the middle, y from 19 to 33. */

export type Cell = readonly [x: number, y: number];
export interface FaceCells {
  readonly main: readonly Cell[];
  readonly soft: readonly Cell[];
}
interface FaceDrawing {
  /** The moment to show when the face doesn't move. */
  readonly still: number;
  cells(t: number, loud?: number): FaceCells;
}

const art = (x0: number, y0: number, rows: readonly string[]): Cell[] =>
  rows.flatMap((row, y) => [...row].flatMap((c, x): Cell[] => (c === "#" ? [[x0 + x, y0 + y]] : [])));
const bar = (x: number, y: number, w: number, h: number): Cell[] =>
  Array.from({ length: Math.max(0, w) * Math.max(0, h) }, (_, i): Cell => [x + (i % w), y + Math.floor(i / w)]);

const CHEEKS = [...bar(-11, 28, 2, 1), ...bar(9, 28, 2, 1)];
const OPEN = [".##.", "####", "####", "####", ".##."];
const HAPPY = [".##.", "#..#", "#..#"];
const CROSSED = ["#..#", ".##.", ".##.", "#..#"];
const STAR = ["...#...", "..###..", "#######", ".#####.", ".#####.", ".##.##."];
const SMILE = art(-4, 28, ["##....##", ".######.", "..####.."]);
const GRIN = ["######", "######", ".####."];
const GLASS = [
  "..####...",
  ".#....#..",
  "#......#.",
  "#......#.",
  "#......#.",
  ".#....#..",
  "..####...",
  "......##.",
  ".......##",
  "........#",
];
const CLOCK = art(-6, 20, [
  "...######...",
  ".##......##.",
  ".#........#.",
  "#..........#",
  "#..........#",
  "#..........#",
  "#..........#",
  "#..........#",
  "#..........#",
  ".#........#.",
  ".##......##.",
  "...######...",
]);
const TICK: readonly Cell[] = Array.from({ length: 13 }, (_, i): Cell => [i - 7, i < 5 ? 25 + i : 33 - i]);

const eyes = (rows: readonly string[], dx = 0, y = 21) => [...art(-8 + dx, y, rows), ...art(4 + dx, y, rows)];
const blink = (t: number, dx = 0) => (t % 3.4 > 3.22 ? [...bar(-8, 23, 4, 1), ...bar(4, 23, 4, 1)] : eyes(OPEN, dx));

export const FACES = {
  idle: {
    still: 0,
    cells: (t) => ({ main: [...blink(t, t % 8 > 5 && t % 8 < 6.4 ? 1 : 0), ...SMILE], soft: CHEEKS }),
  },
  listening: {
    still: 0.4,
    cells: (t) => ({
      main: [...blink(t).map(([x, y]): Cell => [x, y - 1]), ...bar(-1, 28, 2, 3)],
      soft: [8, 10].flatMap((x, i) => {
        const h = Math.sin(t * 6 - i * 1.6) > 0 ? 1 : 0;
        return [...bar(x, 29 - h, 1, h * 2 + 1), ...bar(-x - 1, 29 - h, 1, h * 2 + 1)];
      }),
    }),
  },
  thinking: {
    still: 0.3,
    cells: (t) => ({
      main: [0, 1, 2].flatMap((i) =>
        bar(-9 + i * 7, 25 - Math.round(2.4 * Math.max(0, Math.sin(t * 5 - i * 0.9))), 4, 4),
      ),
      soft: [],
    }),
  },
  talking: {
    still: 0.55,
    cells: (t, loud) => ({
      main: [-10, -7, -4, -1, 2, 5, 8].flatMap((x, i) => {
        const swing = Math.abs(Math.sin(t * 6 + i * 1.9) * Math.cos(t * 2.3 + i)) ** (loud === undefined ? 1 : 0.5);
        const h = 1 + Math.round((6 - Math.abs(i - 3) * 1.3) * swing * (loud ?? 1));
        return bar(x, 26 - h, 2, h * 2);
      }),
      soft: [],
    }),
  },
  searching: {
    still: 0,
    cells: (t) => {
      const x = Math.round(-5 + 4 * Math.sin(t * 2));
      const y = Math.round(20 + Math.sin(t * 4));
      const lines = [
        ...bar(-11, 22, 3, 1),
        ...bar(-11, 26, 2, 1),
        ...bar(-11, 30, 4, 1),
        ...bar(8, 22, 3, 1),
        ...bar(9, 26, 2, 1),
        ...bar(7, 30, 4, 1),
      ];
      return {
        main: art(x, y, GLASS),
        soft: lines.filter(([a, b]) => a < x - 1 || a > x + 9 || b < y - 1 || b > y + 10),
      };
    },
  },
  writing: {
    still: 2.6,
    cells: (t) => {
      const main: Cell[] = [];
      let left = Math.floor((t % 5) * 14);
      let pen: Cell = [-9, 20];
      [16, 12, 14, 7].forEach((length, i) => {
        const w = Math.max(0, Math.min(length, left));
        if (left >= 0) pen = [-9 + w, 20 + i * 3];
        main.push(...bar(-9, 21 + i * 3, w, 1));
        left -= length;
      });
      return { main, soft: t % 0.7 < 0.45 ? bar(pen[0] + 1, pen[1], 1, 3) : [] };
    },
  },
  listing: {
    still: 1.9,
    cells: (t) => {
      const main: Cell[] = [];
      const soft: Cell[] = [];
      [13, 9, 11].forEach((length, i) => {
        const y = 20 + i * 5;
        const ticked = t % 4 > 0.6 + i * 0.8;
        main.push(...(ticked ? bar(-10, y, 4, 4) : art(-10, y, ["####", "#..#", "#..#", "####"])));
        (ticked ? soft : main).push(...bar(-4, y + 1, length, 2));
      });
      return { main, soft };
    },
  },
  scheduling: {
    still: 0.8,
    cells: (t) => {
      const turn = (Math.floor(t * 4) % 8) * (Math.PI / 4);
      const dx = Math.round(Math.sin(turn));
      const dy = Math.round(-Math.cos(turn));
      return {
        main: [...CLOCK, ...bar(-1, 25, 2, 2), ...[1, 2, 3].map((k): Cell => [-1 + dx * k, 25 + dy * k])],
        soft: [...bar(-10, 20, 3, 1), ...bar(-11, 21, 2, 2), ...bar(7, 20, 3, 1), ...bar(9, 21, 2, 2)],
      };
    },
  },
  done: {
    still: 2,
    cells: (t) =>
      t % 4 > 1.9
        ? { main: [...eyes(HAPPY), ...art(-3, 27, GRIN)], soft: CHEEKS }
        : { main: TICK.slice(0, Math.floor((t % 4) * 18)).flatMap(([x, y]) => bar(x, y, 2, 3)), soft: [] },
  },
  cheering: {
    still: 0,
    cells: (t) => {
      const y = Math.sin(t * 6) > 0.2 ? 19 : 20;
      return { main: art(-3, 28, GRIN), soft: [...art(-10, y, STAR), ...art(3, y, STAR)] };
    },
  },
  oops: {
    still: 0,
    cells: (t) => {
      const dx = t % 2.4 < 0.5 ? Math.round(Math.sin(t * 30)) : 0;
      return { main: [...eyes(CROSSED, dx), ...art(-3 + dx, 28, [".####.", "#....#"])], soft: [] };
    },
  },
  sleeping: {
    still: 1.6,
    cells: (t) => {
      const breath = Math.floor(t * 1.4) % 4;
      return {
        main: [
          ...art(-8, 24, ["#..#", ".##."]),
          ...art(2, 24, ["#..#", ".##."]),
          ...bar(-2, 29, 2, breath > 1 ? 2 : 1),
        ],
        soft: [
          ...(breath > 0 ? art(7, 24, ["###", ".#.", "###"]) : []),
          ...(breath > 1 ? art(8, 19, ["####", "..#.", ".#..", "####"]) : []),
        ],
      };
    },
  },
} satisfies Record<string, FaceDrawing>;

export type CharacterFace = keyof typeof FACES;

/** Lit cells as one path, joining neighbors in a row so small avatars stay crisp. */
function cellPath(cells: readonly Cell[]): string {
  const sorted = [...cells].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  let path = "";
  for (let i = 0; i < sorted.length; ) {
    const [x, y] = sorted[i]!;
    let w = 1;
    while (sorted[i + w]?.[1] === y && sorted[i + w]?.[0] === x + w) w++;
    path += `M${x} ${y}h${w}v1h-${w}z`;
    i += w;
  }
  return path;
}

/** `loud`, 0 to 1, moves a talking face with a real voice. */
export function drawFace(
  face: CharacterFace,
  t: number = FACES[face].still,
  loud?: number,
): { main: string; soft: string } {
  const drawing: FaceDrawing = FACES[face];
  const { main, soft } = drawing.cells(t, loud);
  return { main: cellPath(main), soft: cellPath(soft) };
}
