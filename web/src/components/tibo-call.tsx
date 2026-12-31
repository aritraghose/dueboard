import { callLines, type TiboCallEnd, type TiboMessage, voiceTime } from "@dueboard/api/tibo";
import {
  CheckIcon,
  ChevronDownIcon,
  MessageCircleIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  PhoneOffIcon,
} from "lucide-react";
import * as React from "react";
import { TiboMark } from "@/components/tibo-mark";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { useTibo, useTiboCall, useTiboThread } from "@/hooks/use-tibo";
import type { CharacterFace } from "@/lib/character-faces";
import { isDemo } from "@/lib/demo";
import { caption, type TiboCallState } from "@/lib/tibo-call";
import { activityFace } from "@/lib/tibo-face";
import { cn } from "@/lib/utils";

/** Starts a call, or goes back to the one that's on. */
export function CallButton() {
  const { calls } = useTibo();
  const call = useTiboCall();
  const { limitReached } = useTiboThread();
  if (isDemo()) return null;
  const on = call !== null && call.phase !== "ended";
  const label = on ? "Back to the call" : "Call Tibo";
  return (
    <button
      type="button"
      onClick={() => void calls.start()}
      disabled={limitReached && !on}
      aria-label={label}
      title={on ? label : "Call Tibo. A call uses one message a minute."}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full text-foreground/80 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
        on && "bg-success text-white hover:bg-success hover:text-white",
      )}
    >
      <PhoneIcon className="size-4" />
    </button>
  );
}

function callFace(call: TiboCallState, step: CharacterFace | null): CharacterFace {
  if (call.phase === "ended") return call.problem ? "oops" : "done";
  if (call.phase === "waiting") return "searching";
  if (call.phase !== "live") return "idle";
  if (call.talking) return "talking";
  return step ?? (call.muted ? "idle" : "listening");
}

/** What Tibo's screen shows on the call: his voice as it plays, or the thing he is doing. */
function useCallFace(call: TiboCallState): CharacterFace {
  const { activities } = useTiboThread();
  const step = Object.values(activities).findLast(
    (activity) =>
      activity.kind === "tool" &&
      activity.status === "running" &&
      activity.parentId !== undefined &&
      activities[activity.parentId]?.kind === "call",
  );
  return callFace(call, step ? activityFace(step) : null);
}

function useCallStatus(call: TiboCallState): string {
  const [now, setNow] = React.useState(Date.now);
  const ticking = call.phase === "live";
  React.useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [ticking]);
  switch (call.phase) {
    case "asking":
      return "Allow the microphone to call";
    case "ringing":
      return "Calling…";
    case "waiting":
      return "Reconnecting…";
    case "ended":
      return call.since === null
        ? "Call ended"
        : `Call ended after ${callTime(((call.endedAt ?? now) - call.since) / 1000)}`;
    case "live":
      return voiceTime(Math.max((now - (call.since ?? now)) / 1000, 0));
  }
}

/** The call, full screen on a phone and in the chat's place on a wider one. */
export function CallScreen() {
  const { calls } = useTibo();
  const call = useTiboCall();
  const isMobile = useIsMobile();
  // Keeps the last call on it while the screen slides away.
  const last = React.useRef(call);
  if (call) last.current = call;
  return (
    <Sheet open={call !== null && !call.minimized} onOpenChange={(open) => !open && calls.minimize(true)}>
      <SheetContent
        side={isMobile ? "bottom" : "right"}
        showCloseButton={false}
        // The first control is the way out, not hanging up.
        onInteractOutside={(event) => event.preventDefault()}
        className={
          "call-sky gap-0 overflow-hidden p-0 " +
          "data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-auto data-[side=right]:w-[calc(100%-1.5rem)] data-[side=right]:rounded-3xl data-[side=right]:border data-[side=right]:shadow-xl data-[side=right]:sm:max-w-md " +
          "data-[side=bottom]:inset-0 data-[side=bottom]:h-dvh data-[side=bottom]:border-0"
        }
      >
        <SheetTitle className="sr-only">Call with Tibo</SheetTitle>
        <SheetDescription className="sr-only">
          Talk to Tibo. Closing this keeps the call going in a small bar.
        </SheetDescription>
        {last.current && <CallView call={last.current} />}
      </SheetContent>
    </Sheet>
  );
}

function CallView({ call }: { call: TiboCallState }) {
  const { calls, setOpen } = useTibo();
  const face = useCallFace(call);
  const status = useCallStatus(call);
  const over = call.phase === "ended";
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center px-6 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]">
      <Button
        variant="ghost"
        size="icon-lg"
        aria-label={over ? "Close" : "Minimize the call"}
        title={over ? "Close" : "Minimize the call"}
        onClick={() => calls.minimize(true)}
        className="-ml-2 self-start rounded-full"
      >
        <ChevronDownIcon className="size-5" />
      </Button>

      <div className="flex flex-col items-center gap-1 pt-2 text-center">
        <p className="text-title font-semibold">Tibo</p>
        <p role={call.phase === "live" ? "timer" : "status"} className="text-base text-muted-foreground tabular-nums">
          {status}
        </p>
      </div>

      <div className="flex min-h-32 flex-1 items-center py-4">
        <TiboMark
          face={face}
          voice={calls.level}
          className={cn("size-[min(12rem,46vw,26dvh)]", call.phase === "ringing" && "motion-safe:animate-loading-hop")}
        />
      </div>

      <div className="flex min-h-40 w-full max-w-sm flex-col justify-end gap-3 pb-7">
        {call.problem ? (
          <p role="alert" className="text-center text-base text-balance">
            {call.problem}
          </p>
        ) : (
          <>
            <Captions call={call} />
            <Did did={call.did} />
          </>
        )}
      </div>

      {over ? (
        <div className="flex h-24 items-start justify-center gap-3">
          {call.problem && (
            <>
              <Button size="lg" onClick={() => void calls.start()}>
                <PhoneIcon /> Call again
              </Button>
              <Button size="lg" variant="outline" onClick={() => calls.minimize(true)}>
                Close
              </Button>
            </>
          )}
        </div>
      ) : (
        <div className="grid h-24 w-full max-w-xs grid-cols-3 items-start justify-items-center">
          <Control
            label={call.muted ? "Unmute" : "Mute"}
            pressed={call.muted}
            disabled={call.phase === "asking"}
            onClick={() => calls.mute(!call.muted)}
          >
            {call.muted ? <MicOffIcon /> : <MicIcon />}
          </Control>
          <Control label="End" name="End the call" danger onClick={calls.hangUp}>
            <PhoneOffIcon />
          </Control>
          <Control
            label="Chat"
            name="Open the chat and keep talking"
            onClick={() => {
              calls.minimize(true);
              setOpen(true);
            }}
          >
            <MessageCircleIcon />
          </Control>
        </div>
      )}
    </div>
  );
}

function Control({
  label,
  name,
  pressed,
  danger = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  name?: string;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={name}
      aria-pressed={pressed}
      className="group/control flex flex-col items-center gap-2 text-sm outline-none disabled:opacity-50"
    >
      <span
        className={cn(
          "grid size-16 place-items-center rounded-full border shadow-sm transition-colors group-focus-visible/control:ring-4 group-focus-visible/control:ring-ring/60 [&_svg]:size-6",
          danger
            ? "border-transparent bg-destructive text-white group-hover/control:bg-destructive/85"
            : pressed
              ? "border-transparent bg-foreground text-background"
              : "border-bubble-tibo-border bg-bubble-tibo text-bubble-tibo-foreground group-hover/control:bg-accent",
        )}
      >
        {children}
      </span>
      {label}
    </button>
  );
}

/** What's being said right now, a few words at a time. The whole conversation is on the card afterwards. */
function Captions({ call }: { call: TiboCallState }) {
  const line = call.lines.at(-1);
  if (call.phase === "ended" || !line) return null;
  const { text, part } = caption(line.text);
  return (
    <p
      key={`${line.id}-${part}`}
      className={cn(
        "text-center text-base text-balance motion-safe:animate-in motion-safe:fade-in-0",
        line.who === "tibo" ? "font-medium" : "text-muted-foreground",
      )}
    >
      <span className="sr-only">{line.who === "tibo" ? "Tibo: " : "You: "}</span>
      {text}
    </p>
  );
}

function Did({ did }: { did: readonly string[] }) {
  return (
    <ul aria-label="What Tibo did" aria-live="polite" className="flex flex-col items-center gap-1.5 empty:hidden">
      {did.slice(-1).map((text, index) => (
        <li
          key={did.length + index}
          className="flex max-w-full items-center gap-1.5 rounded-full border border-bubble-tibo-border bg-bubble-tibo px-3 py-1 text-sm text-bubble-tibo-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2"
        >
          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
          <span className="truncate">{text}</span>
        </li>
      ))}
    </ul>
  );
}

/** The minimized call: in the chat above the message box, or floating over any other page. */
export function CallBar({ className }: { className?: string }) {
  const { calls } = useTibo();
  const call = useTiboCall();
  if (!call?.minimized) return null;
  return <Bar call={call} calls={calls} className={className} />;
}

function Bar({
  call,
  calls,
  className,
}: {
  call: TiboCallState;
  calls: ReturnType<typeof useTibo>["calls"];
  className?: string;
}) {
  const face = useCallFace(call);
  const status = useCallStatus(call);
  const over = call.phase === "ended";
  return (
    <section
      aria-label="Call with Tibo"
      className={cn(
        "flex h-14 items-center gap-1 rounded-full border border-bubble-tibo-border bg-bubble-tibo pr-2 pl-1.5 text-bubble-tibo-foreground shadow-lg",
        className,
      )}
    >
      <button
        type="button"
        aria-label="Back to the call"
        title="Back to the call"
        onClick={() => calls.minimize(false)}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-full pr-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/60"
      >
        <TiboMark face={face} voice={calls.level} className="size-11" />
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-sm font-semibold">{over ? "Tibo" : "On a call with Tibo"}</span>
          <span className="block truncate text-xs text-muted-foreground tabular-nums">{status}</span>
        </span>
      </button>
      {!over && (
        <>
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label={call.muted ? "Unmute" : "Mute"}
            aria-pressed={call.muted}
            onClick={() => calls.mute(!call.muted)}
            className={cn(
              "rounded-full",
              call.muted && "bg-foreground text-background hover:bg-foreground/85 hover:text-background",
            )}
          >
            {call.muted ? <MicOffIcon /> : <MicIcon />}
          </Button>
          <Button
            size="icon-lg"
            aria-label="End the call"
            onClick={calls.hangUp}
            className="rounded-full bg-destructive text-white hover:bg-destructive/85"
          >
            <PhoneOffIcon />
          </Button>
        </>
      )}
    </section>
  );
}

const ENDED: Partial<Record<TiboCallEnd, string>> = {
  time: "It reached the longest a call can be.",
  limit: "You ran out of messages for this month.",
  quiet: "It ended after a while with nobody talking.",
  lost: "The connection was lost.",
};

function callTime(seconds: number): string {
  if (seconds < 60) return `${Math.max(Math.round(seconds), 1)} sec`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return rest === 0 || minutes >= 10 ? `${minutes} min` : `${minutes} min ${rest} sec`;
}

/** A call that's over, in the chat. What was said is folded away until asked for. */
export function CallCard({ message, children }: { message: TiboMessage; children?: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  const { call } = message;
  if (!call) return null;
  const lines = callLines(message.body);
  const ended = ENDED[call.end];
  const at = new Date(call.startedAt);
  return (
    <article
      id={`tibo-message-${message.id}`}
      aria-label="Voice call"
      className="mx-auto my-1 flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-bubble-tibo-border bg-bubble-tibo p-3.5 text-sm text-bubble-tibo-foreground"
    >
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
          <PhoneIcon aria-hidden="true" className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">Voice call</h3>
          <p className="text-xs text-muted-foreground">
            {callTime(call.seconds)}, started at{" "}
            <time dateTime={at.toISOString()}>
              {at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
            </time>
          </p>
        </div>
      </div>
      {ended && <p className="text-xs text-muted-foreground">{ended}</p>}
      {children}
      {lines.length > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className="rounded-sm py-0.5 text-xs text-muted-foreground underline underline-offset-2 outline-none hover:no-underline focus-visible:ring-3 focus-visible:ring-ring/60"
          >
            {open ? "Hide transcript" : "Show transcript"}
          </button>
          <ol
            id={id}
            hidden={!open}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a long transcript scrolls, which the keyboard needs focus for.
            tabIndex={0}
            aria-label="Transcript"
            className="mt-2 max-h-80 space-y-2.5 overflow-y-auto rounded-xl border bg-background/60 p-3 leading-relaxed outline-none scrollbar-thin focus-visible:ring-3 focus-visible:ring-ring/60"
          >
            {lines.map((line, index) => (
              <li key={index} className="wrap-break-word">
                <span
                  className={cn(
                    "block text-xs font-semibold",
                    line.who === "tibo" ? "text-primary" : "text-muted-foreground",
                  )}
                >
                  {line.who === "tibo" ? "Tibo" : "You"}
                </span>
                {line.text}
              </li>
            ))}
          </ol>
        </div>
      )}
    </article>
  );
}
