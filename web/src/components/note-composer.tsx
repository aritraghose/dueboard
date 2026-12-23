import type { Note, Privacy } from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ArrowUpIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";
import { LiveToggle, PrivacyPill } from "@/components/privacy-controls";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { type MenuUser, UserAvatar } from "@/components/user-menu";
import { useBootstrap } from "@/hooks/use-bootstrap";
import { notesCountAtom } from "@/hooks/use-day";
import { useKeyShortcut } from "@/hooks/use-key-shortcut";
import { useNoteActions } from "@/hooks/use-notes";
import { failureMessage } from "@/hooks/use-tasks";
import type { LocalDate } from "@/lib/dates";
import { cleanNoteBody, NOTE_BODY_MAX_LENGTH, NOTE_WARN_AT, noteCount } from "@/lib/notes";
import { PRIVACY_HINT } from "@/lib/privacy";
import { cn } from "@/lib/utils";

export function NoteCountdown({ length, className }: { length: number; className?: string }) {
  const left = NOTE_BODY_MAX_LENGTH - length;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "text-xs tabular-nums",
        left <= NOTE_WARN_AT ? "text-note-limit-ink" : "text-muted-foreground",
        className,
      )}
    >
      {left}
    </span>
  );
}

export function NoteRing({ length }: { length: number }) {
  const left = NOTE_BODY_MAX_LENGTH - length;
  const warn = left <= NOTE_WARN_AT;
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const share = Math.min(length / NOTE_BODY_MAX_LENGTH, 1);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative grid place-items-center transition-[width,height] duration-150 ease-out",
        warn ? "size-6" : "size-4.5",
        length === 0 && "opacity-50",
      )}
    >
      <svg viewBox="0 0 22 22" className="absolute inset-0 size-full -rotate-90">
        <circle cx="11" cy="11" r={radius} fill="none" strokeWidth="2" className="stroke-border" />
        <circle
          cx="11"
          cy="11"
          r={radius}
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - share)}
          className={cn(
            "transition-[stroke-dashoffset] duration-150 ease-out",
            warn ? "stroke-note-limit" : "stroke-note-meter",
          )}
        />
      </svg>
      {warn && <span className="text-[0.625rem] font-medium text-note-limit-ink tabular-nums">{left}</span>}
    </span>
  );
}

export type PendingNote = {
  readonly key: string;
  readonly body: string;
  readonly privacy: Privacy;
  readonly shareToLive: boolean;
  readonly id?: string;
};

function usePostNote(today: LocalDate | null) {
  const { create } = useNoteActions();
  return async (body: string, options: { privacy?: Privacy; shareToLive?: boolean } = {}): Promise<Note | null> => {
    if (!today) return null;
    const exit = await create({ body, date: today, ...options });
    if (Exit.isSuccess(exit)) return exit.value;
    toast.error(failureMessage(exit, "Couldn't post the note."));
    return null;
  };
}

/** With `quiet`, who can see the note stays out of sight until writing starts. */
export function CompactNoteComposer({
  today,
  footer,
  quiet = false,
}: {
  today: LocalDate | null;
  footer?: ReactNode;
  quiet?: boolean;
}) {
  const [writing, setWriting] = useState(false);
  const details = !quiet || writing;
  const settings = useBootstrap()?.settings;
  const [text, setText] = useState("");
  const [posting, setPosting] = useState(false);
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [shareToLive, setShareToLive] = useState<boolean | null>(null);
  const post = usePostNote(today);
  const body = cleanNoteBody(text);
  const shownPrivacy = privacy ?? settings?.defaultPrivacy ?? "connections";
  const shownShare = shareToLive ?? settings?.defaultShareToLive ?? true;

  return (
    <form
      className="flex flex-col gap-1.5"
      onFocus={() => setWriting(true)}
      onSubmit={async (event) => {
        event.preventDefault();
        if (!body || posting) return;
        setPosting(true);
        setText("");
        const note = await post(body, { privacy: shownPrivacy, shareToLive: shownShare });
        setPosting(false);
        if (note) {
          toast("Note posted.");
          setWriting(false);
        } else setText((current) => current || body);
      }}
    >
      <InputGroup className="rounded-full bg-background/60">
        <InputGroupInput
          value={text}
          onChange={(event) => setText(event.target.value)}
          maxLength={NOTE_BODY_MAX_LENGTH}
          placeholder="Post a note…"
          aria-label={`Note for today, up to ${NOTE_BODY_MAX_LENGTH} characters`}
          enterKeyHint="send"
        />
        <InputGroupAddon align="inline-end">
          {details && (
            <InputGroupText>
              <NoteCountdown length={text.length} className="text-sm" />
            </InputGroupText>
          )}
          <InputGroupButton
            type="submit"
            variant="default"
            size="icon-xs"
            className="rounded-full"
            aria-label="Post note"
            disabled={!body || posting || !today}
          >
            {posting ? <Spinner /> : <ArrowUpIcon />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {details && (
        <div className="flex items-center gap-0.5 px-1 max-md:pr-12">
          <PrivacyPill value={shownPrivacy} onChange={setPrivacy} />
          <LiveToggle value={shownShare} onChange={setShareToLive} />
          <div className="ml-auto min-w-0 shrink-0">{footer}</div>
        </div>
      )}
    </form>
  );
}

export function NoteComposer({
  user,
  today,
  onPending,
  onSettled,
}: {
  user: MenuUser;
  today: LocalDate | null;
  onPending: (note: PendingNote) => void;
  onSettled: (key: string, id: string | null) => void;
}) {
  const settings = useBootstrap()?.settings;
  const [text, setText] = useState("");
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [shareToLive, setShareToLive] = useState<boolean | null>(null);
  const post = usePostNote(today);
  const inputId = useId();
  const hintId = useId();

  const shownPrivacy = privacy ?? settings?.defaultPrivacy ?? "connections";
  const shownShare = shareToLive ?? settings?.defaultShareToLive ?? true;
  const body = cleanNoteBody(text);

  useKeyShortcut("n", () => document.getElementById(inputId)?.focus());

  return (
    <form
      className="flex gap-3 rounded-xl border bg-card px-3.5 py-3 shadow-(--card-shadow) transition-shadow focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!body || !today) return;
        const key = crypto.randomUUID();
        onPending({ key, body, privacy: shownPrivacy, shareToLive: shownShare });
        setText("");
        const note = await post(body, { privacy: shownPrivacy, shareToLive: shownShare });
        onSettled(key, note?.id ?? null);
        if (!note) setText((current) => current || body);
      }}
    >
      <UserAvatar user={user} className="size-8" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <label htmlFor={inputId} className="sr-only">
          Note for today, up to {NOTE_BODY_MAX_LENGTH} characters
        </label>
        <input
          id={inputId}
          value={text}
          onChange={(event) => setText(event.target.value)}
          maxLength={NOTE_BODY_MAX_LENGTH}
          placeholder="What happened today?"
          autoComplete="off"
          enterKeyHint="send"
          aria-describedby={hintId}
          aria-keyshortcuts="N"
          className="min-w-0 bg-transparent py-1 text-base outline-none placeholder:text-muted-foreground/60"
        />
        <p id={hintId} className="sr-only">
          {PRIVACY_HINT[shownPrivacy]}
        </p>
        <div className="flex flex-wrap items-center gap-1 border-t pt-2">
          <PrivacyPill value={shownPrivacy} onChange={setPrivacy} />
          <LiveToggle value={shownShare} onChange={setShareToLive} />
          <div className="ml-auto flex items-center gap-2.5">
            <NoteRing length={text.length} />
            <span aria-hidden="true" className="h-5 w-px bg-border" />
            <Button type="submit" size="sm" className="h-7 rounded-full px-4" disabled={!body || !today}>
              Post
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}

export function TodayNotes({ today }: { today: LocalDate }) {
  const result = useAtomValue(notesCountAtom(today));
  const count = AsyncResult.isSuccess(result) ? result.value : 0;
  if (count === 0) return null;
  return (
    <Link
      to="/notes"
      className="rounded-sm px-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {noteCount(count)} today
    </Link>
  );
}
