import type { Goal, Habit, Task } from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { LayoutGroup } from "motion/react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { TaskRowsSkeleton } from "@/components/day-states";
import { SessionList, SessionWidget } from "@/components/focus-session";
import { CompletedGoals, DayGoalCards } from "@/components/goal-progress";
import { DueHabits, SettledHabits } from "@/components/habit-section";
import { CompactNoteComposer } from "@/components/note-composer";
import { TaskList } from "@/components/task-list";
import { Button } from "@/components/ui/button";
import { sessionsForDayAtom } from "@/hooks/use-day";
import { useDayTasks } from "@/hooks/use-day-tasks";
import { useDayGoals, useGoalActions } from "@/hooks/use-goals";
import { useDayHabits, useHabitActions } from "@/hooks/use-habits";
import { useSessionsTabRequest } from "@/hooks/use-sessions";
import { useTaskActions } from "@/hooks/use-tasks";
import { DEFAULT_VIEW } from "@/hooks/use-view-options";
import type { LocalDate } from "@/lib/dates";

export function SimpleDay({
  date,
  today,
  onDay,
  onOpenTask,
  onEditHabit,
  onEditGoal,
}: {
  date: LocalDate;
  today: LocalDate;
  onDay: string;
  onOpenTask: (task: Task) => void;
  onEditHabit: (habit: Habit) => void;
  onEditGoal: (goal: Goal) => void;
}) {
  const tasks = useDayTasks(date, DEFAULT_VIEW);
  const habits = useDayHabits(date);
  const goals = useDayGoals(date);
  const sessionsResult = useAtomValue(sessionsForDayAtom(date));
  const sessions = AsyncResult.isSuccess(sessionsResult) ? sessionsResult.value.sessions : undefined;
  const { reload: reloadTasks } = useTaskActions();
  const { reload: reloadHabits } = useHabitActions();
  const { reload: reloadGoals } = useGoalActions();
  const [focusRequested, focusRequestHandled] = useSessionsTabRequest();

  const rowProps = {
    tags: tasks.tags,
    today,
    onStatusChange: tasks.change,
    onOpen: onOpenTask,
    statusOf: tasks.statusOf,
  };
  const activeGoals = goals.active.length + goals.celebrating.size;
  const settledCount = tasks.settledList.length + habits.settled.length + goals.completed.length;
  const sessionCount = sessions?.length ?? 0;

  return (
    <LayoutGroup>
      <Section title="Tasks">
        {tasks.failed ? (
          <Failed what="tasks" onRetry={() => void reloadTasks()} />
        ) : !tasks.dayLoaded ? (
          <TaskRowsSkeleton />
        ) : tasks.open.length > 0 ? (
          <TaskList tasks={tasks.open} label={`Tasks ${onDay}`} {...rowProps} />
        ) : (
          <Quiet>{tasks.dayTasks.length > 0 ? `All tasks ${onDay} settled.` : `No tasks ${onDay}.`}</Quiet>
        )}
      </Section>

      {(habits.failed || habits.due.length > 0) && (
        <Section title="Habits">
          {habits.failed ? (
            <Failed what="habits" onRetry={() => void reloadHabits()} />
          ) : (
            <DueHabits habits={habits} date={date} today={today} onEdit={onEditHabit} allChecked={false} />
          )}
        </Section>
      )}

      {(goals.failed || activeGoals > 0) && (
        <Section title="Goals">
          {goals.failed ? (
            <Failed what="goals" onRetry={() => void reloadGoals()} />
          ) : (
            <DayGoalCards goals={goals} today={today} onEdit={onEditGoal} />
          )}
        </Section>
      )}

      <div className="mt-auto flex flex-col gap-2">
        {tasks.dayLoaded && (
          <Drawer
            key={date < today ? "past" : "current"}
            defaultOpen={date < today ? "settled" : null}
            request={focusRequested && date === today ? "focus" : null}
            onRequestHandled={focusRequestHandled}
            items={[
              settledCount > 0 && {
                value: "settled",
                label: "Settled",
                count: settledCount,
                content: (
                  <>
                    {tasks.settledList.length > 0 && (
                      <TaskList tasks={tasks.settledList} label="Settled" {...rowProps} />
                    )}
                    <SettledHabits habits={habits} date={date} today={today} emptyText="" />
                    <CompletedGoals goals={goals} today={today} onEdit={onEditGoal} emptyText="" />
                  </>
                ),
              },
              tasks.unscheduledOpen.length > 0 && {
                value: "unscheduled",
                label: "Unscheduled",
                count: tasks.unscheduledOpen.length,
                content: <TaskList tasks={tasks.unscheduledOpen} label="Unscheduled" {...rowProps} />,
              },
              (date === today || sessionCount > 0) && {
                value: "focus",
                label: "Sessions",
                count: sessionCount,
                content:
                  date === today ? (
                    <SessionWidget sessions={sessions} />
                  ) : (
                    <SessionList sessions={sessions ?? []} label={`Sessions ${onDay}`} />
                  ),
              },
            ]}
          />
        )}
        {date === today && (
          // On phones Tibo's button floats at the right edge, so the note box stops short of it.
          <div className="max-md:pr-15">
            <CompactNoteComposer today={today} quiet />
          </div>
        )}
      </div>
    </LayoutGroup>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h2 id={headingId} className="px-2 text-sm font-medium text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

type DrawerItem = {
  readonly value: string;
  readonly label: string;
  readonly count: number;
  readonly content: ReactNode;
};

/** One row of buttons. Each opens its list above the row, one at a time. */
function Drawer({
  items,
  defaultOpen,
  request,
  onRequestHandled,
}: {
  items: readonly (DrawerItem | false)[];
  defaultOpen: string | null;
  request: string | null;
  onRequestHandled: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const shown = items.filter((item) => item !== false);
  const current = shown.find((item) => item.value === open);

  const show = useCallback((value: string) => {
    setOpen(value);
    requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "end" }));
  }, []);

  useEffect(() => {
    if (!request) return;
    show(request);
    onRequestHandled();
  }, [request, onRequestHandled, show]);

  if (shown.length === 0) return null;
  return (
    <div ref={ref} className="flex scroll-mb-40 flex-col gap-2 md:scroll-mb-20">
      {current && (
        <section id={contentId} aria-label={current.label}>
          {current.content}
        </section>
      )}
      <div className="flex flex-wrap items-center">
        {shown.map(({ value, label, count }) => (
          <Button
            key={value}
            variant="ghost"
            size="sm"
            aria-expanded={value === current?.value}
            aria-controls={value === current?.value ? contentId : undefined}
            className="px-2 font-normal text-muted-foreground aria-expanded:text-foreground"
            onClick={() => (value === current?.value ? setOpen(null) : show(value))}
          >
            {label}
            {count > 0 && <span className="tabular-nums opacity-70">{count}</span>}
          </Button>
        ))}
      </div>
    </div>
  );
}

function Quiet({ children }: { children: ReactNode }) {
  return <p className="px-2 py-1.5 text-sm text-muted-foreground">{children}</p>;
}

function Failed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-2 py-1.5 text-sm text-muted-foreground">
      Couldn't load your {what}.
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
