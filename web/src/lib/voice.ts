import { TIBO_VOICE_RATE, TIBO_VOICE_WAV_HEADER_BYTES } from "@dueboard/api/tibo";

/** Wraps sound (−1 to 1, at `TIBO_VOICE_RATE`) as the 16-bit mono WAV every voice note is. */
export function encodeVoice(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(TIBO_VOICE_WAV_HEADER_BYTES + samples.length * 2);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) out[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  view.setUint32(4, out.length - 8, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // plain PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TIBO_VOICE_RATE, true);
  view.setUint32(28, TIBO_VOICE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(TIBO_VOICE_WAV_HEADER_BYTES + index * 2, Math.round(sample * 0x7fff), true);
  }
  return out;
}

/** How tall each of `count` bars of a voice note's wave is, 0 to 1, its loudest moment being 1. */
export function voicePeaks(wav: Uint8Array, count: number): number[] {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const samples = Math.max(Math.floor((wav.length - TIBO_VOICE_WAV_HEADER_BYTES) / 2), 0);
  const loudness = Array.from({ length: count }, (_, bar) => {
    const start = Math.floor((bar * samples) / count);
    const end = Math.floor(((bar + 1) * samples) / count);
    // Enough samples to see the shape, without reading all of a long note.
    const step = Math.max(Math.floor((end - start) / 400), 1);
    let sum = 0;
    let read = 0;
    for (let index = start; index < end; index += step) {
      sum += (view.getInt16(TIBO_VOICE_WAV_HEADER_BYTES + index * 2, true) / 0x8000) ** 2;
      read += 1;
    }
    return read > 0 ? Math.sqrt(sum / read) : 0;
  });
  // A note that's all but silent stays flat rather than being blown up to full height.
  const loudest = Math.max(...loudness, 0.01);
  return loudness.map((level) => level / loudest);
}

/** How loud a moment of live sound is, 0 to 1, with quiet speech lifted so it still shows. */
export function voiceLevel(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min((Math.sqrt(sum / Math.max(samples.length, 1)) * 4) ** 0.7, 1);
}
