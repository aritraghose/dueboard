import { TIBO_VOICE_MAX_SECONDS, type TiboAttachment, tiboFileUrl, voiceSeconds, voiceTime } from "@dueboard/api/tibo";
import { MicIcon, PauseIcon, PlayIcon } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { VOICE_LEVEL_MS, type VoiceRecorder } from "@/hooks/use-voice-recorder";
import { cn } from "@/lib/utils";
import { voicePeaks } from "@/lib/voice";

const BARS = 36;
const FLAT: readonly number[] = Array.from({ length: BARS }, () => 0);

/** The one voice note playing. Starting another, or recording, pauses it. */
let playing: HTMLAudioElement | null = null;

/** Hold it to talk, with a finger, the mouse, or Space or Enter. */
export function MicButton({
  recorder,
  disabled,
  className,
}: {
  recorder: VoiceRecorder;
  disabled: boolean;
  className?: string;
}) {
  const live = recorder.phase === "asking" || recorder.phase === "recording";
  const start = () => {
    if (disabled) return;
    playing?.pause();
    void recorder.press();
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label="Hold to record a voice note"
      title="Hold to record a voice note"
      aria-disabled={disabled}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        start();
      }}
      onPointerUp={recorder.release}
      onPointerCancel={recorder.release}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape" && live) {
          event.preventDefault();
          event.stopPropagation();
          recorder.drop();
        }
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat) start();
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") recorder.release();
      }}
      onBlur={recorder.release}
      className={cn(
        "touch-none rounded-full text-muted-foreground select-none [-webkit-touch-callout:none] hover:bg-primary/10 hover:text-primary aria-disabled:pointer-events-none aria-disabled:opacity-50",
        live &&
          "-translate-x-2 scale-125 bg-primary text-primary-foreground hover:bg-primary hover:text-primary-foreground motion-reduce:scale-100 dark:hover:bg-primary",
        className,
      )}
    >
      <MicIcon className="size-5" />
    </Button>
  );
}

/** Takes the message box's place while recording: the voice as a moving wave, and how long it's been. */
export function RecordingBar({ recorder }: { recorder: VoiceRecorder }) {
  const { phase, levels } = recorder;
  const [seconds, setSeconds] = React.useState(0);
  React.useEffect(() => {
    if (phase !== "recording") return;
    const from = performance.now();
    const timer = setInterval(() => setSeconds((performance.now() - from) / 1000), 200);
    return () => clearInterval(timer);
  }, [phase]);
  return (
    <div className="absolute inset-x-0 bottom-0 z-10 flex h-12 items-center gap-3 rounded-full border border-primary/30 bg-tibo-soft pr-26 pl-4">
      <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full bg-destructive" />
      <LiveWave levels={levels} />
      {/* Past the microphone, where Send was. */}
      <span
        role="timer"
        className={cn(
          "absolute right-3 text-sm tabular-nums",
          seconds > TIBO_VOICE_MAX_SECONDS - 10 && "font-medium text-destructive",
        )}
      >
        {voiceTime(seconds)}
      </span>
      <span role="status" className="sr-only">
        {phase === "recording" ? "Recording. Let go when you're done." : ""}
      </span>
    </div>
  );
}

const LIVE_BAR = 3;
const LIVE_STEP = 5;

/** The voice as it comes in: a new bar at the right for each moment, the older ones moving left. */
function LiveWave({ levels }: { levels: React.RefObject<number[]> }) {
  const canvas = React.useRef<HTMLCanvasElement>(null);
  React.useEffect(() => {
    const element = canvas.current;
    const pen = element?.getContext("2d");
    if (!element || !pen) return;
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let count = 0;
    let since = performance.now();
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const { clientWidth: width, clientHeight: height } = element;
      const scale = window.devicePixelRatio || 1;
      if (element.width !== Math.round(width * scale) || element.height !== Math.round(height * scale)) {
        element.width = Math.round(width * scale);
        element.height = Math.round(height * scale);
      }
      const heard = levels.current;
      if (heard.length !== count) {
        count = heard.length;
        since = now;
      }
      const shift = smooth ? Math.min((now - since) / VOICE_LEVEL_MS, 1) * LIVE_STEP : 0;
      pen.setTransform(scale, 0, 0, scale, 0, 0);
      pen.clearRect(0, 0, width, height);
      pen.fillStyle = getComputedStyle(element).color;
      for (let back = 0; back * LIVE_STEP < width + LIVE_STEP; back += 1) {
        const level = heard[count - 1 - back];
        const tall = Math.max((level ?? 0) * height, LIVE_BAR);
        pen.globalAlpha = level === undefined ? 0.3 : 1;
        pen.beginPath();
        pen.roundRect(width - back * LIVE_STEP - shift, (height - tall) / 2, LIVE_BAR, tall, LIVE_BAR / 2);
        pen.fill();
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [levels]);
  return (
    <canvas
      ref={canvas}
      className="h-7 min-w-0 flex-1 mask-[linear-gradient(to_right,transparent,#000_2rem)] text-primary"
    />
  );
}

/** Plays a voice note, its wave filling as it goes. Click or drag along the wave to move. */
export function VoicePlayer({
  src,
  wav,
  seconds,
  mine = false,
  onPlayWithoutSound,
  className,
}: {
  /** Null while the sound is still on its way. */
  src: string | null;
  wav: Uint8Array | null;
  seconds: number;
  mine?: boolean;
  onPlayWithoutSound?: () => void;
  className?: string;
}) {
  const audio = React.useRef<HTMLAudioElement>(null);
  const [on, setOn] = React.useState(false);
  const [at, setAt] = React.useState(0);
  const peaks = React.useMemo(() => (wav ? voicePeaks(wav, BARS) : FLAT), [wav]);

  React.useEffect(() => {
    if (!on) return;
    let frame = 0;
    const follow = () => {
      setAt(audio.current?.currentTime ?? 0);
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, [on]);

  React.useEffect(() => {
    const element = audio.current;
    return () => {
      element?.pause();
      if (playing === element) playing = null;
    };
  }, []);

  const toggle = () => {
    const element = audio.current;
    if (!element) return;
    if (!src) {
      onPlayWithoutSound?.();
      return;
    }
    if (!element.paused) {
      element.pause();
      return;
    }
    if (playing !== element) playing?.pause();
    playing = element;
    void element.play().catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) console.error("Playing failed", error);
    });
  };

  const played = seconds > 0 ? at / seconds : 0;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: only keeps a tap or drag here from the message bubble around it.
    <div
      role="group"
      aria-label={`Voice note, ${voiceTime(seconds)}`}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      className={cn("flex min-w-0 items-center gap-2.5", className)}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: what it says is written in the message. */}
      <audio
        ref={audio}
        src={src ?? undefined}
        preload="metadata"
        onPlay={() => setOn(true)}
        onPause={() => setOn(false)}
        onEnded={() => {
          setOn(false);
          setAt(0);
          if (audio.current) audio.current.currentTime = 0;
        }}
      />
      <button
        type="button"
        aria-label={on ? "Pause" : "Play"}
        onClick={toggle}
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/60",
          mine ? "bg-bubble-me-foreground text-bubble-me" : "bg-primary text-primary-foreground",
        )}
      >
        {on ? <PauseIcon className="size-4 fill-current" /> : <PlayIcon className="ml-0.5 size-4 fill-current" />}
      </button>
      <span className="relative flex h-8 min-w-0 flex-1 items-center justify-between rounded-md has-focus-visible:ring-3 has-focus-visible:ring-ring/60">
        {peaks.map((peak, bar) => (
          <span
            key={bar}
            aria-hidden="true"
            className={cn("w-[3px] rounded-full bg-current", (bar + 0.5) / BARS > played && "opacity-35")}
            style={{ height: `${Math.max(peak * 100, 10)}%` }}
          />
        ))}
        <input
          type="range"
          min={0}
          max={seconds}
          step={0.1}
          value={Math.min(at, seconds)}
          disabled={!src}
          aria-label="Position"
          aria-valuetext={`${voiceTime(at)} of ${voiceTime(seconds)}`}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            setAt(next);
            if (audio.current) audio.current.currentTime = next;
          }}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </span>
      <span className="w-8 shrink-0 text-right text-xs tabular-nums opacity-80">
        {voiceTime(on || at > 0 ? at : seconds)}
      </span>
    </div>
  );
}

/** What a voice note says, kept folded away until asked for. */
function Transcript({ text, mine }: { text: string; mine: boolean }) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  const quiet = mine ? "text-bubble-me-foreground/75" : "text-muted-foreground";
  return (
    <div className="px-2.5 pb-1 text-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(!open);
        }}
        className={cn(
          "rounded-sm py-0.5 underline underline-offset-2 outline-none hover:no-underline focus-visible:ring-3 focus-visible:ring-ring/60",
          quiet,
        )}
      >
        {open ? "Hide transcript" : "Show transcript"}
      </button>
      <p id={id} hidden={!open} className={cn("mt-1 pr-6 leading-relaxed whitespace-pre-wrap wrap-break-word", quiet)}>
        {text}
      </p>
    </div>
  );
}

/** A sent voice note. Its sound is fetched once it scrolls into view. */
export function VoiceNote({ file, mine }: { file: TiboAttachment; mine: boolean }) {
  const box = React.useRef<HTMLDivElement>(null);
  const [sound, setSound] = React.useState<{ readonly src: string; readonly wav: Uint8Array } | null>(null);
  const [state, setState] = React.useState<"waiting" | "loading" | "failed">("waiting");

  React.useEffect(() => {
    if (!box.current) return;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      setState((now) => (now === "waiting" ? "loading" : now));
    });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, []);

  // Played from memory: Safari only plays from an address that can serve parts of a file.
  React.useEffect(() => {
    if (state !== "loading") return;
    const leaving = new AbortController();
    let src: string | null = null;
    fetch(tiboFileUrl(file.id), { signal: leaving.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Voice note answered ${response.status}`);
        const wav = new Uint8Array(await response.arrayBuffer());
        if (leaving.signal.aborted) return;
        src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
        setSound({ src, wav });
      })
      .catch((error: unknown) => {
        if (leaving.signal.aborted) return;
        console.error("Loading a voice note failed", error);
        setState("failed");
      });
    return () => {
      leaving.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [state, file.id]);

  return (
    <div ref={box} className="w-72 max-w-full">
      <VoicePlayer
        src={sound?.src ?? null}
        wav={sound?.wav ?? null}
        seconds={voiceSeconds(file.size)}
        mine={mine}
        onPlayWithoutSound={() => setState("loading")}
        className="py-1 pr-2.5 pl-1.5"
      />
      {file.transcript && <Transcript text={file.transcript} mine={mine} />}
      {state === "failed" && (
        <p className="px-2 pb-1 text-xs">Couldn't load this voice note. Press play to try again.</p>
      )}
    </div>
  );
}
