// biome-ignore-all format: built by draw.ts from web/src/lib/character-faces.ts
(() => {

  // web/src/lib/character-faces.ts
  var art = (x0, y0, rows) => rows.flatMap((row, y) => [...row].flatMap((c, x) => c === "#" ? [[x0 + x, y0 + y]] : []));
  var bar = (x, y, w, h) => Array.from({ length: Math.max(0, w) * Math.max(0, h) }, (_, i) => [x + i % w, y + Math.floor(i / w)]);
  var CHEEKS = [...bar(-11, 28, 2, 1), ...bar(9, 28, 2, 1)];
  var OPEN = [".##.", "####", "####", "####", ".##."];
  var HAPPY = [".##.", "#..#", "#..#"];
  var CROSSED = ["#..#", ".##.", ".##.", "#..#"];
  var STAR = ["...#...", "..###..", "#######", ".#####.", ".#####.", ".##.##."];
  var SMILE = art(-4, 28, ["##....##", ".######.", "..####.."]);
  var GRIN = ["######", "######", ".####."];
  var GLASS = [
    "..####...",
    ".#....#..",
    "#......#.",
    "#......#.",
    "#......#.",
    ".#....#..",
    "..####...",
    "......##.",
    ".......##",
    "........#"
  ];
  var CLOCK = art(-6, 20, [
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
    "...######..."
  ]);
  var TICK = Array.from({ length: 13 }, (_, i) => [i - 7, i < 5 ? 25 + i : 33 - i]);
  var eyes = (rows, dx = 0, y = 21) => [...art(-8 + dx, y, rows), ...art(4 + dx, y, rows)];
  var blink = (t, dx = 0) => t % 3.4 > 3.22 ? [...bar(-8, 23, 4, 1), ...bar(4, 23, 4, 1)] : eyes(OPEN, dx);
  var FACES = {
    idle: {
      still: 0,
      cells: (t) => ({ main: [...blink(t, t % 8 > 5 && t % 8 < 6.4 ? 1 : 0), ...SMILE], soft: CHEEKS })
    },
    listening: {
      still: 0.4,
      cells: (t) => ({
        main: [...blink(t).map(([x, y]) => [x, y - 1]), ...bar(-1, 28, 2, 3)],
        soft: [8, 10].flatMap((x, i) => {
          const h = Math.sin(t * 6 - i * 1.6) > 0 ? 1 : 0;
          return [...bar(x, 29 - h, 1, h * 2 + 1), ...bar(-x - 1, 29 - h, 1, h * 2 + 1)];
        })
      })
    },
    thinking: {
      still: 0.3,
      cells: (t) => ({
        main: [0, 1, 2].flatMap((i) => bar(-9 + i * 7, 25 - Math.round(2.4 * Math.max(0, Math.sin(t * 5 - i * 0.9))), 4, 4)),
        soft: []
      })
    },
    talking: {
      still: 0.55,
      cells: (t) => ({
        main: [-10, -7, -4, -1, 2, 5, 8].flatMap((x, i) => {
          const swing = Math.abs(Math.sin(t * 6 + i * 1.9) * Math.cos(t * 2.3 + i));
          const h = 1 + Math.round((6 - Math.abs(i - 3) * 1.3) * swing);
          return bar(x, 26 - h, 2, h * 2);
        }),
        soft: []
      })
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
          ...bar(7, 30, 4, 1)
        ];
        return {
          main: art(x, y, GLASS),
          soft: lines.filter(([a, b]) => a < x - 1 || a > x + 9 || b < y - 1 || b > y + 10)
        };
      }
    },
    writing: {
      still: 2.6,
      cells: (t) => {
        const main = [];
        let left = Math.floor(t % 5 * 14);
        let pen = [-9, 20];
        [16, 12, 14, 7].forEach((length, i) => {
          const w = Math.max(0, Math.min(length, left));
          if (left >= 0)
            pen = [-9 + w, 20 + i * 3];
          main.push(...bar(-9, 21 + i * 3, w, 1));
          left -= length;
        });
        return { main, soft: t % 0.7 < 0.45 ? bar(pen[0] + 1, pen[1], 1, 3) : [] };
      }
    },
    listing: {
      still: 1.9,
      cells: (t) => {
        const main = [];
        const soft = [];
        [13, 9, 11].forEach((length, i) => {
          const y = 20 + i * 5;
          const ticked = t % 4 > 0.6 + i * 0.8;
          main.push(...ticked ? bar(-10, y, 4, 4) : art(-10, y, ["####", "#..#", "#..#", "####"]));
          (ticked ? soft : main).push(...bar(-4, y + 1, length, 2));
        });
        return { main, soft };
      }
    },
    scheduling: {
      still: 0.8,
      cells: (t) => {
        const turn = Math.floor(t * 4) % 8 * (Math.PI / 4);
        const dx = Math.round(Math.sin(turn));
        const dy = Math.round(-Math.cos(turn));
        return {
          main: [...CLOCK, ...bar(-1, 25, 2, 2), ...[1, 2, 3].map((k) => [-1 + dx * k, 25 + dy * k])],
          soft: [...bar(-10, 20, 3, 1), ...bar(-11, 21, 2, 2), ...bar(7, 20, 3, 1), ...bar(9, 21, 2, 2)]
        };
      }
    },
    done: {
      still: 2,
      cells: (t) => t % 4 > 1.9 ? { main: [...eyes(HAPPY), ...art(-3, 27, GRIN)], soft: CHEEKS } : { main: TICK.slice(0, Math.floor(t % 4 * 18)).flatMap(([x, y]) => bar(x, y, 2, 3)), soft: [] }
    },
    cheering: {
      still: 0,
      cells: (t) => {
        const y = Math.sin(t * 6) > 0.2 ? 19 : 20;
        return { main: art(-3, 28, GRIN), soft: [...art(-10, y, STAR), ...art(3, y, STAR)] };
      }
    },
    oops: {
      still: 0,
      cells: (t) => {
        const dx = t % 2.4 < 0.5 ? Math.round(Math.sin(t * 30)) : 0;
        return { main: [...eyes(CROSSED, dx), ...art(-3 + dx, 28, [".####.", "#....#"])], soft: [] };
      }
    },
    sleeping: {
      still: 1.6,
      cells: (t) => {
        const breath = Math.floor(t * 1.4) % 4;
        return {
          main: [
            ...art(-8, 24, ["#..#", ".##."]),
            ...art(2, 24, ["#..#", ".##."]),
            ...bar(-2, 29, 2, breath > 1 ? 2 : 1)
          ],
          soft: [
            ...breath > 0 ? art(7, 24, ["###", ".#.", "###"]) : [],
            ...breath > 1 ? art(8, 19, ["####", "..#.", ".#..", "####"]) : []
          ]
        };
      }
    }
  };

  // design/characters/faces.ts
  Object.assign(globalThis, { FACES });
})();
