import { TIBO_VOICE_RATE } from "@dueboard/api/tibo";

/**
 * Turns the microphone's sound (−1 to 1, at whatever rate the device runs) into the 16-bit sound at
 * `TIBO_VOICE_RATE` a call sends. Each new sample is the average of the ones it stands for, and what's left
 * over carries on into the next piece.
 */
export function createDownsampler(rate: number) {
  const step = rate / TIBO_VOICE_RATE;
  let kept = new Float32Array(0);
  let at = 0;
  return (piece: Float32Array): Int16Array<ArrayBuffer> => {
    const samples = new Float32Array(kept.length + piece.length);
    samples.set(kept);
    samples.set(piece, kept.length);
    const count = Math.max(Math.floor((samples.length - at) / step), 0);
    const out = new Int16Array(count);
    for (let index = 0; index < count; index += 1) {
      const from = Math.floor(at);
      const to = Math.max(Math.floor(at + step), from + 1);
      let sum = 0;
      for (let sample = from; sample < to; sample += 1) sum += samples[sample] ?? 0;
      out[index] = Math.round(Math.max(-1, Math.min(1, sum / (to - from))) * 0x7fff);
      at += step;
    }
    const used = Math.min(Math.floor(at), samples.length);
    kept = samples.slice(used);
    at -= used;
    return out;
  };
}

/** 16-bit sound as the numbers a browser plays. */
export function toFloats(sound: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(sound);
  const out = new Float32Array(Math.floor(sound.byteLength / 2));
  for (let index = 0; index < out.length; index += 1) out[index] = view.getInt16(index * 2, true) / 0x8000;
  return out;
}
