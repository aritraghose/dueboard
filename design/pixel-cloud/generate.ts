/**
 * Draws the dithered pixel clouds in the corner of cards: `bun design/pixel-cloud/generate.ts`.
 * One image pixel is one cell; `web/src/styles.css` scales them up. Colors are oklch, like the tokens.
 */
import { deflateSync } from "node:zlib";

type Oklch = [l: number, c: number, h: number];
type Field = (x: number, y: number) => number;

const OUT = `${import.meta.dir}/../../web/src/assets`;

// From the card color (left transparent) to the heart of the cloud. The last step is as strong as
// it can be with muted text still readable on it (4.5:1).
const PALETTES: Record<string, Oklch[]> = {
  light: [
    [0.952, 0.034, 172],
    [0.934, 0.041, 184],
    [0.912, 0.05, 188],
    [0.885, 0.058, 190],
  ],
  dark: [
    [0.155, 0.014, 198],
    [0.18, 0.022, 197],
    [0.21, 0.03, 196],
    [0.245, 0.038, 194],
  ],
};

const BAYER = [0, 1, 2, 3, 4, 5, 6, 7].map((y) =>
  [0, 1, 2, 3, 4, 5, 6, 7].map((x) => {
    let v = 0;
    for (let bit = 0; bit < 3; bit++) {
      const a = (x >> bit) & 1;
      const b = (y >> bit) & 1;
      v = (v << 2) | (((a ^ b) << 1) | b);
    }
    return (v + 0.5) / 64;
  }),
);

function toRgb([l, c, h]: Oklch): number[] {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ].map((v) => {
    const s = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, s)) * 255);
  });
}

function hash(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 2 ** 32;
}

function noise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const ease = (t: number) => t * t * (3 - 2 * t);
  const u = ease(x - xi);
  const v = ease(y - yi);
  const top = hash(xi, yi) * (1 - u) + hash(xi + 1, yi) * u;
  const bottom = hash(xi, yi + 1) * (1 - u) + hash(xi + 1, yi + 1) * u;
  return top * (1 - v) + bottom * v;
}

function clouds(x: number, y: number): number {
  let sum = 0;
  let size = 0.5;
  for (let octave = 0; octave < 5; octave++) {
    sum += noise(x * 2 ** octave + octave * 17, y * 2 ** octave + octave * 31) * size;
    size /= 2;
  }
  return sum - 0.484;
}

// Billows: the noise is bent by more noise, so edges curl instead of looking like static.
function billow(x: number, y: number): number {
  const s = 1 / 95;
  const bend = clouds(x * s + 40, y * s + 9) * 2.2;
  return clouds(x * s + bend, y * s * 1.35 + bend * 0.6);
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
  return out;
}

async function draw(name: string, width: number, height: number, palette: Oklch[], field: Field) {
  const row = width / 2 + 1;
  const pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const level = Math.min(1, Math.max(0, field(x, y))) * palette.length;
      const step = Math.floor(level);
      const index = Math.min(palette.length, step + (level - step > BAYER[y % 8][x % 8] ? 1 : 0));
      pixels[y * row + 1 + (x >> 1)] |= x % 2 ? index : index << 4;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([4, 3, 0, 0, 0], 8);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("PLTE", Buffer.from([0, 0, 0, ...palette.flatMap(toRgb)])),
    chunk("tRNS", Buffer.from([0])),
    chunk("IDAT", deflateSync(pixels, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  await Bun.write(`${OUT}/${name}.png`, png);
  console.log(name, `${width}x${height}`, `${(png.length / 1024).toFixed(1)} KB`);
}

// How far the cloud reaches from the corner, in cells. At night it stays a small ember.
const REACH: Record<string, [x: number, y: number]> = { light: [270, 190], dark: [190, 135] };

for (const [theme, palette] of Object.entries(PALETTES)) {
  const [reachX, reachY] = REACH[theme]!;
  // Rises from the bottom right corner and is gone before it reaches the image's other edges.
  await draw(`cloud-${theme}`, 600, 400, palette, (x, y) => {
    const far = Math.hypot((600 - x) / reachX, (400 - y) / reachY);
    const edge = Math.min(1, x / 120, y / 80);
    return (1 - far * 1.1 + billow(x, y) * 1.1) * edge;
  });
}
