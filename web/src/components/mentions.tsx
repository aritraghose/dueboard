import type { Person } from "@dueboard/api/rpc";
import type { TiboMessage } from "@dueboard/api/tibo";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as React from "react";
import { PersonAvatar } from "@/components/person-avatar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { profileAtom, socialOverviewAtom } from "@/hooks/use-social";
import { insertMention, matchPeople, splitMentions, typedMention } from "@/lib/mentions";
import { cn } from "@/lib/utils";

type Mentions = {
  connections: readonly Person[];
  known: (username: string) => boolean;
  /** Loads the user's connections, which nothing needs until there's an @ somewhere. */
  load: () => void;
  onNavigate: (() => void) | undefined;
};

const MentionsContext = React.createContext<Mentions>({
  connections: [],
  known: () => false,
  load: () => {},
  onNavigate: undefined,
});

const NOBODY: readonly Person[] = [];
const notLoadedAtom = Atom.make(AsyncResult.initial()) as unknown as typeof socialOverviewAtom;

/** Who an @username in the chat can mean: the user's connections, and anyone a message was passed to or from. */
export function MentionsProvider({
  messages,
  onNavigate,
  children,
}: {
  messages: readonly TiboMessage[];
  onNavigate: (() => void) | undefined;
  children: React.ReactNode;
}) {
  const [asked, setAsked] = React.useState(false);
  const load = React.useCallback(() => setAsked(true), []);
  const wanted = asked || messages.some((message) => message.role !== "system_event" && message.body.includes("@"));
  const result = useAtomValue(wanted ? socialOverviewAtom : notLoadedAtom);
  const overview = AsyncResult.isSuccess(result) ? result.value : undefined;

  const value = React.useMemo((): Mentions => {
    const connections = overview?.connections.map(({ person }) => person) ?? NOBODY;
    const usernames = new Set(connections.map(({ username }) => username.toLowerCase()));
    for (const { relay } of messages) if (relay) usernames.add(relay.person.username.toLowerCase());
    return { connections, known: (username) => usernames.has(username), load, onNavigate };
  }, [overview, messages, load, onNavigate]);

  return <MentionsContext value={value}>{children}</MentionsContext>;
}

/** Plain text with its @usernames made clickable. */
export function MentionText({ children }: { children: string }) {
  const { known } = React.use(MentionsContext);
  return splitMentions(children, known).map(({ text, start, username }) =>
    username ? (
      <Mention key={start} username={username}>
        {text}
      </Mention>
    ) : (
      text
    ),
  );
}

/** One @username. Clicking it shows who they are. Someone the user doesn't know stays plain text. */
export function Mention({ username, children }: { username: string; children?: React.ReactNode }) {
  const { known } = React.use(MentionsContext);
  if (!known(username)) return children;
  return (
    <Popover>
      <PopoverTrigger
        onClick={(event) => event.stopPropagation()}
        className="cursor-pointer rounded-sm bg-current/10 px-0.5 font-medium outline-none hover:bg-current/20 focus-visible:ring-2 focus-visible:ring-ring data-open:bg-current/20"
      >
        {children}
      </PopoverTrigger>
      <MentionCard username={username} />
    </Popover>
  );
}

function MentionCard({ username, ...props }: { username: string } & React.ComponentProps<typeof PopoverContent>) {
  return (
    <PopoverContent
      side="top"
      sideOffset={6}
      collisionPadding={8}
      aria-label={`@${username}`}
      className="w-64 gap-0 overflow-hidden rounded-xl p-0"
      // React passes clicks up to the bubble the card was opened from, which would select it.
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      {...props}
    >
      <MentionProfile username={username} />
    </PopoverContent>
  );
}

function MentionProfile({ username }: { username: string }) {
  const { onNavigate } = React.use(MentionsContext);
  const result = useAtomValue(profileAtom(username));
  if (AsyncResult.isFailure(result)) {
    return <p className="p-4 text-sm text-muted-foreground">You can't see @{username}'s profile right now.</p>;
  }
  const profile = AsyncResult.isSuccess(result) ? result.value : undefined;
  const counts = profile?.counts;
  return (
    <div data-tag={profile?.color ?? "teal"} aria-busy={!profile}>
      <div aria-hidden="true" className="profile-band h-12" />
      <div className="flex flex-col gap-3 px-3.5 pb-3.5">
        <div className="-mt-6 flex flex-col gap-1.5">
          {profile ? (
            <PersonAvatar person={profile.person} className="size-12 text-base ring-3 ring-popover" />
          ) : (
            <Skeleton className="size-12 rounded-full ring-3 ring-popover" />
          )}
          <div className="min-w-0">
            {profile ? (
              <p className="truncate text-[0.9375rem] leading-snug font-semibold">{profile.person.name}</p>
            ) : (
              <Skeleton className="my-0.5 h-4 w-28" />
            )}
            <p className="truncate text-muted-foreground">@{profile?.person.username ?? username}</p>
          </div>
          {counts && (
            <p className="flex gap-3 text-muted-foreground tabular-nums">
              <Count n={counts.connections} one="connection" many="connections" />
              <Count n={counts.points} one="point" many="points" />
            </p>
          )}
        </div>
        <Button asChild size="sm" variant="outline" className="w-full">
          <Link to="/@{$username}" params={{ username }} onClick={onNavigate}>
            View profile
          </Link>
        </Button>
      </div>
    </div>
  );
}

function Count({ n, one, many }: { n: number; one: string; many: string }) {
  return (
    <span>
      <span className="font-semibold text-foreground">{n.toLocaleString()}</span> {n === 1 ? one : many}
    </span>
  );
}

/**
 * Lets a textarea mention people. Typing @ lists the user's connections, and clicking a mention already in
 * the draft shows who it is. Spread `inputProps` on the textarea, and put `marks` behind it and `menu` over it.
 */
export function useMentionInput({
  value,
  setValue,
  input,
  maxLength,
}: {
  value: string;
  setValue: (value: string) => void;
  input: React.RefObject<HTMLTextAreaElement | null>;
  maxLength: number;
}) {
  const { connections, known, load } = React.use(MentionsContext);
  const listId = React.useId();
  const [caret, setCaret] = React.useState<number | null>(null);
  const [active, setActive] = React.useState(0);
  const [dismissed, setDismissed] = React.useState<number | null>(null);
  const [card, setCard] = React.useState<{ username: string; start: number } | null>(null);
  const nextCaret = React.useRef<number | null>(null);
  const anchor = React.useRef<HTMLElement | null>(null);

  const typed = caret === null ? null : typedMention(value, caret);
  const found = typed && typed.start !== dismissed ? matchPeople(connections, typed.query) : [];
  const open = found.length > 0;
  const chosen = Math.min(active, found.length - 1);
  const hasAt = value.includes("@");

  React.useEffect(() => {
    if (hasAt) load();
  }, [hasAt, load]);

  React.useLayoutEffect(() => {
    if (nextCaret.current === null) return;
    input.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  }, [value, input]);

  const choose = (person: Person) => {
    if (!typed) return;
    const next = insertMention(value, typed, person.username);
    if (next.text.length > maxLength) return;
    nextCaret.current = next.caret;
    setValue(next.text);
    setCaret(next.caret);
    setActive(0);
    input.current?.focus();
  };

  const track = (element: HTMLTextAreaElement) => {
    const at = element.selectionStart === element.selectionEnd ? element.selectionStart : null;
    setCaret(at);
    const start = at === null ? null : (typedMention(element.value, at)?.start ?? null);
    // From the latest state: React can call this in the same tick as the Escape that dismissed the list.
    setDismissed((current) => (current === start ? current : null));
  };

  return {
    /** True when the key was for the list, so the textarea shouldn't act on it. */
    onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!open || event.nativeEvent.isComposing) return false;
      if (event.key === "ArrowDown") setActive((chosen + 1) % found.length);
      else if (event.key === "ArrowUp") setActive((chosen - 1 + found.length) % found.length);
      else if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
        choose(found[chosen]!);
      } else if (event.key === "Escape") setDismissed(typed?.start ?? null);
      else return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    onChange: (element: HTMLTextAreaElement) => {
      setValue(element.value);
      setActive(0);
      setCard(null);
      track(element);
    },
    inputProps: {
      "aria-autocomplete": "list",
      "aria-haspopup": "listbox",
      "aria-controls": open ? listId : undefined,
      "aria-activedescendant": open ? `${listId}-${chosen}` : undefined,
      onSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) => track(event.currentTarget),
      onBlur: () => setCaret(null),
      onClick: (event: React.MouseEvent<HTMLTextAreaElement>) => {
        const { selectionStart: at, selectionEnd } = event.currentTarget;
        const part =
          at === selectionEnd &&
          splitMentions(value, known).find(
            ({ start, text, username }) => username && at > start && at < start + text.length,
          );
        if (!part || !part.username) return;
        // The card takes the place of the list for a mention that's already whole.
        setDismissed(part.start);
        setCard({ username: part.username, start: part.start });
      },
    } satisfies React.ComponentProps<"textarea">,
    marks: (className: string) => (
      <MentionMarks
        value={value}
        known={known}
        input={input}
        cardStart={card?.start}
        anchor={anchor}
        className={className}
      />
    ),
    menu: open && (
      <div
        id={listId}
        role="listbox"
        aria-label="Your connections"
        className="absolute inset-x-0 bottom-full z-30 mb-2 max-h-64 animate-in overflow-y-auto rounded-xl bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 fade-in-0 slide-in-from-bottom-1 motion-reduce:animate-none"
      >
        {found.map((person, index) => (
          <button
            key={person.username}
            id={`${listId}-${index}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === chosen}
            onPointerMove={() => setActive(index)}
            // Keeps the textarea focused, and the phone's keyboard up.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(person)}
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg text-left px-2 py-1.5 aria-selected:bg-accent aria-selected:text-accent-foreground"
          >
            <PersonAvatar person={person} className="size-8 text-xs" />
            <span className="flex min-w-0 flex-col text-sm leading-tight">
              <span className="truncate font-medium">{person.name}</span>
              <span className="truncate text-xs text-muted-foreground">@{person.username}</span>
            </span>
          </button>
        ))}
      </div>
    ),
    card: (
      <Popover open={card !== null} onOpenChange={(next) => !next && setCard(null)}>
        <PopoverAnchor virtualRef={anchor as React.RefObject<HTMLElement>} />
        {card && (
          <MentionCard
            username={card.username}
            // Typing goes on in the textarea while the card is up.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          />
        )}
      </Popover>
    ),
  };
}

/** The draft again, invisible, behind the textarea: a textarea can't style part of its text. */
function MentionMarks({
  value,
  known,
  input,
  cardStart,
  anchor,
  className,
}: {
  value: string;
  known: (username: string) => boolean;
  input: React.RefObject<HTMLTextAreaElement | null>;
  cardStart: number | undefined;
  anchor: React.RefObject<HTMLElement | null>;
  className: string;
}) {
  const box = React.useRef<HTMLDivElement>(null);
  const parts = splitMentions(value, known);
  const any = parts.some(({ username }) => username);

  React.useLayoutEffect(() => {
    const textarea = input.current;
    if (!any || !textarea) return;
    const follow = () => {
      if (!box.current) return;
      box.current.style.width = `${textarea.clientWidth}px`;
      box.current.scrollTop = textarea.scrollTop;
    };
    follow();
    const resized = new ResizeObserver(follow);
    resized.observe(textarea);
    textarea.addEventListener("scroll", follow);
    return () => {
      resized.disconnect();
      textarea.removeEventListener("scroll", follow);
    };
  }, [any, value, input]);

  if (!any) return null;
  return (
    <div
      ref={box}
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-y-0 left-0 overflow-hidden wrap-break-word whitespace-pre-wrap text-transparent",
        className,
      )}
    >
      {parts.map(({ text, start, username }) =>
        username ? (
          <span
            key={start}
            ref={
              start === cardStart
                ? (element) => {
                    anchor.current = element;
                  }
                : undefined
            }
            className="rounded-sm bg-primary/15 box-decoration-clone"
          >
            {text}
          </span>
        ) : (
          text
        ),
      )}
      {/* A trailing line break takes no height on its own. */}
      {"\u200b"}
    </div>
  );
}
