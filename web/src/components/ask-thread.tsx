import type { AskExchange } from "@dueboard/api/ask";
import { ASK_GUEST_QUESTION_MAX_LENGTH, ASK_QUESTION_MAX_LENGTH, type AskPage, type Person } from "@dueboard/api/rpc";
import { Link } from "@tanstack/react-router";
import { SendIcon, UserRoundIcon } from "lucide-react";
import * as React from "react";
import { CharacterLoading } from "@/components/character-loading";
import { Markdown } from "@/components/markdown";
import { TometoMark } from "@/components/tometo-mark";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Message, MessageAvatar, MessageContent } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { type AskError, useAskThread } from "@/hooks/use-ask";
import { useCharacterFace } from "@/hooks/use-character-face";
import type { CharacterFace } from "@/lib/character-faces";
import { loadTurnstile, type TurnstileApi } from "@/lib/turnstile";
import { cn } from "@/lib/utils";

export function AskThread({
  page,
  signedIn,
  headerEnd,
  className,
}: {
  page: AskPage;
  signedIn: boolean;
  headerEnd?: React.ReactNode;
  className?: string;
}) {
  const { person } = page;
  const maxLength = signedIn ? ASK_QUESTION_MAX_LENGTH : ASK_GUEST_QUESTION_MAX_LENGTH;
  const { state, pending, ask, verify } = useAskThread(person.username, page.available);
  const [error, setError] = React.useState<Exclude<AskError, "verify"> | null>(null);
  /** A question sent before the bot check passed. It goes out as soon as it does. */
  const [queued, setQueued] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");

  const send = async (question: string) => {
    setError(null);
    setQueued(null);
    setDraft("");
    const result = await ask(question);
    if (result.ok) return;
    setDraft((current) => current || question);
    // The pass ran out while the page sat open: the check shows again, and the question follows it.
    if (result.error === "verify") setQueued(question);
    else setError(result.error);
  };

  const submit = (question: string) => {
    if (state.status !== "ready" || pending !== null) return;
    if (question.length > maxLength) return setError("invalid");
    if (state.needsVerification) {
      setError(null);
      setQueued(question);
      return;
    }
    void send(question);
  };

  const check = async (token: string) => {
    const passed = await verify(token);
    if (passed && queued !== null) void send(queued);
    return passed;
  };

  const exchanges = state.status === "ready" ? state.exchanges : [];
  const failed = error !== null && error !== "invalid";
  const face = useCharacterFace(
    pending !== null ? "thinking" : failed ? "oops" : draft.trim() ? "listening" : "idle",
    pending !== null,
    !failed,
  );
  return (
    <section
      aria-label={`Ask ${person.name}`}
      className={cn("relative flex flex-col overflow-hidden text-card-foreground", className)}
    >
      <MessageScrollerProvider autoScroll>
        <AskHeader person={person} typing={pending !== null} face={face} headerEnd={headerEnd} />
        <div className="min-h-0 flex-1">
          {state.status === "loading" ? (
            <CharacterLoading character="tometo" label="Finding your questions…" className="pt-24" />
          ) : state.status === "failed" ? (
            <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
              Couldn't load your questions. Reload the page to try again.
            </div>
          ) : exchanges.length === 0 && pending === null ? (
            <AskEmpty person={person} />
          ) : (
            <AskMessages exchanges={exchanges} pending={pending} />
          )}
        </div>
        <div className="flex flex-col gap-2 px-3 pt-2 pb-3 md:mx-auto md:w-1/2 md:px-0">
          {state.status === "ready" && state.needsVerification && (
            <HumanCheck siteKey={state.siteKey} onToken={check} />
          )}
          {!signedIn && error === "limited" ? (
            <SignInNudge gains="to keep asking.">That's all the questions I can take from guests for now.</SignInNudge>
          ) : !signedIn && draft.length >= maxLength ? (
            <SignInNudge gains="to send longer ones.">Guests get {maxLength} characters per message.</SignInNudge>
          ) : (
            error && (
              <p role="alert" className="px-1 text-xs text-destructive">
                {error === "invalid" ? `Write a question of up to ${maxLength} characters.` : ERROR_LINE[error]}
              </p>
            )
          )}
          <AskComposer
            name={firstName(person)}
            draft={draft}
            setDraft={setDraft}
            maxLength={maxLength}
            disabled={state.status !== "ready" || pending !== null || queued !== null}
            onSubmit={submit}
          />
          <p className="px-1 text-center text-[0.6875rem] text-muted-foreground">
            {page.self
              ? page.enabled
                ? "Your Ask page, as visitors see it. Test questions don't use your AI requests."
                : "Your Ask page is off, so only you can see it. Test questions don't use your AI requests."
              : `Tometo is an AI answering for ${firstName(person)} from what they shared. It can be wrong. ${firstName(person)} can read your questions.`}
          </p>
        </div>
      </MessageScrollerProvider>
    </section>
  );
}

const firstName = (person: Person) => person.name.trim().split(/\s+/)[0] || `@${person.username}`;

const ERROR_LINE: Record<Exclude<AskError, "verify" | "invalid">, string> = {
  off: "This Ask page isn't available right now.",
  unavailable: "Answers are unavailable right now. Try again later.",
  limited: "You've asked a lot in a short time. Try again later.",
  busy: "Still answering your last question.",
  network: "Couldn't send your question. Check your connection and try again.",
};

/** Tometo, at a logged-out visitor's limit. Signing in is what lifts it. */
function SignInNudge({ children, gains }: { children: React.ReactNode; gains: string }) {
  return (
    <p
      role="status"
      className="rounded-2xl border border-bubble-tibo-border bg-bubble-tibo px-3 py-2 text-sm text-pretty text-bubble-tibo-foreground"
    >
      {children}{" "}
      <Link
        to="/auth"
        className="rounded-sm font-medium text-primary underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Sign in
      </Link>{" "}
      {gains}
    </p>
  );
}

function AskHeader({
  person,
  typing,
  face,
  headerEnd,
}: {
  person: Person;
  typing: boolean;
  face: CharacterFace;
  headerEnd?: React.ReactNode;
}) {
  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center pt-3">
      <div className="flex flex-col items-center">
        <div className="rounded-full border border-bubble-tibo-border bg-bubble-tibo p-1 shadow-lg">
          <TometoMark face={face} className="size-11" />
        </div>
        <div className="-mt-2 flex flex-col items-center rounded-2xl border border-bubble-tibo-border bg-bubble-tibo px-3.5 py-0.5 text-bubble-tibo-foreground shadow-md">
          <h2 className="text-[0.9375rem] leading-snug font-semibold">Tometo</h2>
          <p aria-live="polite" className="-mt-0.5 pb-0.5 text-[0.6875rem] leading-tight text-muted-foreground">
            {typing ? "typing…" : `Answers for @${person.username}`}
          </p>
        </div>
      </div>
      {headerEnd && (
        <div className="pointer-events-auto absolute top-3 right-3 flex items-center gap-2">{headerEnd}</div>
      )}
    </header>
  );
}

export function HeaderPill({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-full border border-bubble-tibo-border bg-bubble-tibo shadow-md", className)}>
      {children}
    </div>
  );
}

export function ProfileButton({ person }: { person: Person }) {
  return (
    <Button
      asChild
      variant="ghost"
      size="sm"
      className="h-8 rounded-full px-3 font-medium text-primary hover:bg-primary/10 hover:text-primary"
    >
      <Link to="/@{$username}" params={{ username: person.username }}>
        <UserRoundIcon />
        <span className="max-sm:sr-only">{firstName(person)}'s profile</span>
      </Link>
    </Button>
  );
}

function AskEmpty({ person }: { person: Person }) {
  const name = firstName(person);
  return (
    <Empty className="h-full pt-24">
      <EmptyHeader>
        <EmptyMedia>
          <TometoMark className="size-12" />
        </EmptyMedia>
        <EmptyTitle>Ask me about {name}</EmptyTitle>
        <EmptyDescription>
          I'm Tometo, an AI answering for @{person.username}. I only know what {name} wrote for me, so if they didn't
          cover something, I'll say so.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function AskMessages({ exchanges, pending }: { exchanges: readonly AskExchange[]; pending: string | null }) {
  return (
    <MessageScroller className="h-full">
      <MessageScrollerViewport aria-label="Questions and answers" className="scroll-fade [--scroll-fade-t-size:6rem]">
        <MessageScrollerContent aria-busy={pending !== null} className="gap-4 pt-24 pb-5 pr-3 pl-1 md:px-4">
          {exchanges.map((exchange) => (
            <MessageScrollerItem key={exchange.id} messageId={exchange.id} className="flex flex-col gap-4">
              <Question text={exchange.question} />
              <Answer text={exchange.answer} />
            </MessageScrollerItem>
          ))}
          {pending !== null && (
            <MessageScrollerItem messageId="pending" className="flex flex-col gap-4">
              <Question text={pending} sending />
              <TypingBubble />
            </MessageScrollerItem>
          )}
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton />
    </MessageScroller>
  );
}

/** A finished conversation, read-only, for the owner's question log. */
export function AskTranscript({
  exchanges,
  className,
}: {
  exchanges: readonly Pick<AskExchange, "id" | "question" | "answer">[];
  className?: string;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need focus here to scroll
    <section tabIndex={0} aria-label="Conversation" className={cn("scrollbar-thin overflow-y-auto", className)}>
      <ol className="flex flex-col gap-4">
        {exchanges.map((exchange) => (
          <li key={exchange.id} className="flex flex-col gap-4">
            <Question text={exchange.question} />
            <Answer text={exchange.answer} />
          </li>
        ))}
      </ol>
    </section>
  );
}

function Question({ text, sending = false }: { text: string; sending?: boolean }) {
  return (
    <Message align="end" className={cn("items-end", sending && "opacity-60")}>
      <MessageContent className="pl-10">
        <Bubble align="end" variant="outline" className="max-w-[min(85%,32rem)]">
          <BubbleContent className="rounded-2xl border-transparent! bg-bubble-me! px-3.5 py-2 whitespace-pre-wrap text-bubble-me-foreground!">
            {text}
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

function Answer({ text }: { text: string }) {
  return (
    <Message align="start" className="items-end">
      <MessageAvatar className="mb-0.5 overflow-visible rounded-none bg-transparent">
        <TometoMark live={false} className="size-9" />
      </MessageAvatar>
      <MessageContent className="pr-8">
        <Bubble align="start" variant="outline" className="max-w-[min(85%,32rem)]">
          <BubbleContent className="rounded-2xl border-bubble-tibo-border! bg-bubble-tibo! px-3.5 py-2 text-bubble-tibo-foreground!">
            <Markdown>{text}</Markdown>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

function TypingBubble() {
  return (
    <div role="status" aria-label="Tometo is typing" className="flex pl-11">
      <div className="flex h-8 items-center gap-1 rounded-full border border-bubble-tibo-border bg-bubble-tibo px-3">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            aria-hidden="true"
            className="size-1.5 animate-tibo-typing rounded-full bg-muted-foreground"
            style={{ animationDelay: `${dot * 150}ms` }}
          />
        ))}
      </div>
    </div>
  );
}

function AskComposer({
  name,
  draft,
  setDraft,
  maxLength,
  disabled,
  onSubmit,
}: {
  name: string;
  draft: string;
  setDraft: (value: string) => void;
  maxLength: number;
  disabled: boolean;
  onSubmit: (question: string) => void;
}) {
  const formRef = React.useRef<HTMLFormElement>(null);
  const question = draft.trim();
  const over = draft.length > maxLength;
  const canSend = question.length > 0 && !over && !disabled;
  const near = draft.length >= maxLength * 0.8;
  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) onSubmit(question);
      }}
    >
      <InputGroup className="rounded-2xl! border-composer-border! bg-composer!">
        <InputGroupTextarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={`Ask about ${name}…`}
          aria-label={`Your question about ${name}`}
          aria-invalid={over || undefined}
          className={cn("max-h-40 min-h-12 py-3 text-sm md:min-h-12", !near && "pr-12")}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              formRef.current?.requestSubmit();
            }
          }}
        />
        <InputGroupAddon
          align="block-end"
          className={cn("pt-0 pb-1.5", !near && "absolute right-0 bottom-0 w-auto p-2")}
        >
          {near && (
            <span className={cn("text-xs text-muted-foreground tabular-nums", over && "text-destructive")}>
              {draft.length}/{maxLength}
            </span>
          )}
          <InputGroupButton
            type="submit"
            variant="ghost"
            size="icon-sm"
            className="ml-auto rounded-full text-primary hover:bg-primary/10 hover:text-primary aria-disabled:pointer-events-none aria-disabled:text-muted-foreground aria-disabled:opacity-60"
            aria-label="Ask"
            aria-disabled={!canSend}
          >
            <SendIcon className="size-5" />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

/** The bot check, run when the page opens. Tometo asks; Cloudflare's box answers, usually by itself. */
function HumanCheck({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => Promise<boolean> }) {
  const container = React.useRef<HTMLDivElement>(null);
  const callback = React.useRef(onToken);
  callback.current = onToken;
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    let api: TurnstileApi | null = null;
    let widget: string | null = null;
    let cancelled = false;
    setFailed(false);
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled || !container.current) return;
        api = turnstile;
        widget = turnstile.render(container.current, {
          sitekey: siteKey,
          action: "ask",
          theme: "auto",
          size: "flexible",
          callback: (token) => {
            void callback.current(token).then((passed) => {
              if (!cancelled && !passed) setFailed(true);
            });
          },
          "error-callback": () => setFailed(true),
          "expired-callback": () => {
            if (widget && api) api.reset(widget);
          },
        });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (widget && api) api.remove(widget);
    };
  }, [siteKey, attempt]);

  return (
    <div className="flex animate-skeleton flex-col gap-2.5 rounded-2xl border border-bubble-tibo-border bg-bubble-tibo p-3 text-sm text-bubble-tibo-foreground">
      <p role="status" className="text-balance">
        {failed
          ? "Hmm, that didn't go through. Give it another go?"
          : "Quick one before we talk: you're human, right? Bots don't get past me."}
      </p>
      <div ref={container} className={cn("min-h-16", failed && "hidden")} />
      {failed && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => setAttempt((n) => n + 1)}
        >
          Try again
        </Button>
      )}
    </div>
  );
}
