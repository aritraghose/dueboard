import { TIBO_CALL_RATE } from "@dueboard/api/tibo";
import { createDownsampler, toFloats } from "./call-sound.ts";
import { voiceLevel } from "./voice.ts";

/** Hands over the microphone's sound in pieces of about 40 ms. It runs in the browser's audio thread. */
const MIC_WORKLET = `
registerProcessor("call-mic", class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.piece = new Float32Array(Math.round(sampleRate * 0.04));
    this.filled = 0;
  }
  process([input]) {
    const heard = input[0];
    if (!heard) return true;
    for (let at = 0; at < heard.length; ) {
      const count = Math.min(heard.length - at, this.piece.length - this.filled);
      this.piece.set(heard.subarray(at, at + count), this.filled);
      this.filled += count;
      at += count;
      if (this.filled === this.piece.length) {
        this.port.postMessage(this.piece);
        this.filled = 0;
      }
    }
    return true;
  }
});
`;

/** Enough of a head start that small gaps between pieces aren't heard. */
const LEAD_S = 0.08;

/** The sound of one call: the microphone going out and Tibo's voice coming in. */
export class CallAudio {
  // Made on the tap that starts the call: browsers only let sound play after one.
  readonly #context = new AudioContext();
  readonly #tibo = this.#context.createAnalyser();
  readonly #moment = new Float32Array(1024);
  readonly #playing = new Set<AudioBufferSourceNode>();
  #stream: MediaStream | null = null;
  #ring: ReturnType<typeof setInterval> | undefined;
  #ringing: OscillatorNode[] = [];
  #nextAt = 0;
  #closed = false;

  constructor(private readonly onTalking: (talking: boolean) => void) {
    this.#tibo.fftSize = 1024;
    this.#tibo.connect(this.#context.destination);
    void this.#context.resume().catch(() => {});
  }

  async open(onSound: (sound: ArrayBuffer) => void, onLost: () => void) {
    if (!navigator.mediaDevices?.getUserMedia || !this.#context.audioWorklet) {
      throw new DOMException("No microphone access", "NotSupportedError");
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.#stream = stream;
    if (this.#closed) return this.#release();
    const worklet = URL.createObjectURL(new Blob([MIC_WORKLET], { type: "text/javascript" }));
    try {
      await this.#context.audioWorklet.addModule(worklet);
    } finally {
      URL.revokeObjectURL(worklet);
    }
    if (this.#closed) return;
    const mic = new AudioWorkletNode(this.#context, "call-mic", { numberOfOutputs: 0 });
    const downsample = createDownsampler(this.#context.sampleRate);
    mic.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (!this.#closed && !this.muted) onSound(downsample(data).buffer);
    };
    this.#context.createMediaStreamSource(stream).connect(mic);
    // Unplugged, or taken away in the browser's settings.
    for (const track of stream.getAudioTracks()) track.onended = onLost;
  }

  get muted() {
    return this.#stream?.getAudioTracks().every((track) => !track.enabled) ?? false;
  }

  set muted(muted: boolean) {
    for (const track of this.#stream?.getAudioTracks() ?? []) track.enabled = !muted;
  }

  /** A soft double ring, until `stopRinging`. */
  ring() {
    if (this.#ring || this.#closed) return;
    const once = () => {
      const from = this.#context.currentTime + 0.05;
      this.#ringing = [440, 554].map((pitch) => {
        const tone = this.#context.createOscillator();
        const loud = this.#context.createGain();
        tone.frequency.value = pitch;
        loud.gain.value = 0;
        for (const start of [from, from + 0.5]) {
          loud.gain.setValueAtTime(0, start);
          loud.gain.linearRampToValueAtTime(0.035, start + 0.03);
          loud.gain.setValueAtTime(0.035, start + 0.28);
          loud.gain.linearRampToValueAtTime(0, start + 0.36);
        }
        tone.connect(loud).connect(this.#context.destination);
        tone.start(from);
        tone.stop(from + 1);
        return tone;
      });
    };
    once();
    this.#ring = setInterval(once, 2_600);
  }

  stopRinging() {
    clearInterval(this.#ring);
    this.#ring = undefined;
    for (const tone of this.#ringing.splice(0)) tone.stop();
  }

  /** Plays a piece of Tibo's voice after the ones before it. */
  play(sound: ArrayBuffer) {
    const samples = toFloats(sound);
    if (this.#closed || samples.length === 0) return;
    const buffer = this.#context.createBuffer(1, samples.length, TIBO_CALL_RATE);
    buffer.copyToChannel(samples, 0);
    const piece = this.#context.createBufferSource();
    piece.buffer = buffer;
    piece.connect(this.#tibo);
    const now = this.#context.currentTime;
    if (this.#nextAt < now + 0.01) this.#nextAt = now + LEAD_S;
    piece.start(this.#nextAt);
    this.#nextAt += buffer.duration;
    if (this.#playing.size === 0) this.onTalking(true);
    this.#playing.add(piece);
    piece.onended = () => {
      if (this.#playing.delete(piece) && this.#playing.size === 0) this.onTalking(false);
    };
  }

  /** Drops what hasn't played yet. */
  hush() {
    const pieces = [...this.#playing];
    this.#playing.clear();
    for (const piece of pieces) piece.stop();
    this.#nextAt = 0;
    if (pieces.length > 0) this.onTalking(false);
  }

  get talking() {
    return this.#playing.size > 0;
  }

  /** How loud Tibo is right now, 0 to 1. */
  level() {
    if (this.#playing.size === 0) return 0;
    this.#tibo.getFloatTimeDomainData(this.#moment);
    return voiceLevel(this.#moment);
  }

  #release() {
    for (const track of this.#stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    this.#stream = null;
  }

  close() {
    if (this.#closed) return;
    this.stopRinging();
    this.hush();
    this.#closed = true;
    this.#release();
    void this.#context.close().catch(() => {});
  }
}
