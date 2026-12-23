import {
  ArrowLeftRightIcon,
  BookOpenIcon,
  ListChecksIcon,
  type LucideIcon,
  MessageCircleQuestionIcon,
  RadioIcon,
  TimerIcon,
  UserRoundIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DemoControls, DemoFrame, useDemo } from "@/components/landing/demo-player";
import { TiboMark } from "@/components/tibo-mark";
import type { DemoScene } from "@/lib/demo";
import { cn } from "@/lib/utils";

interface Feature {
  readonly id: DemoScene;
  readonly title: string;
  readonly summary: string;
  /** Tibo's own features wear Tibo's face. */
  readonly icon: LucideIcon | null;
}

const FEATURES: readonly Feature[] = [
  {
    id: "plan",
    title: "Tasks, habits & goals",
    summary: "Settle your tasks, check off habits or move your goals forward. Everything flexible and interconnected.",
    icon: ListChecksIcon,
  },
  {
    id: "live",
    title: "Connections & Live",
    summary: "Broadcast what you are getting done and see what your friends are checking off, in real time.",
    icon: RadioIcon,
  },
  {
    id: "tibo",
    title: "Tibo on your board",
    summary: "Ask Tibo to settle a task, move a goal or literally anything on your behalf across the app.",
    icon: null,
  },
  {
    id: "relays",
    title: "Relays",
    summary: "Pass messages to your friends by just asking Tibo and let him become the middleman.",
    icon: ArrowLeftRightIcon,
  },
  {
    id: "ask",
    title: "Ask page",
    summary: "Let Tibo become your spokesperson. Tibo will only reply based on the context you set.",
    icon: MessageCircleQuestionIcon,
  },
  {
    id: "notes-sessions",
    title: "Notes and Sessions",
    summary:
      "Share quick notes about what you are doing, how your day is going, or just random stuff. Or, start a Focus Session.",
    icon: TimerIcon,
  },
  {
    id: "diary",
    title: "Diary",
    summary:
      "Every settled task, checked off habit, moved goal, completed focus session, and note forms your day. Your days form your diary.",
    icon: BookOpenIcon,
  },
  {
    id: "profile",
    title: "Profile & graph",
    summary: "Your profile, everything summed up at one place.",
    icon: UserRoundIcon,
  },
];

function FeatureIcon({ icon: Icon, className }: { icon: LucideIcon | null; className?: string }) {
  return Icon ? <Icon aria-hidden="true" className={className} /> : <TiboMark className={className} />;
}

function Progress({ value }: { value: number }) {
  return (
    <span aria-hidden="true" className="block h-0.5 overflow-hidden rounded-full bg-foreground/10">
      <span
        className={cn(
          "block h-full origin-left rounded-full bg-primary",
          value > 0 && "transition-transform duration-300 ease-linear",
        )}
        style={{ transform: `scaleX(${value})` }}
      />
    </span>
  );
}

export function FeatureShowcase() {
  const [index, setIndex] = useState(0);
  const active = FEATURES[index]!;
  const demo = useDemo(active.id, () => setIndex((current) => (current + 1) % FEATURES.length));
  const progress = demo.state?.scene === active.id ? demo.state.progress : 0;

  const pick = (next: number) => {
    if (next === index) demo.controller?.reset();
    setIndex(next);
    demo.controller?.play();
  };

  const strip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const item = strip.current?.children[index] as HTMLElement | undefined;
    if (!strip.current || !item) return;
    strip.current.scrollTo({ left: item.offsetLeft - (strip.current.clientWidth - item.clientWidth) / 2 });
  }, [index]);

  return (
    <section id="features" aria-labelledby="features-heading" className="scroll-mt-24 py-16 sm:py-24">
      <h2 id="features-heading" className="text-section font-[630] text-balance">
        Everything inside Dueboard.
      </h2>

      <div className="mt-6 grid gap-4 lg:mt-8 lg:grid-cols-[17.5rem_minmax(0,1fr)] lg:gap-8">
        <div className="flex min-w-0 flex-col gap-3 lg:hidden">
          <ul ref={strip} className="relative -mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
            {FEATURES.map(({ id, title, icon }, item) => (
              <li key={id} className="shrink-0">
                <button
                  type="button"
                  aria-current={item === index}
                  onClick={() => pick(item)}
                  className={cn(
                    "inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                    item === index
                      ? "border-transparent bg-primary text-primary-foreground"
                      : "bg-card/80 text-muted-foreground hover:text-foreground",
                  )}
                >
                  <FeatureIcon icon={icon} className="size-4 shrink-0" />
                  {title}
                </button>
              </li>
            ))}
          </ul>
          <p className="min-h-[4lh] text-sm text-pretty text-muted-foreground sm:min-h-[2lh]">{active.summary}</p>
          <Progress key={active.id} value={progress} />
        </div>

        <ul className="hidden flex-col gap-0.5 lg:flex">
          {FEATURES.map(({ id, title, summary, icon }, item) => (
            <li key={id}>
              <button
                type="button"
                aria-current={item === index}
                onClick={() => pick(item)}
                className={cn(
                  "flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  item === index ? "bg-card shadow-(--card-shadow)" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="flex items-center gap-2.5 font-medium">
                  <FeatureIcon
                    icon={icon}
                    className={cn("size-4.5 shrink-0", item === index && icon && "text-primary")}
                  />
                  {title}
                </span>
                {item === index && (
                  <>
                    <span className="text-sm leading-snug text-pretty text-muted-foreground">{summary}</span>
                    <Progress value={progress} />
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>

        <div className="flex min-w-0 flex-col gap-4">
          <DemoFrame
            demo={demo}
            scene="plan"
            title={`Dueboard, showing ${active.title}`}
            minWidth={960}
            className="h-[42rem] "
          />
          <DemoControls demo={demo} />
        </div>
      </div>
    </section>
  );
}
