import type { Goal, Habit, Task } from "@dueboard/api/rpc";
import type { TiboItemKind, TiboItemRef, TiboReceipt } from "@dueboard/api/tibo";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  FlameIcon,
  type LucideIcon,
  NotebookPenIcon,
  PencilIcon,
  SquareIcon,
  TagIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";
import * as React from "react";
import { GoalBar, GoalMeta } from "@/components/goal-progress";
import { HabitRing } from "@/components/habit-ring";
import { TaskMeta } from "@/components/task-list";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Trace, TraceIcon, TraceLine } from "@/components/ui/trace";
import { useTimeZone } from "@/hooks/use-bootstrap";
import { useGoalDialog } from "@/hooks/use-goal-dialog";
import { goalAtom, useGoalColor } from "@/hooks/use-goals";
import { useHabitDialog } from "@/hooks/use-habit-dialog";
import { habitAtom, useHabitColor } from "@/hooks/use-habits";
import { useToday } from "@/hooks/use-now";
import { useTaskDialog } from "@/hooks/use-task-dialog";
import { taskAtom, useTagMap, useTaskActions } from "@/hooks/use-tasks";
import type { LocalDate } from "@/lib/dates";
import { roundPercent } from "@/lib/goals";
import { isOverdue } from "@/lib/tasks";
import { cn } from "@/lib/utils";

const GoalDialog = React.lazy(() =>
  import("@/components/goal-dialog").then((module) => ({ default: module.GoalDialog })),
);
const HabitDialog = React.lazy(() =>
  import("@/components/habit-dialog").then((module) => ({ default: module.HabitDialog })),
);
const TaskDialog = React.lazy(() =>
  import("@/components/task-card").then((module) => ({ default: module.TaskDialog })),
);

type Openers = {
  readonly today: LocalDate | null;
  readonly openTask: (task: Task) => void;
  readonly openHabit: (habit: Habit) => void;
  readonly openGoal: (goal: Goal) => void;
};

const ItemsContext = React.createContext<Openers | null>(null);

export function TiboItemsProvider({ children }: { children: React.ReactNode }) {
  const today = useToday(useTimeZone());
  const task = useTaskDialog();
  const habit = useHabitDialog();
  const goal = useGoalDialog();
  const openers = React.useMemo(
    () => ({ today, openTask: task.openTask, openHabit: habit.openHabit, openGoal: goal.openGoal }),
    [today, task.openTask, habit.openHabit, goal.openGoal],
  );
  return (
    <ItemsContext.Provider value={openers}>
      {children}
      {today && task.open && (
        <React.Suspense fallback={null}>
          <TaskDialog
            target={task.target}
            open={task.open}
            version={task.version}
            onOpenChange={task.setOpen}
            today={today}
          />
        </React.Suspense>
      )}
      {today && habit.open && (
        <React.Suspense fallback={null}>
          <HabitDialog
            target={habit.target}
            open={habit.open}
            version={habit.version}
            onOpenChange={habit.setOpen}
            today={today}
          />
        </React.Suspense>
      )}
      {today && goal.open && (
        <React.Suspense fallback={null}>
          <GoalDialog
            target={goal.target}
            open={goal.open}
            version={goal.version}
            onOpenChange={goal.setOpen}
            today={today}
          />
        </React.Suspense>
      )}
    </ItemsContext.Provider>
  );
}

function useOpeners(): Openers {
  const openers = React.useContext(ItemsContext);
  if (!openers) throw new Error("Tibo's item cards need a TiboItemsProvider");
  return openers;
}

const QUIET_RECEIPTS = ["Remembered:", "Forgot:", "Reminder set:", "Reminder cancelled:"];
export const shownReceipts = (receipts: readonly TiboReceipt[]) =>
  receipts.filter((receipt) => receipt.failed || !QUIET_RECEIPTS.some((prefix) => receipt.text.startsWith(prefix)));

export function TiboReceipts({ receipts }: { receipts: readonly TiboReceipt[] }) {
  const cards = receipts.filter((receipt) => receipt.item || receipt.failed);
  const lines = receipts.filter((receipt) => !receipt.item && !receipt.failed);
  return (
    <div className="flex w-full flex-col gap-1.5">
      {cards.length > 0 && (
        <ul aria-label="What Tibo changed" className="flex flex-col gap-1.5">
          {cards.map((receipt, index) => (
            <li key={`${receipt.item?.id ?? "failed"}-${index}`}>
              {receipt.failed ? (
                <FailedItem receipt={receipt} />
              ) : (
                <ItemCard receipt={receipt} item={receipt.item as TiboItemRef} />
              )}
            </li>
          ))}
        </ul>
      )}
      {lines.length > 0 && (
        <Trace aria-label="What Tibo did" className="gap-1 px-1">
          {lines.map((receipt, index) => (
            <TraceLine key={index} className="text-xs">
              <TraceIcon className="text-primary">
                <CheckIcon />
              </TraceIcon>
              <span className="min-w-0">{receipt.text}</span>
            </TraceLine>
          ))}
        </Trace>
      )}
    </div>
  );
}

const titleOf = (receipt: TiboReceipt) =>
  receipt.item?.title ??
  receipt.text
    .slice(receipt.text.indexOf(":") + 1)
    .split(" · ")[0]
    ?.trim() ??
  receipt.text;

function ItemCard({ receipt, item }: { receipt: TiboReceipt; item: TiboItemRef }) {
  if (receipt.verb === "Deleted") return <Gone receipt={receipt} />;
  switch (item.kind) {
    case "task":
      return <TaskItem id={item.id} receipt={receipt} />;
    case "habit":
      return <HabitItem id={item.id} receipt={receipt} />;
    case "goal":
      return <GoalItem id={item.id} receipt={receipt} />;
    case "note":
      return <LinkItem to="/notes" icon={NotebookPenIcon} receipt={receipt} />;
    case "session":
      return <LinkItem to="/sessions" icon={TimerIcon} receipt={receipt} />;
    case "tag":
      return <LinkItem to="/tags" icon={TagIcon} receipt={receipt} />;
  }
}

const shellClass =
  "relative flex w-full items-start gap-3 rounded-xl border border-sidebar-border bg-sidebar py-2 pr-3 pl-2.5 text-left text-sidebar-foreground";

/** The line under a card's title: the item's own details, then what Tibo did in the bottom right corner. */
function Details({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
      {children}
    </span>
  );
}

function Verb({ receipt, faded = false }: { receipt: TiboReceipt; faded?: boolean }) {
  if (!receipt.verb) return null;
  return (
    <span className="ml-auto inline-flex shrink-0 items-center gap-1">
      {receipt.verb !== "Deleted" && (
        <CheckIcon aria-hidden="true" className={cn("size-3", !faded && "text-primary")} />
      )}
      {receipt.verb}
    </span>
  );
}

function Opener({
  onOpen,
  title,
  meta,
  done = false,
}: {
  onOpen: (() => void) | null;
  title: string;
  meta?: React.ReactNode;
  done?: boolean;
}) {
  const body = (
    <>
      <span
        className={cn(
          "text-sm leading-5 font-medium wrap-break-word",
          done && "text-muted-foreground line-through decoration-muted-foreground/60",
        )}
      >
        {title}
      </span>
      {meta}
    </>
  );
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-sm text-left outline-none hover:[&>span:first-child]:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </button>
  ) : (
    <span className="flex min-w-0 flex-1 flex-col gap-1">{body}</span>
  );
}

const KIND_ICON: Record<TiboItemKind, LucideIcon> = {
  task: SquareIcon,
  habit: CircleCheckIcon,
  goal: CircleCheckIcon,
  note: NotebookPenIcon,
  session: TimerIcon,
  tag: TagIcon,
};

/** Splits "Delete task: Call mom: Couldn't reach the app." Older receipts don't carry their reason apart. */
function failureOf({ text, reason, item }: TiboReceipt) {
  const cut = reason !== undefined && text.endsWith(`: ${reason}`) ? text.length - reason.length - 2 : -1;
  const end = cut === -1 ? text.lastIndexOf(": ") : cut;
  const change = end === -1 ? text : text.slice(0, end);
  const why = end === -1 ? null : text.slice(end + 2);
  const colon = change.indexOf(": ");
  return colon === -1
    ? { action: item?.title ? change : null, target: item?.title ?? change, why }
    : { action: change.slice(0, colon), target: change.slice(colon + 2), why };
}

/** A change that didn't happen, laid out like the go-ahead card that asked for it. */
function FailedItem({ receipt }: { receipt: TiboReceipt }) {
  const { action, target, why } = failureOf(receipt);
  const Icon = receipt.text.startsWith("Delete")
    ? Trash2Icon
    : receipt.text.startsWith("Stop")
      ? SquareIcon
      : receipt.item
        ? KIND_ICON[receipt.item.kind]
        : PencilIcon;
  return (
    <div className={cn(shellClass, "border-destructive/30 bg-bubble-tibo text-bubble-tibo-foreground")}>
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-destructive/10 text-destructive">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {action && <span className="text-xs text-muted-foreground">{action}</span>}
        <span className="text-sm leading-5 font-medium wrap-break-word">{target}</span>
        <Details>
          {why && <span className="min-w-0 wrap-break-word">{why}</span>}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-medium text-destructive">
            <CircleAlertIcon aria-hidden="true" className="size-3" />
            Not done
          </span>
        </Details>
      </span>
    </div>
  );
}

const isMissing = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause) as { _tag?: string } | undefined;
  return error?._tag?.endsWith("NotFound") === true;
};

/** Stands in for an item that is loading, is gone, or couldn't be loaded. */
function Placeholder({
  receipt,
  item,
  result,
  retry,
}: {
  receipt: TiboReceipt;
  item: TiboItemKind;
  result: AsyncResult.AsyncResult<unknown, unknown>;
  retry: () => void;
}) {
  const failed = AsyncResult.isFailure(result);
  const missing = failed && isMissing(result.cause);
  const Icon = KIND_ICON[item];
  return (
    <div className={cn(shellClass, "items-center", missing && "border-dashed bg-transparent")}>
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className={cn(
            "text-sm leading-5 font-medium wrap-break-word",
            missing && "text-muted-foreground",
            !failed && "animate-pulse motion-reduce:animate-none",
          )}
        >
          {titleOf(receipt)}
        </span>
        <Details>
          {failed && <span>{missing ? "No longer exists" : "Couldn't load"}</span>}
          {(!failed || missing) && <Verb receipt={receipt} faded={missing} />}
        </Details>
      </span>
      {failed && !missing && (
        <Button variant="outline" size="sm" disabled={result.waiting} onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

function Gone({ receipt }: { receipt: TiboReceipt }) {
  return (
    <div className={cn(shellClass, "items-center border-dashed bg-transparent")}>
      <Trash2Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm leading-5 text-muted-foreground line-through decoration-muted-foreground/60 wrap-break-word">
          {titleOf(receipt)}
        </span>
        <Details>
          <Verb receipt={receipt} />
        </Details>
      </span>
    </div>
  );
}

function TaskItem({ id, receipt }: { id: string; receipt: TiboReceipt }) {
  const atom = taskAtom(id);
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const { today, openTask } = useOpeners();
  const tags = useTagMap();
  const { setStatus } = useTaskActions();
  if (!AsyncResult.isSuccess(result) || !today) {
    return <Placeholder receipt={receipt} item="task" result={result} retry={retry} />;
  }
  const task = result.value;
  const settled = task.status === "settled";
  const tag = tags.get(task.tagId);
  return (
    <div className={shellClass}>
      <Checkbox
        checked={settled}
        onCheckedChange={(value) => void setStatus({ id: task.id, status: value === true ? "settled" : "idle" })}
        aria-label={settled ? `Reopen "${task.title}"` : `Settle "${task.title}"`}
        className="mt-0.5 size-4.5! rounded-full! border-muted-foreground/50! data-checked:border-success! data-checked:bg-success! data-checked:text-background! dark:data-checked:text-background!"
      />
      <Opener
        onOpen={() => openTask(task)}
        title={task.title}
        done={settled}
        meta={
          <Details>
            <TaskMeta
              className="contents"
              task={task}
              status={task.status}
              tag={tag && tag.systemKind !== "default" ? tag : undefined}
              today={today}
              overdue={isOverdue(task, today)}
              showAssigned
            />
            <Verb receipt={receipt} />
          </Details>
        }
      />
    </div>
  );
}

function HabitItem({ id, receipt }: { id: string; receipt: TiboReceipt }) {
  const atom = habitAtom(id);
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const { openHabit } = useOpeners();
  const color = useHabitColor();
  if (!AsyncResult.isSuccess(result))
    return <Placeholder receipt={receipt} item="habit" result={result} retry={retry} />;
  const { habit, schedule, streak, progress } = result.value;
  return (
    <div data-tag={color} className={cn(shellClass, "items-center")}>
      <HabitRing done={progress.done} target={progress.target} size={32} />
      <Opener
        onOpen={() => openHabit(habit)}
        title={habit.title}
        meta={
          <Details>
            {habit.status === "paused" ? "Paused" : schedule}
            <span className="tabular-nums">
              {progress.done} of {progress.target}
            </span>
            {streak > 0 && (
              <span className="inline-flex items-center gap-0.5 font-medium text-tag-ink">
                <FlameIcon aria-hidden="true" className="size-3" />
                {streak}
              </span>
            )}
            <Verb receipt={receipt} />
          </Details>
        }
      />
    </div>
  );
}

function GoalItem({ id, receipt }: { id: string; receipt: TiboReceipt }) {
  const atom = goalAtom(id);
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const { today, openGoal } = useOpeners();
  const color = useGoalColor();
  if (!AsyncResult.isSuccess(result) || !today) {
    return <Placeholder receipt={receipt} item="goal" result={result} retry={retry} />;
  }
  const { goal } = result.value;
  const done = goal.status === "completed";
  return (
    <div data-tag={color} className={cn(shellClass, "flex-col gap-2 px-3 py-2.5", done && "border-success/40")}>
      <div className="flex w-full items-start gap-2">
        <Opener onOpen={() => openGoal(goal)} title={goal.name} />
        <span className={cn("text-sm font-semibold tabular-nums", done ? "text-success" : "text-tag-ink")}>
          {roundPercent(goal)}%
        </span>
      </div>
      <GoalBar goal={goal} className="w-full" />
      <Details>
        <GoalMeta goal={goal} today={today} className="contents" />
        <Verb receipt={receipt} />
      </Details>
    </div>
  );
}

function LinkItem({
  to,
  icon: Icon,
  receipt,
}: {
  to: "/notes" | "/sessions" | "/tags";
  icon: LucideIcon;
  receipt: TiboReceipt;
}) {
  return (
    <Link
      to={to}
      className={cn(
        shellClass,
        "items-center outline-none transition-colors hover:bg-sidebar-accent/50 focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm leading-5 font-medium wrap-break-word">{titleOf(receipt)}</span>
        <Details>
          <Verb receipt={receipt} />
        </Details>
      </span>
    </Link>
  );
}
