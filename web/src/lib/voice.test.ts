import { describe, expect, test } from "bun:test";
import { voiceSeconds } from "@dueboard/api/tibo";
import { encodeVoice, voiceLevel, voicePeaks } from "./voice.ts";

const tone = (length: number, loudness: number) =>
  Float32Array.from({ length }, (_, index) => Math.sin(index / 5) * loudness);

describe("voice notes", () => {
  test("a recording is encoded as the server expects it", () => {
    const wav = encodeVoice(tone(32_000, 0.5));
    const view = new DataView(wav.buffer);
    const text = (from: number, to: number) => String.fromCharCode(...wav.subarray(from, to));
    // The same fields `isVoiceWav` checks in `api/src/tibo/attachment-rules.ts`.
    expect([text(0, 4), text(8, 16), text(36, 40)]).toEqual(["RIFF", "WAVEfmt ", "data"]);
    expect([view.getUint16(20, true), view.getUint16(22, true)]).toEqual([1, 1]);
    expect([view.getUint32(24, true), view.getUint16(34, true)]).toEqual([16_000, 16]);
    expect(voiceSeconds(wav.length)).toBe(2);
  });

  test("sound past full volume is clipped, not wrapped around", () => {
    const view = new DataView(encodeVoice(Float32Array.of(2, -2)).buffer);
    expect([view.getInt16(44, true), view.getInt16(46, true)]).toEqual([32767, -32767]);
  });

  test("the wave follows the sound", () => {
    const wav = encodeVoice(Float32Array.of(...tone(8000, 0.8), ...tone(8000, 0.2)));
    const [loud, quiet] = voicePeaks(wav, 2);
    expect(loud).toBe(1);
    expect(quiet).toBeCloseTo(0.25, 1);
  });

  test("silence is flat, and a very short note still has every bar", () => {
    expect(voicePeaks(encodeVoice(new Float32Array(16_000)), 4)).toEqual([0, 0, 0, 0]);
    expect(voicePeaks(encodeVoice(new Float32Array(1)), 4)).toHaveLength(4);
  });

  test("live loudness stays between 0 and 1", () => {
    expect(voiceLevel(new Float32Array(10))).toBe(0);
    expect(voiceLevel(tone(1000, 1))).toBe(1);
    expect(voiceLevel(tone(1000, 0.05))).toBeGreaterThan(0.2);
  });
});
