/* Front-on reliefs: stacked plates with rounded edges, lit from the top left, on transparent. */
import { bloom, blur, hex, type Img, img } from "./image";

export type Cells = boolean[][];
export interface Plate {
  /** Which grid cells the plate covers. */
  cells: Cells;
  color: string | ((x: number, y: number) => string);
  /** Height of the flat top in cells, measured from the back. */
  top: number;
  /** Width of the rounded edge in cells. */
  round: number;
  /** Swells the whole plate like a cushion. */
  puff?: number;
  gloss?: number;
  glow?: number;
  /** Rounds stair-step corners, in cells. */
  soften?: number;
  /** Splits the plate into separate tiles, with this gap in cells. */
  tile?: number;
  /** Height of each tile. */
  tops?: (x: number, y: number) => number;
  /** Lowers what is below it, in place of sitting on top. */
  carve?: boolean;
  /** Dark glass with a window reflection; "plain" leaves out the streaks. */
  glass?: boolean | "plain";
}
const { abs, floor, hypot, max, min, sqrt } = Math;

/** Exact distance, in pixels, from every inside pixel to the nearest outside one. */
function distance(inside: Uint8Array, w: number, h: number): Float32Array {
  const far = 1e9;
  const g = new Float32Array(w * h);
  const line = (n: number, get: (i: number) => number, set: (i: number, v: number) => void) => {
    const f = new Float64Array(n);
    for (let i = 0; i < n; i++) f[i] = get(i);
    const v = new Int32Array(n);
    const z = new Float64Array(n + 1);
    let k = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < n; q++) {
      let s: number;
      do s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * q - 2 * v[k]);
      while (s <= z[k] && --k >= 0);
      v[++k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      set(q, (q - v[k]) ** 2 + f[v[k]]);
    }
  };
  for (let x = 0; x < w; x++)
    line(
      h,
      (y) => (inside[y * w + x] ? far : 0),
      (y, v) => {
        g[y * w + x] = v;
      },
    );
  for (let y = 0; y < h; y++) {
    const row = g.slice(y * w, y * w + w);
    line(
      w,
      (x) => row[x],
      (x, v) => {
        g[y * w + x] = v;
      },
    );
  }
  return g.map((v) => sqrt(v));
}

export function relief(
  plates: Plate[],
  size: number,
  options: { shadow?: number; bloom?: number; depth?: number } = {},
): Img {
  const rows = plates[0].cells.length;
  const W = size * 2;
  const c = W / rows;
  const N = W * W;
  const H = new Float32Array(N);
  const rgb = [0, 1, 2].map(() => new Float32Array(N));
  const gloss = new Float32Array(N);
  const glow = new Float32Array(N);
  const glass = new Float32Array(N);
  const solid = new Float32Array(N);
  const cache = new Map<string, [number, number, number]>();
  const lin = (s: string) => {
    const known = cache.get(s) ?? hex(s);
    cache.set(s, known);
    return known;
  };

  for (const p of plates) {
    let cover = new Float32Array(N);
    for (let y = 0; y < W; y++)
      for (let x = 0; x < W; x++) {
        const cx = floor(x / c);
        const cy = floor(y / c);
        if (!p.cells[cy]?.[cx]) continue;
        if (p.tile) {
          const fx = abs((x + 0.5) / c - cx - 0.5);
          const fy = abs((y + 0.5) / c - cy - 0.5);
          const half = 0.5 - p.tile;
          const r = 0.16;
          if (hypot(max(0, fx - half + r), max(0, fy - half + r)) > r) continue;
        }
        cover[y * W + x] = 1;
      }
    if (p.soften) cover = blur(cover, W, W, p.soften * c * 0.5);
    const inside = new Uint8Array(N);
    for (let i = 0; i < N; i++) inside[i] = cover[i] > 0.5 ? 1 : 0;
    const dist = distance(inside, W, W);
    // Swelling follows a blurred outline, so wide plates curve smoothly instead of creasing.
    const dome = p.puff ? blur(blur(cover, W, W, c * 1.6), W, W, c * 1.6) : cover;
    for (let i = 0; i < N; i++) {
      if (!inside[i]) continue;
      const x = i % W;
      const y = floor(i / W);
      const cx = floor(x / c);
      const cy = floor(y / c);
      const e = min(1, dist[i] / (p.round * c));
      const curve = sqrt(1 - (1 - e) ** 2);
      const rise = max(0, min(1, dome[i] * 1.25 - 0.25));
      const swell = (p.puff ?? 0) * rise * rise * (3 - 2 * rise);
      const top = p.tops ? p.tops(cx, cy) : p.top;
      const color = lin(typeof p.color === "string" ? p.color : p.color(cx, cy));
      if (p.carve) H[i] = H[i] + (top - H[i]) * curve;
      else H[i] = max(H[i] * (p.tile ? 0 : 1), top - p.round * (1 - curve) + swell);
      if (p.carve && p.color === "") continue;
      for (let k = 0; k < 3; k++) rgb[k][i] = color[k];
      gloss[i] = p.gloss ?? 0.3;
      glow[i] = p.glow ?? 0;
      glass[i] = p.glass ? 1 : 0;
      solid[i] = 1;
    }
  }

  const Hs = blur(H, W, W, c * 0.035);
  const near = blur(H, W, W, c * 0.35);
  const wide = blur(H, W, W, c * 1.3);
  const hi = img(W, W);
  const L = [-0.46, -0.62, 0.64];
  const at = (x: number, y: number) => H[min(W - 1, max(0, y)) * W + min(W - 1, max(0, x))];
  const spill = [0, 1, 2].map(() => new Float32Array(N));
  for (let y = 0; y < W; y++)
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!solid[i]) continue;
      const nx0 = -(Hs[y * W + min(W - 1, x + 1)] - Hs[y * W + max(0, x - 1)]) * 0.5 * c;
      const ny0 = -(Hs[min(W - 1, y + 1) * W + x] - Hs[max(0, y - 1) * W + x]) * 0.5 * c;
      const l = 1 / hypot(nx0, ny0, 1);
      const [nx, ny, nz] = [nx0 * l, ny0 * l, l];
      let lit = 1;
      const wobble = ((x * 7 + y * 13) % 11) / 11;
      for (let s = 1; s < 34; s++) {
        const d = (s + wobble) * c * 0.09;
        const need = Hs[i] + (d / c) * 0.83 + 0.03;
        const over = at(floor(x + L[0] * d * 1.3), floor(y + L[1] * d * 1.3)) - need;
        if (over > 0) lit = min(lit, 1 - min(1, over / (0.12 + s * 0.02)));
      }
      const ao = 1 / (1 + max(0, near[i] - Hs[i]) * 1.5 + max(0, wide[i] - Hs[i]) * 0.55);
      const diffuse = max(0, nx * L[0] + ny * L[1] + nz * L[2]) * lit * 1.02;
      const ambient = (0.5 - ny * 0.16) * ao;
      const back = max(0, nx * 0.62 + ny * 0.68 + nz * 0.1) * 0.3;
      const hz = nx * L[0] * 0.55 + ny * L[1] * 0.55 + nz * 0.905;
      const spec = gloss[i] * (max(0, hz) ** 70 * 0.75 * lit + (1 - nz) ** 3 * 0.35 * max(0, 0.4 - ny));
      const e = glow[i];
      for (let k = 0; k < 3; k++) {
        const warm = [1.02, 0.98, 0.92][k];
        const cool = [0.92, 0.98, 1.14][k];
        let v = rgb[k][i] * (e ? 0.25 : diffuse * warm + ambient * cool + back * cool) + spec;
        v += rgb[k][i] * e;
        spill[k][i] = rgb[k][i] * e;
        hi.px[i * 4 + k] = v;
      }
      hi.px[i * 4 + 3] = 1;
    }
  if (options.bloom) bloom(hi, spill, c * 0.16, options.bloom);
  // The reflection lies on the glass, above the light behind it.
  const streaks = !plates.some((p) => p.glass === "plain");
  const box = [W, 0, W, 0];
  for (let i = 0; i < N; i++)
    if (glass[i]) {
      box[0] = min(box[0], i % W);
      box[1] = max(box[1], i % W);
      box[2] = min(box[2], floor(i / W));
      box[3] = max(box[3], floor(i / W));
    }
  for (let y = box[2]; y <= box[3]; y++)
    for (let x = box[0]; x <= box[1]; x++) {
      const i = y * W + x;
      if (!glass[i] && !glow[i]) continue;
      const v = (y - box[2]) / (box[3] - box[2]);
      const u = (x - box[0]) / (box[1] - box[0]);
      const sheen =
        max(0, 1 - v / 0.42) ** 1.6 * 0.09 +
        ((streaks && abs(u + v * 0.35 - 0.24) < 0.055) || (streaks && abs(u + v * 0.35 - 0.35) < 0.018)
          ? 0.035 * (1 - v)
          : 0);
      for (let k = 0; k < 3; k++) hi.px[i * 4 + k] += sheen;
    }

  const out = img(size, size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      for (let k = 0; k < 4; k++) {
        const a = (y * 2 * W + x * 2) * 4 + k;
        out.px[(y * size + x) * 4 + k] = (hi.px[a] + hi.px[a + 4] + hi.px[a + W * 4] + hi.px[a + W * 4 + 4]) / 4;
      }
  const amount = options.shadow ?? 0.34;
  const s = size / rows;
  const mask = new Float32Array(size * size);
  for (let i = 0; i < mask.length; i++) mask[i] = solid[floor(i / size) * 2 * W + (i % size) * 2];
  const far = blur(mask, size, size, s * 0.5);
  const close = blur(mask, size, size, s * 0.16);
  const pick = (m: Float32Array, x: number, y: number) =>
    x < 0 || y < 0 || x >= size || y >= size ? 0 : m[floor(y) * size + floor(x)];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const dark =
        pick(far, x - s * 0.35, y - s * 0.95) * amount + pick(close, x - s * 0.1, y - s * 0.28) * amount * 0.6;
      const a = out.px[i * 4 + 3];
      out.px[i * 4 + 2] += (1 - a) * dark * 0.02;
      out.px[i * 4 + 3] = a + (1 - a) * dark;
    }
  return out;
}
