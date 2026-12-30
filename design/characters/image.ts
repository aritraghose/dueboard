import { deflateSync } from "node:zlib";

/** Linear, premultiplied RGBA. */
export interface Img {
  w: number;
  h: number;
  px: Float32Array;
}
export const img = (w: number, h: number): Img => ({ w, h, px: new Float32Array(w * h * 4) });
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
export const hex = (s: string): [number, number, number] =>
  [1, 3, 5].map((i) => toLinear(Number.parseInt(s.slice(i, i + 2), 16) / 255)) as [number, number, number];
/** Leaves most of the range alone and rolls off only the highlights. */
const shoulder = (c: number) => (c < 0.7 ? c : 0.7 + 0.3 * (1 - Math.exp(-(c - 0.7) / 0.3)));

export function bytes(im: Img): Uint8Array {
  const out = new Uint8Array(im.w * im.h * 4);
  for (let i = 0; i < out.length; i += 4) {
    const a = Math.min(1, im.px[i + 3]);
    if (a < 0.002) continue;
    for (let c = 0; c < 3; c++)
      out[i + c] = Math.round(255 * Math.min(1, toSrgb(shoulder(Math.max(0, im.px[i + c] / a)))));
    out[i + 3] = Math.round(a * 255);
  }
  return out;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
export function png(w: number, h: number, rgba: Uint8Array): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let c = 0xffffffff;
    for (const b of body) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Three box blurs, close to a gaussian of the same radius. */
export function blur(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const r = Math.max(1, Math.round(radius));
  let a = src.slice();
  let b = new Float32Array(src.length);
  for (let pass = 0; pass < 6; pass++) {
    const across = pass % 2 === 0;
    const [n, m, step, stride] = across ? [w, h, 1, w] : [h, w, w, 1];
    for (let j = 0; j < m; j++) {
      let sum = 0;
      for (let i = -r; i < n; i++) {
        if (i + r < n) sum += a[j * stride + (i + r) * step];
        if (i - r - 1 >= 0) sum -= a[j * stride + (i - r - 1) * step];
        if (i >= 0) b[j * stride + i * step] = sum / (2 * r + 1);
      }
    }
    [a, b] = [b, a];
  }
  return a;
}

/** Adds light spilling out of glowing pixels; it also shows, faintly, over the transparent part. */
export function bloom(im: Img, glow: Float32Array[], radius: number, amount: number) {
  for (const [r, k] of [
    [radius, amount],
    [radius * 3, amount * 0.6],
  ]) {
    const soft = glow.map((g) => blur(g, im.w, im.h, r));
    for (let i = 0; i < im.w * im.h; i++) {
      const add = soft.map((s) => s[i] * k);
      const a = im.px[i * 4 + 3];
      for (let c = 0; c < 3; c++) im.px[i * 4 + c] += add[c];
      im.px[i * 4 + 3] = Math.min(1, a + (1 - a) * Math.min(1, Math.max(...add) * 0.9));
    }
  }
}
