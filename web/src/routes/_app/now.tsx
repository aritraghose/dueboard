import type { Goal, Habit, Task } from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  CalendarRangeIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronUpIcon,
  CircleCheckIcon,
  ListTodoIcon,
  type LucideIcon,
  PlusIcon,
  RepeatIcon,
  StickyNoteIcon,
  TargetIcon,
  TimerIcon,
} from "lucide-react";
import { LayoutGroup } from "motion/react";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { DayStepper, NowClock } from "@/components/day-navigator";
import {
  Counted,
  EmptyState,
  InlineGoalsSkeleton,
  InlineHabitsSkeleton,
  SettledState,
  TaskRowsSkeleton,
} from "@/components/day-states";
import { SessionIndicator, SessionList, SessionWidget } from "@/components/focus-session";
import { CompletedGoals, DayGoalCards } from "@/components/goal-progress";
import { DueHabits, SettledHabits } from "@/components/habit-section";
import { LiveCard } from "@/components/live-card";
import { SimpleDay } from "@/components/simple-day";
import { TagChip } from "@/components/tag-chip";
import { TagFilter } from "@/components/tag-filter";
import { TaskList } from "@/components/task-list";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ViewControls } from "@/components/view-controls";
import { useTimeZone } from "@/hooks/use-bootstrap";
import { notesCountAtom, sessionsForDayAtom } from "@/hooks/use-day";
import { useDayTasks } from "@/hooks/use-day-tasks";
import { useGoalDialog } from "@/hooks/use-goal-dialog";
import { type DayGoals, useDayGoals, useGoalActions } from "@/hooks/use-goals";
import { useHabitDialog } from "@/hooks/use-habit-dialog";
import { type DayHabits, useDayHabits, useHabitActions } from "@/hooks/use-habits";
import { useKeyShortcut } from "@/hooks/use-key-shortcut";
import { useToday } from "@/hooks/use-now";
import { useOpenSessionsTab, useSessionActions, useSessionsTabRequest, useTimerSession } from "@/hooks/use-sessions";
import { useSimplifiedNow } from "@/hooks/use-simplified-now";
import { useTaskDialog } from "@/hooks/use-task-dialog";
import { useTags, useTaskActions } from "@/hooks/use-tasks";
import { setTopBarHidden, useTopBarHidden } from "@/hooks/use-top-bar-hidden";
import { useViewOptions, type ViewOptions } from "@/hooks/use-view-options";
import { formatDay, isLocalDate, type LocalDate } from "@/lib/dates";
import { noteCount } from "@/lib/notes";
import { readSimplifiedNow } from "@/lib/simplified-now";
import { formatMinutes, groupByTag } from "@/lib/tasks";
import { cn } from "@/lib/utils";

const GoalDialog = lazy(() => import("@/components/goal-dialog").then((module) => ({ default: module.GoalDialog })));
const HabitDialog = lazy(() => import("@/components/habit-dialog").then((module) => ({ default: module.HabitDialog })));
const TaskDialog = lazy(() => import("@/components/task-card").then((module) => ({ default: module.TaskDialog })));
const UpcomingSheet = lazy(() =>
  import("@/components/upcoming-sheet").then((module) => ({ default: module.UpcomingSheet })),
);

type NowSearch = {
  date?: LocalDate | undefined;
};

export const Route = createFileRoute("/_app/now")({
  validateSearch: (search: Record<string, unknown>): NowSearch => ({
    date: typeof search.date === "string" && isLocalDate(search.date) ? search.date : undefined,
  }),
  beforeLoad: () => ({ simplifiedNowHint: readSimplifiedNow() }),
  head: () => ({ meta: [{ title: "Now · Dueboard" }] }),
  staticData: { topBar: { start: StartSessionButton, center: TopBarClock, hideable: true, session: false } },
  component: Now,
});

function StartSessionButton() {
  const { session } = useTimerSession();
  const openTab = useOpenSessionsTab();
  const navigate = Route.useNavigate();
  if (session) return <SessionIndicator />;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="rounded-full bg-cream text-cream-foreground ring-1 ring-cream-foreground/10 hover:bg-cream/80! hover:text-cream-foreground! dark:ring-0"
      onClick={() => {
        openTab();
        void navigate({ search: { date: undefined }, replace: true });
      }}
    >
      <TimerIcon />
      <span className="md:hidden">Start</span>
      <span className="max-md:hidden">Start a session</span>
    </Button>
  );
}

function TopBarClock() {
  const timeZone = useTimeZone();
  return <NowClock today={useToday(timeZone)} timeZone={timeZone} />;
}

function Now() {
  const { date: searchDate } = Route.useSearch();
  const navigate = Route.useNavigate();
  const timeZone = useTimeZone();
  const today = useToday(timeZone);
  const date = searchDate ?? today;
  const simplified = useSimplifiedNow(Route.useRouteContext().simplifiedNowHint);
  const [liveCollapsed, setLiveCollapsed] = useLiveCollapsed();
  const [pane, setPane] = useState<"day" | "live">("day");
  const desktop = useIsDesktop();
  const liveVisible = desktop !== null && (desktop ? liveCollapsed === false : pane === "live");
  const dialog = useTaskDialog();
  const habitDialog = useHabitDialog();
  const goalDialog = useGoalDialog();
  const [view, setView] = useViewOptions("now");
  const newItem = () => {
    if (!simplified && view.show === "habits") habitDialog.openNew();
    else if (!simplified && view.show === "goals") goalDialog.openNew();
    else if (date) dialog.openNew(date);
  };
  useKeyShortcut("n", newItem);
  const [upcomingOpen, setUpcomingOpen] = useState(false);
  useKeyShortcut("u", () => setUpcomingOpen(true));
  const topBarHidden = useTopBarHidden();

  const changeDate = useCallback(
    (next: LocalDate) => {
      void navigate({ search: { date: next === today ? undefined : next }, replace: true });
    },
    [navigate, today],
  );

  const onDay = !date || date === today ? "today" : `on ${formatDay(date, today ?? undefined)}`;

  const topBarToggle = (
    <Button
      variant="ghost"
      size="icon-sm"
      className="mt-1 justify-self-start text-muted-foreground"
      aria-pressed={topBarHidden}
      aria-label={topBarHidden ? "Show the top bar" : "Hide the top bar"}
      title={topBarHidden ? "Show the top bar" : "Hide the top bar"}
      onClick={() => setTopBarHidden(!topBarHidden)}
    >
      {topBarHidden ? <ChevronDownIcon /> : <ChevronUpIcon />}
    </Button>
  );
  const dialogs = (
    <>
      {today && upcomingOpen && (
        <Suspense fallback={null}>
          <UpcomingSheet
            open={upcomingOpen}
            onOpenChange={setUpcomingOpen}
            today={today}
            onOpenDay={changeDate}
            onOpenTask={dialog.openTask}
            onEditHabit={habitDialog.openHabit}
            onEditGoal={goalDialog.openGoal}
          />
        </Suspense>
      )}
      {today && dialog.open && (
        <Suspense fallback={null}>
          <TaskDialog
            target={dialog.target}
            open={dialog.open}
            version={dialog.version}
            onOpenChange={dialog.setOpen}
            today={today}
          />
        </Suspense>
      )}
      {today && goalDialog.open && (
        <Suspense fallback={null}>
          <GoalDialog
            target={goalDialog.target}
            open={goalDialog.open}
            version={goalDialog.version}
            onOpenChange={goalDialog.setOpen}
            today={today}
          />
        </Suspense>
      )}
      {today && habitDialog.open && (
        <Suspense fallback={null}>
          <HabitDialog
            target={habitDialog.target}
            open={habitDialog.open}
            version={habitDialog.version}
            onOpenChange={habitDialog.setOpen}
            today={today}
          />
        </Suspense>
      )}
    </>
  );

  if (simplified) {
    return (
      <main
        data-simple-now=""
        className={cn(
          "mx-auto flex w-full max-w-2xl flex-col gap-6 px-1 pb-4 sm:px-2",
          topBarHidden
            ? "min-h-[calc(100dvh-6rem-env(safe-area-inset-bottom))] pt-1.5 md:min-h-[calc(100dvh-0.375rem)]"
            : "min-h-[calc(100dvh-9rem-env(safe-area-inset-bottom))] pt-2 md:min-h-[calc(100dvh-3.375rem)]",
        )}
      >
        <header className="grid grid-cols-[1fr_auto_1fr] items-start">
          {topBarToggle}
          <DayStepper date={date} today={today} onChange={changeDate} />
          <div className="mt-1 flex items-center justify-self-end">
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-keyshortcuts="U"
              aria-label="Upcoming"
              title="Upcoming (U)"
              onClick={() => setUpcomingOpen(true)}
            >
              <CalendarRangeIcon />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label="Add a task, habit or goal"
                  title="Add"
                >
                  <PlusIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={newItem}>
                  <ListTodoIcon />
                  New task
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => habitDialog.openNew()}>
                  <RepeatIcon />
                  New habit
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => goalDialog.openNew()}>
                  <TargetIcon />
                  New goal
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        {date && today ? (
          <SimpleDay
            date={date}
            today={today}
            onDay={onDay}
            onOpenTask={dialog.openTask}
            onEditHabit={habitDialog.openHabit}
            onEditGoal={goalDialog.openGoal}
          />
        ) : (
          <TaskRowsSkeleton fill="page" />
        )}
        {dialogs}
      </main>
    );
  }

  return (
    <main
      className={cn(
        "flex min-h-96 flex-col",
        topBarHidden
          ? "h-[calc(100dvh-6rem-env(safe-area-inset-bottom))] pt-1.5 md:h-[calc(100dvh-0.375rem)]"
          : "h-[calc(100dvh-9rem-env(safe-area-inset-bottom))] md:h-[calc(100dvh-3.375rem)]",
      )}
    >
      <Tabs
        value={pane}
        onValueChange={(value) => setPane(value as "day" | "live")}
        className={cn(
          "isolate min-h-0 flex-1 gap-1.5 md:grid md:grid-rows-1 md:gap-1.5",
          liveCollapsed === true ? "md:grid-cols-1" : "md:grid-cols-3",
        )}
      >
        <TabsList className="w-full md:hidden">
          <TabsTrigger value="day">Tasks</TabsTrigger>
          <TabsTrigger value="live">Live</TabsTrigger>
        </TabsList>

        <TabsContent value="day" forceMount className={cn(paneClass, liveCollapsed !== true && "md:col-span-2")}>
          <CardGlow />
          <Card className={cardClass}>
            <CardHeader className="grid grid-cols-[1fr_auto_1fr] items-start border-b">
              {topBarToggle}
              <DayStepper date={date} today={today} onChange={changeDate} />
              <div className="mt-1 flex items-center gap-1 justify-self-end">
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground max-sm:size-8 max-sm:px-0"
                  aria-keyshortcuts="U"
                  aria-label="Upcoming"
                  title="Upcoming (U)"
                  onClick={() => setUpcomingOpen(true)}
                >
                  <CalendarRangeIcon />
                  <span className="max-sm:hidden">Upcoming</span>
                </Button>
                {liveCollapsed === true && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="max-md:hidden"
                    aria-label="Show Live"
                    onClick={() => setLiveCollapsed(false)}
                  >
                    <ChevronLeftIcon />
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
              {date && today ? (
                <DayBody
                  date={date}
                  today={today}
                  onDay={onDay}
                  view={view}
                  onViewChange={setView}
                  onOpenTask={dialog.openTask}
                  onEditHabit={habitDialog.openHabit}
                  onEditGoal={goalDialog.openGoal}
                  onNew={newItem}
                />
              ) : (
                <DayBodySkeleton show={view.show} />
              )}
            </CardContent>
          </Card>
          {dialogs}
        </TabsContent>

        <TabsContent
          value="live"
          forceMount
          className={cn(
            "relative flex min-h-0 flex-col data-[state=inactive]:hidden",
            liveCollapsed === true ? "md:hidden" : "md:data-[state=inactive]:flex",
          )}
        >
          <CardGlow />
          {liveVisible ? (
            <LiveCard className={cardClass} showTodayNotes onCollapse={() => setLiveCollapsed(true)} />
          ) : (
            <Card aria-hidden="true" className={cardClass} />
          )}
        </TabsContent>
      </Tabs>
    </main>
  );
}

function DayBody({
  date,
  today,
  onDay,
  view,
  onViewChange,
  onOpenTask,
  onEditHabit,
  onEditGoal,
  onNew,
}: {
  date: LocalDate;
  today: LocalDate;
  onDay: string;
  view: ViewOptions;
  onViewChange: (patch: Partial<ViewOptions>) => void;
  onOpenTask: (task: Task) => void;
  onEditHabit: (habit: Habit) => void;
  onEditGoal: (goal: Goal) => void;
  onNew: () => void;
}) {
  const habits = useDayHabits(date);
  const goals = useDayGoals(date);
  const tagList = useTags();
  const notesResult = useAtomValue(notesCountAtom(date));
  const { reload } = useTaskActions();
  const {
    tags,
    tagFilter,
    failed,
    loaded: tasksLoaded,
    dayLoaded,
    unscheduledLoaded,
    dayTasks,
    open,
    unscheduledOpen,
    settledList,
    statusOf,
    change,
  } = useDayTasks(date, view);
  const sessionsResult = useAtomValue(sessionsForDayAtom(date));
  const daySessions = AsyncResult.isSuccess(sessionsResult) ? sessionsResult.value.sessions : undefined;
  const tense = date < today ? "past" : date > today ? "future" : "today";
  const { session: activeSession } = useTimerSession();
  const { reload: reloadSessions } = useSessionActions();
  const [tabRequested, tabRequestHandled] = useSessionsTabRequest();

  const filtering = tagFilter.length > 0;
  const systemTagPicked = (kind: "habit" | "goal") =>
    !filtering || tagFilter.some((id) => tags.get(id)?.systemKind === kind);
  const showHabits = systemTagPicked("habit");
  const showGoals = systemTagPicked("goal");
  const dueHabits = showHabits ? habits.due.length : 0;
  const settledHabits = showHabits ? habits.settled.length : 0;
  const activeGoals = showGoals ? goals.active.length + goals.celebrating.size : 0;
  const completedGoals = showGoals ? goals.completed.length : 0;

  const rowProps = { tags, today, onStatusChange: change, onOpen: onOpenTask, statusOf };

  const habitsInline = view.show === "all" && dueHabits > 0;
  const goalsInline = view.show === "all" && activeGoals > 0;
  const habitsWaiting = view.show === "all" && showHabits && !habits.loaded && !habits.failed;
  const goalsWaiting = view.show === "all" && showGoals && !goals.loaded && !goals.failed;
  const inlineBelow = habitsInline || goalsInline || habitsWaiting || goalsWaiting;
  const settledCount =
    tasksLoaded && habits.loaded && goals.loaded ? settledList.length + settledHabits + completedGoals : null;
  const sessionGoing = date === today && Boolean(activeSession);
  const everythingSettled =
    settledCount !== null &&
    open.length === 0 &&
    dueHabits === 0 &&
    activeGoals === 0 &&
    !sessionGoing &&
    settledCount > 0;
  const tasksBody = failed ? (
    <EmptyState>
      Couldn't load your tasks.
      <Button variant="outline" size="sm" onClick={() => void reload()}>
        Try again
      </Button>
    </EmptyState>
  ) : !dayLoaded ? (
    <TasksSkeleton show={view.show} />
  ) : open.length > 0 ? (
    view.group === "tag" ? (
      groupByTag(open, tagList ?? []).map(({ tag, tasks }) => (
        <section
          key={tag?.id ?? "other"}
          aria-label={tag?.name ?? "Other"}
          className="flex flex-col gap-0.5 pt-2 first:pt-0"
        >
          <h3 className="px-2">
            {tag ? (
              <TagChip name={tag.name} color={tag.color} />
            ) : (
              <span className="text-xs text-muted-foreground">Other</span>
            )}
          </h3>
          <TaskList tasks={tasks} label={tag?.name ?? "Other"} {...rowProps} />
        </section>
      ))
    ) : (
      <TaskList tasks={open} label={`Tasks ${onDay}`} {...rowProps} />
    )
  ) : view.show === "all" && settledCount === null ? (
    <TasksSkeleton show={view.show} />
  ) : view.show === "all" && everythingSettled ? (
    <SettledState>Everything {onDay} is settled.</SettledState>
  ) : dayTasks.length > 0 ? (
    <SettledState className={cn(inlineBelow && "flex-none")}>All tasks {onDay} settled.</SettledState>
  ) : (
    <EmptyState className={cn(inlineBelow && "flex-none")}>
      {filtering
        ? `No tasks with these tags ${onDay}.`
        : tense === "past"
          ? `No tasks were planned ${onDay}.`
          : tense === "future"
            ? `Nothing planned ${onDay} yet. Add a task with New task, or press N.`
            : `No tasks ${onDay}. Add one with New task, or press N.`}
    </EmptyState>
  );

  const newLabel = view.show === "habits" ? "New habit" : view.show === "goals" ? "New goal" : "New task";

  const notesCount = AsyncResult.isSuccess(notesResult) ? notesResult.value : null;
  const focused = AsyncResult.isSuccess(sessionsResult) ? sessionsResult.value.focusedMinutes : null;
  const summary: SummaryItem[] | null =
    tense === "today" || settledCount === null || notesCount === null || focused === null
      ? null
      : tense === "past"
        ? [
            { icon: CircleCheckIcon, count: settledList.length, text: (n) => `${plural(n, "task")} settled` },
            { icon: RepeatIcon, count: settledHabits, text: (n) => `${plural(n, "habit")} checked` },
            { icon: TargetIcon, count: completedGoals, text: (n) => `${plural(n, "goal")} completed` },
            { icon: TimerIcon, count: focused, text: (n) => `${formatMinutes(n)} focused` },
            { icon: StickyNoteIcon, count: notesCount, text: noteCount, to: "/notes" },
          ]
        : [
            { icon: ListTodoIcon, count: open.length, text: (n) => `${plural(n, "task")} planned` },
            { icon: RepeatIcon, count: dueHabits, text: (n) => `${plural(n, "habit")} due` },
            {
              icon: TargetIcon,
              count: showGoals ? goals.active.filter((goal) => goal.targetDate === date).length : 0,
              text: (n) => `${plural(n, "goal")} due`,
            },
          ];

  return (
    <LayoutGroup>
      {tense !== "today" && (
        <DaySummary
          items={summary}
          empty={tense === "past" ? "Nothing was recorded this day." : "Nothing planned yet."}
        />
      )}
      <ViewControls
        view={view}
        onChange={onViewChange}
        kinds
        filter={<TagFilter tags={tagList} value={tagFilter} onChange={(next) => onViewChange({ tags: next })} />}
        groups={[
          { value: "auto", label: "None" },
          { value: "tag", label: "Tag" },
        ]}
        className="-mt-1"
      />

      <div className="relative flex min-h-14 flex-1 flex-col">
        <section aria-label="Tasks" className="isolate -mx-2 flex min-h-0 flex-1 flex-col overflow-y-auto px-0.5 pb-14">
          {view.show === "habits" ? (
            showHabits ? (
              <HabitsView habits={habits} date={date} today={today} onDay={onDay} tense={tense} onEdit={onEditHabit} />
            ) : (
              <EmptyState>Pick the habit tag in the filter to see habits.</EmptyState>
            )
          ) : view.show === "goals" ? (
            showGoals ? (
              <GoalsView goals={goals} today={today} onDay={onDay} onEdit={onEditGoal} />
            ) : (
              <EmptyState>Goals wear the goal tag. Pick it in the tag filter to see them here.</EmptyState>
            )
          ) : (
            <>
              {tasksBody}
              {habitsWaiting && <InlineHabitsSkeleton />}
              {habitsInline && (
                <section aria-label="Habits" className="flex flex-col gap-2 pt-4">
                  <h3 className="px-2 text-xs font-medium text-muted-foreground">Habits</h3>
                  <DueHabits habits={habits} date={date} today={today} onEdit={onEditHabit} allChecked={false} />
                </section>
              )}
              {goalsWaiting && <InlineGoalsSkeleton />}
              {goalsInline && (
                <section aria-label="Goals" className="flex flex-col gap-2 px-2 pt-4">
                  <h3 className="text-xs font-medium text-muted-foreground">Goals</h3>
                  <DayGoalCards goals={goals} today={today} onEdit={onEditGoal} />
                </section>
              )}
            </>
          )}
        </section>
        <Button
          className="absolute right-0 bottom-1 rounded-full shadow-(--card-shadow) max-sm:size-10"
          onClick={onNew}
          aria-keyshortcuts="N"
          aria-label={newLabel}
          title={`${newLabel} (N)`}
        >
          <PlusIcon />
          <span className="max-sm:hidden">{newLabel}</span>
        </Button>
      </div>

      <DayTabs
        key={tense === "past" ? "past" : "current"}
        defaultOpen={tense === "past"}
        label="settled, sessions and unscheduled"
        request={tabRequested && date === today ? "sessions" : null}
        onRequestHandled={tabRequestHandled}
        tabs={[
          {
            value: "settled",
            label: <Counted label="Settled" count={settledCount} />,
            content:
              settledCount === null && !failed ? (
                <TaskRowsSkeleton />
              ) : settledList.length > 0 || settledHabits > 0 || completedGoals > 0 ? (
                <div className="flex flex-col gap-1">
                  {settledList.length > 0 && <TaskList tasks={settledList} label="Settled" {...rowProps} />}
                  {showHabits && <SettledHabits habits={habits} date={date} today={today} emptyText="" />}
                  {showGoals && <CompletedGoals goals={goals} today={today} onEdit={onEditGoal} emptyText="" />}
                </div>
              ) : tense === "past" ? (
                `Nothing was settled ${onDay}.`
              ) : (
                `Tasks, habits and goals you finish ${onDay} move here.`
              ),
          },
          {
            value: "sessions",
            label: <Counted label="Sessions" count={daySessions ? daySessions.length : null} />,
            contentClassName:
              date === today ? "max-h-[min(26rem,52dvh)]! max-md:max-h-[clamp(11rem,100dvh-30rem,26rem)]!" : undefined,
            content:
              date === today ? (
                <SessionWidget sessions={daySessions} />
              ) : AsyncResult.isFailure(sessionsResult) ? (
                <EmptyState className="py-4">
                  Couldn't load the sessions.
                  <Button variant="outline" size="sm" onClick={() => void reloadSessions()}>
                    Try again
                  </Button>
                </EmptyState>
              ) : !daySessions ? (
                <TaskRowsSkeleton />
              ) : daySessions.length > 0 ? (
                <SessionList sessions={daySessions} label={`Sessions ${onDay}`} />
              ) : date < today ? (
                `No focus sessions ${onDay}.`
              ) : (
                "Focus sessions start on the day itself. Come back then."
              ),
          },
          {
            value: "unscheduled",
            label: <Counted label="Unscheduled" count={unscheduledLoaded ? unscheduledOpen.length : null} />,
            content:
              !unscheduledLoaded && !failed ? (
                <TaskRowsSkeleton />
              ) : unscheduledOpen.length > 0 ? (
                <TaskList tasks={unscheduledOpen} label="Unscheduled" {...rowProps} />
              ) : (
                "Tasks without a date wait here."
              ),
          },
        ]}
      />
    </LayoutGroup>
  );
}

function HabitsView({
  habits,
  date,
  today,
  onDay,
  tense,
  onEdit,
}: {
  habits: DayHabits;
  date: LocalDate;
  today: LocalDate;
  onDay: string;
  tense: Tense;
  onEdit: (habit: Habit) => void;
}) {
  const { reload } = useHabitActions();
  if (habits.failed) {
    return (
      <EmptyState>
        Couldn't load your habits.
        <Button variant="outline" size="sm" onClick={() => void reload()}>
          Try again
        </Button>
      </EmptyState>
    );
  }
  if (!habits.loaded) return <TaskRowsSkeleton fill="pane" />;
  if (habits.due.length === 0 && habits.settled.length === 0) {
    return (
      <EmptyState>
        {tense === "past"
          ? `No habits were due ${onDay}.`
          : `No habits due ${onDay}. Add one with New habit, or press N.`}
      </EmptyState>
    );
  }
  return (
    <div className="px-2">
      <DueHabits habits={habits} date={date} today={today} onEdit={onEdit} />
    </div>
  );
}

function GoalsView({
  goals,
  today,
  onDay,
  onEdit,
}: {
  goals: DayGoals;
  today: LocalDate;
  onDay: string;
  onEdit: (goal: Goal) => void;
}) {
  const { reload } = useGoalActions();
  if (goals.failed) {
    return (
      <EmptyState>
        Couldn't load your goals.
        <Button variant="outline" size="sm" onClick={() => void reload()}>
          Try again
        </Button>
      </EmptyState>
    );
  }
  if (!goals.loaded) return <TaskRowsSkeleton fill="pane" />;
  if (goals.active.length === 0 && goals.celebrating.size === 0) {
    return goals.completed.length > 0 ? (
      <SettledState>All goals {onDay} completed.</SettledState>
    ) : (
      <EmptyState>No active goals. Add one with New goal, or press N.</EmptyState>
    );
  }
  return (
    <div className="px-2">
      <DayGoalCards goals={goals} today={today} onEdit={onEdit} />
    </div>
  );
}

type Tense = "past" | "today" | "future";

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

type SummaryItem = {
  readonly icon: LucideIcon;
  readonly count: number;
  readonly text: (count: number) => string;
  readonly to?: "/notes";
};

function DaySummary({ items, empty }: { items: readonly SummaryItem[] | null; empty: string }) {
  if (!items) {
    return (
      <div className="-mt-2 flex justify-center pb-1" aria-hidden="true">
        <Skeleton className="h-3.5 w-48" />
      </div>
    );
  }
  const shown = items.filter((item) => item.count > 0);
  return (
    <ul
      aria-label="Day summary"
      className="-mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 pb-1 text-xs text-muted-foreground"
    >
      {shown.length === 0 ? (
        <li>{empty}</li>
      ) : (
        shown.map(({ icon: Icon, count, text, to }) => {
          const content = (
            <>
              <Icon aria-hidden="true" className="size-3.5" />
              <span className="tabular-nums">{text(count)}</span>
            </>
          );
          return (
            <li key={text(count)}>
              {to ? (
                <Link
                  to={to}
                  className="inline-flex items-center gap-1.5 rounded-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {content}
                </Link>
              ) : (
                <span className="inline-flex items-center gap-1.5">{content}</span>
              )}
            </li>
          );
        })
      )}
    </ul>
  );
}

/** On All, habits and goals follow the tasks, so the task rows leave them room. */
function TasksSkeleton({ show }: { show: ViewOptions["show"] }) {
  return show === "all" ? <TaskRowsSkeleton rows={4} /> : <TaskRowsSkeleton fill="pane" />;
}

function DayBodySkeleton({ show }: { show: ViewOptions["show"] }) {
  return (
    <div className="-mx-2 flex min-h-0 flex-1 flex-col overflow-hidden px-0.5">
      <TasksSkeleton show={show} />
      {show === "all" && (
        <>
          <InlineHabitsSkeleton />
          <InlineGoalsSkeleton />
        </>
      )}
    </div>
  );
}

const paneClass = "relative flex min-h-0 flex-col data-[state=inactive]:hidden md:data-[state=inactive]:flex";
const cardClass = "min-h-0 flex-1 rounded-2xl [--card-spacing:--spacing(4)] sm:[--card-spacing:--spacing(5)]";

function CardGlow() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute -inset-x-1.5 top-6 -bottom-1.5 -z-10 rounded-3xl bg-(image:--card-glow) blur-xl"
    />
  );
}

function Placeholder({ children }: { children: ReactNode }) {
  return <p className="py-4 text-center text-sm text-muted-foreground">{children}</p>;
}

type DayTab = {
  readonly value: string;
  readonly label: ReactNode;
  readonly content: ReactNode;
  readonly contentClassName?: string | undefined;
};

function DayTabs({
  label,
  tabs,
  defaultOpen = false,
  request = null,
  onRequestHandled,
}: {
  label: string;
  tabs: readonly DayTab[];
  defaultOpen?: boolean;
  request?: string | null;
  onRequestHandled?: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState(tabs[0]?.value ?? "");
  const contentId = useId();
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!request) return;
    setTab(request);
    setOpen(true);
    onRequestHandled?.();
    requestAnimationFrame(() => rowRef.current?.scrollIntoView({ block: "nearest" }));
  }, [request, onRequestHandled]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Tabs value={tab} onValueChange={setTab} className="gap-2" aria-label={label}>
        <div ref={rowRef} className="flex items-center gap-1">
          <TabsList className="min-w-0">
            {tabs.map(({ value, label: title }) => (
              <TabsTrigger
                key={value}
                value={value}
                className={cn(
                  "gap-1 px-1.5 text-[0.8125rem] hover:text-foreground/60 data-active:hover:text-foreground sm:gap-1.5 sm:px-3 sm:text-sm dark:hover:text-muted-foreground dark:data-active:border-white/25 dark:data-active:text-muted-foreground",
                )}
              >
                {title}
              </TabsTrigger>
            ))}
          </TabsList>
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              aria-controls={contentId}
              aria-label={open ? `Hide ${label}` : `Show ${label}`}
            >
              <ChevronDownIcon className={cn("transition-transform", open && "rotate-180")} />
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent id={contentId}>
          {tabs.map(({ value, content, contentClassName }) => (
            <TabsContent
              key={value}
              value={value}
              className={cn("max-h-[min(14rem,30dvh)] overflow-y-auto max-md:pb-12", contentClassName)}
            >
              {typeof content === "string" ? <Placeholder>{content}</Placeholder> : content}
            </TabsContent>
          ))}
        </CollapsibleContent>
      </Tabs>
    </Collapsible>
  );
}

const LIVE_COLLAPSED_KEY = "dueboard-live-collapsed";

function useLiveCollapsed() {
  const [collapsed, setCollapsed] = useState<boolean | null>(null);
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(LIVE_COLLAPSED_KEY) === "true");
    } catch {
      setCollapsed(false);
    }
  }, []);
  const update = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(LIVE_COLLAPSED_KEY, String(next));
    } catch {}
  };
  return [collapsed, update] as const;
}

function useIsDesktop(): boolean | null {
  const [desktop, setDesktop] = useState<boolean | null>(null);
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 768px)");
    const sync = () => setDesktop(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);
  return desktop;
}
