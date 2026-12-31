import { describe, expect, test } from "bun:test";
import { createDownsampler, toFloats } from "./call-sound.ts";

describe("call sound", () => {
  for (const rate of [48_000, 44_100, 16_000]) {
    test(`a second at ${rate} Hz comes out as a second at 16 kHz, however it's cut up`, () => {
      const downsample = createDownsampler(rate);
      const tone = Float32Array.from({ length: rate }, (_, index) => Math.sin((2 * Math.PI * 200 * index) / rate) / 2);
      const out: number[] = [];
      for (let at = 0; at < tone.length; at += 1777) out.push(...downsample(tone.slice(at, at + 1777)));
      expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(2);
      const wrong = out.map((sample, index) =>
        Math.abs(sample / 0x7fff - Math.sin((2 * Math.PI * 200 * index) / 16_000) / 2),
      );
      expect(Math.max(...wrong)).toBeLessThan(0.05);
    });
  }

  test("reads Tibo's voice", () => {
    expect([...toFloats(new Int16Array([0, 16384, -32768]).buffer)]).toEqual([0, 0.5, -1]);
  });
});
