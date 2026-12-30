import { TIBO_VOICE_MAX_SECONDS, TIBO_VOICE_RATE } from "@dueboard/api/tibo";
import * as React from "react";
import { encodeVoice, voiceLevel } from "@/lib/voice";

/** How often the live wave gets a new bar. */
export const VOICE_LEVEL_MS = 50;
const SHORTEST_MS = 600;
const HOLD_HINT = "Hold the microphone while you talk, then let go.";

export type VoicePhase = "idle" | "asking" | "recording" | "finishing";

interface Take {
  /** Cleared when the button is let go, which can happen while the browser still asks for the microphone. */
  held: boolean;
  /** Set when the recording is to be thrown away. */
  dropped: boolean;
  startedAt: number;
  stop: () => void;
}

const startError = (error: unknown) => {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "The microphone is blocked. Allow it for this site in your browser, then try again.";
  if (name === "NotFoundError") return "No microphone found. Connect one, then try again.";
  return "Couldn't start the microphone. Check that no other app is using it, then try again.";
};

/** What the browser recorded, in its own format, as sound at the voice rate in one channel. */
async function toVoice(recording: Blob): Promise<Uint8Array<ArrayBuffer>> {
  const sound = await new OfflineAudioContext(1, 1, TIBO_VOICE_RATE).decodeAudioData(await recording.arrayBuffer());
  const mixed = sound.getChannelData(0).slice(0, TIBO_VOICE_MAX_SECONDS * TIBO_VOICE_RATE);
  for (let channel = 1; channel < sound.numberOfChannels; channel += 1) {
    const other = sound.getChannelData(channel);
    for (let index = 0; index < mixed.length; index += 1) mixed[index]! += other[index]!;
  }
  if (sound.numberOfChannels > 1) {
    for (let index = 0; index < mixed.length; index += 1) mixed[index]! /= sound.numberOfChannels;
  }
  return encodeVoice(mixed);
}

/** Records while something is held: `press` starts, `release` finishes and hands over the voice note. */
export function useVoiceRecorder({
  onVoice,
  onNotice,
}: {
  onVoice: (wav: Uint8Array<ArrayBuffer>) => void;
  onNotice: (notice: string | null) => void;
}) {
  const [phase, setPhase] = React.useState<VoicePhase>("idle");
  const levels = React.useRef<number[]>([]);
  const take = React.useRef<Take | null>(null);
  const handlers = React.useRef({ onVoice, onNotice });
  handlers.current = { onVoice, onNotice };

  const press = React.useCallback(async () => {
    if (take.current) return;
    const mine: Take = { held: true, dropped: false, startedAt: 0, stop: () => {} };
    take.current = mine;
    levels.current = [];
    handlers.current.onNotice(null);
    setPhase("asking");

    const cleanups: (() => void)[] = [];
    const end = (notice: string | null = null) => {
      for (const cleanup of cleanups.splice(0)) cleanup();
      if (take.current !== mine) return;
      take.current = null;
      setPhase("idle");
      if (notice) handlers.current.onNotice(notice);
    };

    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        end("This browser can't record sound here.");
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      cleanups.push(() => {
        for (const track of stream.getTracks()) track.stop();
      });
      if (mine.dropped || !mine.held) {
        end(mine.dropped ? null : HOLD_HINT);
        return;
      }

      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        const short = performance.now() - mine.startedAt < SHORTEST_MS;
        // Turns the microphone light off right away.
        for (const cleanup of cleanups.splice(0)) cleanup();
        if (mine.dropped || short || chunks.length === 0) {
          end(mine.dropped ? null : HOLD_HINT);
          return;
        }
        setPhase("finishing");
        toVoice(new Blob(chunks, { type: recorder.mimeType })).then(
          (wav) => {
            end();
            if (!mine.dropped) handlers.current.onVoice(wav);
          },
          (error: unknown) => {
            console.error("Reading the recording failed", error);
            end("That recording didn't work. Try again.");
          },
        );
      };
      mine.stop = () => {
        if (recorder.state !== "inactive") recorder.stop();
      };

      // The wave is only for show: a browser that won't run it still records.
      const context = new AudioContext();
      cleanups.push(() => void context.close().catch(() => {}));
      void context.resume().catch(() => {});
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const moment = new Float32Array(analyser.fftSize);
      const sampling = setInterval(() => {
        analyser.getFloatTimeDomainData(moment);
        levels.current.push(voiceLevel(moment));
      }, VOICE_LEVEL_MS);
      cleanups.push(() => clearInterval(sampling));

      const longest = setTimeout(mine.stop, TIBO_VOICE_MAX_SECONDS * 1000);
      cleanups.push(() => clearTimeout(longest));

      recorder.start();
      mine.startedAt = performance.now();
      setPhase("recording");
    } catch (error) {
      end(mine.dropped ? null : startError(error));
    }
  }, []);

  const release = React.useCallback(() => {
    if (!take.current) return;
    take.current.held = false;
    take.current.stop();
  }, []);

  const drop = React.useCallback(() => {
    if (!take.current) return;
    take.current.dropped = true;
    take.current.stop();
  }, []);

  // Leaving the window can swallow the moment the button is let go.
  React.useEffect(() => {
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("blur", release);
      drop();
    };
  }, [release, drop]);

  return { phase, levels, press, release, drop };
}

export type VoiceRecorder = ReturnType<typeof useVoiceRecorder>;
