import {
  ActiveSessionExists,
  type ActivityKind,
  AiUsage,
  type ApiRpcs,
  AskPage,
  AskSettings,
  addDays,
  BootstrapResult,
  CheckInNotAllowed,
  Connection,
  ConnectionRequestNotFound,
  ContributionDay,
  ContributionGraph,
  completionChange,
  computeEndsAt,
  convertProgress,
  Day,
  DayTask,
  DIARY_KINDS,
  DiaryDay,
  DiaryEntry,
  DiaryPage,
  dateRoleOn,
  dayProgressAction,
  dayStatus,
  describeSchedule,
  elapsed,
  FEED_KINDS,
  FocusSession,
  Goal,
  GoalLink,
  GoalNotFound,
  GoalProgressEvent,
  GoalSummary,
  GoalsForDay,
  GRAPH_KINDS,
  goalPercent,
  goalValue,
  graphRange,
  Habit,
  HabitCheckin,
  HabitNotFound,
  HabitOnDay,
  HabitProgress,
  HabitSummary,
  HabitsForDay,
  InvalidInput,
  ItemGoal,
  isReached,
  isUnscheduled,
  Leaderboard,
  LeaderboardEntry,
  LiveActor,
  LiveEvent,
  LiveEventMeta,
  LivePage,
  type LocalDate,
  localDateOf,
  mergePatch,
  Note,
  NoteDay,
  NoteNotFound,
  NotePage,
  NotesForDay,
  NotificationsUnseen,
  occurrences,
  Path,
  PathEvent,
  type PathKind,
  Person,
  PersonResult,
  Profile,
  ProfileCounts,
  ProfileItem,
  ProfileItemPage,
  pickDiaryDays,
  progressFor,
  remaining,
  SessionDay,
  SessionNotFound,
  SessionPage,
  SessionsForDay,
  SessionTransitionNotAllowed,
  Settings,
  SocialOverview,
  SocialStatus,
  streak,
  Tag,
  TagNotFound,
  Task,
  TaskNotFound,
  TaskPage,
  TasksForDay,
  todayIn,
  transitionError,
  UnscheduledTasks,
  Upcoming,
  UpcomingDay,
  UpcomingHabit,
  UserNotFound,
  withValue,
} from "@dueboard/api/rpc";
import type { Rpc, RpcGroup } from "effect/rpc";
import {
  type DemoData,
  type DemoEvent,
  type DemoPerson,
  type DemoSession,
  ME,
  PEOPLE,
  pastActivity,
  seed,
} from "./data.ts";

/** The API, kept in memory: the same inputs, answers and rules, with one visitor's sample account behind it. */

type Rpcs = RpcGroup.Rpcs<typeof ApiRpcs>;
export type DemoTag = Rpc.Tag<Rpcs>;
type Handlers = {
  readonly [Tag in DemoTag]: (
    payload: Rpc.Payload<Rpc.ExtractTag<Rpcs, Tag>>,
  ) => Rpc.Success<Rpc.ExtractTag<Rpcs, Tag>>;
};

const HISTORY_DAYS = 7;
const NO_META = { percent: null, rose: null, minutes: null, count: null };

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

let timeZone = "UTC";
let data: DemoData;
let settings: Settings;
let ask: AskSettings;
let requested: Set<string>;
let monthEnd: Date;

export function resetBackend() {
  timeZone = browserZone();
  data = seed(timeZone);
  requested = new Set();
  const now = new Date();
  monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  settings = new Settings({
    timeZone,
    color: "blue",
    defaultPrivacy: "connections",
    defaultShareToLive: true,
    simplifiedNow: false,
    relayPolicy: "connections",
    tiboProactive: true,
    tiboMorningPlan: true,
    tiboMorningTime: "08:00",
    tiboDeadlineNudges: true,
    tiboHabitCheck: true,
    tiboEveningTime: "20:00",
    tiboModelFamily: "claude",
  });
  ask = new AskSettings({
    enabled: true,
    instructions: "Keep it short and friendly.",
    sharedContext: "I build developer tools and I'm shipping v2 this month.",
    monthlyAnswerCap: 50,
    poolUsed: 6,
    signedInUsed: 23,
    resetsAt: monthEnd,
    documents: [],
  });
}
resetBackend();

export const demoData = () => data;

const newId = () => crypto.randomUUID();
const today = () => todayIn(timeZone);
const byNewest = <T extends { readonly createdAt: Date }>(a: T, b: T) => b.createdAt.getTime() - a.createdAt.getTime();
const byOldest = <T extends { readonly createdAt: Date }>(a: T, b: T) => a.createdAt.getTime() - b.createdAt.getTime();

function found<T>(value: T | undefined, missing: () => Error): T {
  if (value === undefined) throw missing();
  return value;
}

const replace = <T extends { readonly id: string }>(list: T[], next: T) => {
  const index = list.findIndex((item) => item.id === next.id);
  if (index >= 0) list[index] = next;
  return next;
};

const drop = (list: { readonly id: string }[], id: string) => {
  const index = list.findIndex((item) => item.id === id);
  if (index >= 0) list.splice(index, 1);
};

const cannot = (message: string) => new InvalidInput({ message });

// Activity

const forget = (subjectId: string, kind?: ActivityKind, date?: LocalDate) => {
  data.events = data.events.filter(
    (event) =>
      event.subjectId !== subjectId || (kind && event.kind !== kind) || (date !== undefined && event.date !== date),
  );
};

const record = (event: Omit<DemoEvent, "id" | "actor" | "occurredAt" | "date"> & { readonly occurredAt?: Date }) => {
  const occurredAt = event.occurredAt ?? new Date();
  data.events.push({ ...event, occurredAt, id: newId(), actor: ME, date: localDateOf(occurredAt, timeZone) });
};

/** Something a connection just did, for the Live feed. */
export const addTheirEvent = (event: Pick<DemoEvent, "actor" | "kind" | "title" | "minutes">) => {
  const occurredAt = new Date();
  data.events.push({
    ...event,
    id: newId(),
    subjectId: newId(),
    occurredAt,
    date: localDateOf(occurredAt, timeZone),
    privacy: "connections",
    shareToLive: true,
  });
};

const metaOf = (event: DemoEvent) => {
  switch (event.kind) {
    case "goal_progressed":
      return { ...NO_META, percent: event.percent ?? null, rose: event.rose ?? null };
    case "session_started":
    case "session_completed":
    case "session_stopped":
      return { ...NO_META, minutes: event.minutes ?? null };
    case "habit_checked":
      return { ...NO_META, count: event.count ?? null };
    default:
      return NO_META;
  }
};

const newestEvents = (keep: (event: DemoEvent) => boolean) =>
  data.events.filter(keep).sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());

const visible = (event: DemoEvent) => event.actor === ME || event.privacy !== "private";

const covers = (kind: ActivityKind): ActivityKind | null =>
  kind === "habit_checked" ? "habit_completed" : kind === "goal_progressed" ? "goal_completed" : null;

const isCovered = (event: DemoEvent) => {
  const by = covers(event.kind);
  return (
    by !== null &&
    data.events.some((other) => other.kind === by && other.subjectId === event.subjectId && other.date === event.date)
  );
};

// People

const personOf = ({ username, name }: DemoPerson) => new Person({ username, name, image: null });

const findPerson = (typed: string): DemoPerson => {
  const username = typed.replace(/^@/, "").toLowerCase();
  return found(
    PEOPLE.find((person) => person.username === username),
    () => new UserNotFound({ message: `There's no one called @${username}.`, username }),
  );
};

const statusOf = ({ username, connected }: DemoPerson) =>
  new SocialStatus({
    state: username === ME ? "self" : connected ? "connected" : requested.has(username) ? "pending_out" : "none",
    requestId: requested.has(username) ? `request-${username}` : null,
  });

const requestPerson = (requestId: string) => {
  const username = requestId.replace(/^request-/, "");
  if (!requested.has(username)) {
    throw new ConnectionRequestNotFound({ message: "That request is no longer open.", id: requestId });
  }
  return findPerson(username);
};

// Tasks and goals

const findTask = (id: string) =>
  found(
    data.tasks.find((task) => task.id === id),
    () => new TaskNotFound({ message: "That task no longer exists.", id }),
  );

const checkTag = (id: string | undefined) => {
  if (id !== undefined && !data.tags.some((tag) => tag.id === id)) {
    throw new TagNotFound({ message: "That tag no longer exists.", id });
  }
};

const defaultTag = () => data.tags.find((tag) => tag.systemKind === "default")!.id;

const findGoal = (id: string) =>
  found(
    data.goals.find((goal) => goal.id === id),
    () => new GoalNotFound({ message: "That goal no longer exists.", id }),
  );

const saveGoal = (goal: Goal, patch: Partial<Goal>) => {
  const now = new Date();
  const merged = { ...goal, ...patch, updatedAt: now };
  const change = completionChange(goal.status, isReached(goal), isReached(merged));
  const { privacy, shareToLive, name } = merged;
  if (change === "complete") {
    record({ kind: "goal_completed", subjectId: goal.id, title: name, privacy, shareToLive });
  }
  if (change === "reopen") forget(goal.id, "goal_completed");
  return replace(
    data.goals,
    new Goal({
      ...merged,
      status: change === "complete" ? "completed" : change === "reopen" ? "active" : merged.status,
      completedAt: change === "complete" ? now : change === "reopen" ? null : merged.completedAt,
    }),
  );
};

type Source = Pick<DemoData["progress"][number], "source" | "sourceId" | "sourceDate">;
const BY_HAND: Source = { source: "manual", sourceId: null, sourceDate: null };

const moveGoal = (goal: Goal, value: number, source: Source = BY_HAND) => {
  const before = goalValue(goal);
  const { progressPercent, currentCount } = withValue({ ...goal }, value);
  const delta = goalValue({ ...goal, progressPercent, currentCount }) - before;
  if (delta === 0) return goal;
  const next = saveGoal(goal, { progressPercent, currentCount });
  data.progress.unshift({
    ...source,
    id: newId(),
    goalId: goal.id,
    delta,
    valueAfter: goalValue(next),
    createdAt: new Date(),
  });

  const earlier = data.events.find(
    (event) => event.subjectId === goal.id && event.kind === "goal_progressed" && event.date === today(),
  );
  const start = earlier ? (earlier.before ?? before) : before;
  forget(goal.id, "goal_progressed", today());
  if (dayProgressAction(earlier ? start : null, goalValue(next)) !== "delete") {
    record({
      kind: "goal_progressed",
      subjectId: goal.id,
      title: goal.name,
      privacy: goal.privacy,
      shareToLive: goal.shareToLive,
      before: start,
      percent: goalPercent(next),
      rose: goalValue(next) > start,
    });
  }
  return next;
};

const moveLinked = (itemType: "task" | "habit", itemId: string, direction: 1 | -1, sourceDate: LocalDate | null) => {
  for (const link of data.links.filter((entry) => entry.itemType === itemType && entry.itemId === itemId)) {
    const goal = data.goals.find((entry) => entry.id === link.goalId);
    if (goal?.progressMode !== "count") continue;
    moveGoal(goal, goalValue(goal) + direction * link.amount, { source: itemType, sourceId: itemId, sourceDate });
  }
};

const itemTitle = (itemType: "task" | "habit", itemId: string) =>
  itemType === "task" ? findTask(itemId).title : findHabit(itemId).title;

const toLink = (link: DemoData["links"][number]) =>
  new GoalLink({ ...link, itemTitle: itemTitle(link.itemType, link.itemId) });

const goalSummary = (goal: Goal) =>
  new GoalSummary({
    goal,
    links: data.links.filter((link) => link.goalId === goal.id).map(toLink),
    events: data.progress.filter((event) => event.goalId === goal.id).map((event) => new GoalProgressEvent(event)),
  });

const setTaskStatus = (id: string, status: Task["status"]) => {
  const task = findTask(id);
  if (task.status === status) return task;
  const now = new Date();
  const next = replace(
    data.tasks,
    new Task({ ...task, status, settledAt: status === "settled" ? now : null, updatedAt: now }),
  );
  if (status === "settled") {
    record({
      kind: "task_settled",
      subjectId: id,
      title: task.title,
      privacy: task.privacy,
      shareToLive: task.shareToLive,
    });
    moveLinked("task", id, 1, null);
  } else if (task.status === "settled") {
    forget(id, "task_settled");
    moveLinked("task", id, -1, null);
  }
  return next;
};

export const createTask = (input: Parameters<Handlers["CreateTask"]>[0]) => {
  checkTag(input.tagId);
  const now = new Date();
  const task = new Task({
    id: newId(),
    description: null,
    assignedDate: null,
    deadlineDate: null,
    tagId: defaultTag(),
    privacy: settings.defaultPrivacy,
    shareToLive: settings.defaultShareToLive,
    importance: null,
    expectedMinutes: null,
    ...input,
    status: "idle",
    settledAt: null,
    createdAt: now,
    updatedAt: now,
  });
  data.tasks.push(task);
  return task;
};

const tasksForDay = (date: LocalDate) => {
  const entries = data.tasks
    .flatMap((task) => {
      const role = dateRoleOn(task, date);
      return role ? [new DayTask({ task, role })] : [];
    })
    .sort((a, b) => byOldest(a.task, b.task));
  return new TasksForDay({
    date,
    open: entries.filter(({ task }) => task.status !== "settled"),
    settled: entries
      .filter(({ task }) => task.status === "settled")
      .sort((a, b) => b.task.settledAt!.getTime() - a.task.settledAt!.getTime()),
  });
};

const unscheduledTasks = (settledOn?: LocalDate) => {
  const tasks = data.tasks.filter(isUnscheduled).sort(byOldest);
  return new UnscheduledTasks({
    open: tasks.filter((task) => task.status !== "settled"),
    settled: tasks.filter((task) => task.settledAt && localDateOf(task.settledAt, timeZone) === settledOn),
  });
};

// Habits

const findHabit = (id: string) =>
  found(
    data.habits.find((habit) => habit.id === id),
    () => new HabitNotFound({ message: "That habit no longer exists.", id }),
  );

const checkinsOf = (id: string) => data.checkins.get(id) ?? new Map<LocalDate, number>();

const toProgress = (habit: Habit, date: LocalDate) => {
  const { period, ...progress } = progressFor(habit, checkinsOf(habit.id), date);
  return new HabitProgress({ ...progress, periodStart: period.start, periodEnd: period.end });
};

const pausesOf = (habit: Habit) =>
  habit.status === "paused" ? [{ startDate: localDateOf(habit.updatedAt, timeZone), endDate: null }] : [];

const habitOnDay = (habit: Habit, date: LocalDate) =>
  new HabitOnDay({
    habit,
    schedule: describeSchedule(habit),
    date,
    status: dayStatus(habit, pausesOf(habit), checkinsOf(habit.id), date),
    progress: toProgress(habit, date),
    countOnDay: checkinsOf(habit.id).get(date) ?? 0,
    streak: streak(habit, pausesOf(habit), checkinsOf(habit.id), today()),
  });

const habitSummary = (habit: Habit) =>
  new HabitSummary({
    habit,
    schedule: describeSchedule(habit),
    streak: streak(habit, pausesOf(habit), checkinsOf(habit.id), today()),
    progress: toProgress(habit, today()),
    history: [...checkinsOf(habit.id)].map(([date, count]) => new HabitCheckin({ date, count })),
  });

const habitsForDay = (date: LocalDate) => {
  const entries = data.habits.filter((habit) => habit.status !== "archived").map((habit) => habitOnDay(habit, date));
  const due = entries.filter((entry) => entry.status === "due");
  const settled = entries.filter((entry) => entry.status === "complete");
  return new HabitsForDay({ date, due, settled, allChecked: due.length === 0 && settled.length > 0 });
};

const tapHabit = (id: string, date: LocalDate, delta: 1 | -1) => {
  const habit = findHabit(id);
  if (date > today()) {
    throw new CheckInNotAllowed({ message: "You can't check in on a day that hasn't come yet.", reason: "future" });
  }
  const checkins = new Map(checkinsOf(id));
  const count = Math.max(0, (checkins.get(date) ?? 0) + delta);
  if (count === (checkins.get(date) ?? 0)) return habitOnDay(habit, date);
  const wasComplete = progressFor(habit, checkins, date).complete;
  if (count === 0) checkins.delete(date);
  else checkins.set(date, count);
  data.checkins.set(id, checkins);

  const { privacy, shareToLive, title } = habit;
  forget(id, "habit_checked", date);
  if (count > 0) record({ kind: "habit_checked", subjectId: id, title, privacy, shareToLive, count });
  const { complete } = progressFor(habit, checkins, date);
  if (complete && !wasComplete) record({ kind: "habit_completed", subjectId: id, title, privacy, shareToLive });
  if (!complete && wasComplete) forget(id, "habit_completed", date);
  moveLinked("habit", id, delta, date);
  return habitOnDay(habit, date);
};

const scheduleFields = (schedule: Parameters<Handlers["CreateHabit"]>[0]["schedule"]) => ({
  scheduleKind: schedule.kind,
  targetCount: schedule.targetCount,
  periodUnit: schedule.periodUnit ?? "day",
  periodLength: schedule.periodLength ?? 1,
  weekdays: schedule.weekdays ?? null,
  monthDays: schedule.monthDays ?? null,
});

const patchHabit = (id: string, patch: Partial<Habit>) =>
  replace(data.habits, new Habit({ ...findHabit(id), ...patch, updatedAt: new Date() }));

// Notes

const createNote = ({ body, date, privacy, shareToLive }: Parameters<Handlers["CreateNote"]>[0]) => {
  const now = new Date();
  const note = new Note({
    id: newId(),
    body,
    localDate: date ?? today(),
    privacy: privacy ?? settings.defaultPrivacy,
    shareToLive: shareToLive ?? settings.defaultShareToLive,
    createdAt: now,
    updatedAt: now,
  });
  data.notes.push(note);
  record({
    kind: "note_created",
    subjectId: note.id,
    title: body,
    privacy: note.privacy,
    shareToLive: note.shareToLive,
  });
  return note;
};

const findNote = (id: string) =>
  found(
    data.notes.find((note) => note.id === id),
    () => new NoteNotFound({ message: "That note no longer exists.", id }),
  );

const notesOn = (date: LocalDate) => data.notes.filter((note) => note.localDate === date).sort(byNewest);

const datesOf = <T>(items: readonly T[], date: (item: T) => LocalDate) =>
  [...new Set(items.map(date))].sort((a, b) => (a < b ? 1 : -1));

// Focus sessions

const sessionDate = (session: DemoSession) => localDateOf(session.segments[0]!.startedAt, timeZone);

const toSession = (session: DemoSession, now = new Date()) => {
  const { segments, plannedMinutes, status } = session;
  const ended = status === "completed" || status === "stopped";
  const startedAt = segments[0]!.startedAt;
  return new FocusSession({
    id: session.id,
    label: session.label,
    plannedMinutes,
    status,
    localDate: sessionDate(session),
    startedAt,
    endsAt: session.endsAt,
    endedAt: session.endedAt,
    elapsedMs: elapsed(segments, now),
    remainingMs: ended ? 0 : remaining(plannedMinutes, segments, now),
    privacy: session.privacy,
    shareToLive: session.shareToLive,
    createdAt: startedAt,
    updatedAt: session.endedAt ?? startedAt,
  });
};

const endSession = (session: DemoSession, status: "completed" | "stopped", at: Date) => {
  const segments = session.segments.map((segment) => (segment.endedAt ? segment : { ...segment, endedAt: at }));
  const minutes = status === "completed" ? session.plannedMinutes : Math.round(elapsed(segments, at) / 60_000);
  record({
    kind: status === "completed" ? "session_completed" : "session_stopped",
    subjectId: session.id,
    title: session.label,
    occurredAt: at,
    privacy: session.privacy,
    shareToLive: session.shareToLive,
    minutes,
  });
  return replace(data.sessions, { ...session, segments, status, endsAt: null, endedAt: at });
};

const activeSession = () => {
  const session = data.sessions.find(({ status }) => status === "running" || status === "paused");
  if (session?.endsAt && session.endsAt <= new Date()) {
    endSession(session, "completed", session.endsAt);
    return undefined;
  }
  return session;
};

const changeSession = (
  id: string,
  action: "pause" | "resume" | "extend" | "stop",
  change: (session: DemoSession, now: Date) => DemoSession,
) => {
  activeSession();
  const session = found(
    data.sessions.find((entry) => entry.id === id),
    () => new SessionNotFound({ message: "That session no longer exists.", id }),
  );
  const error = transitionError(session.status, action);
  if (error) throw new SessionTransitionNotAllowed({ message: error, status: session.status });
  const now = new Date();
  return toSession(replace(data.sessions, change(session, now)), now);
};

export const startSession = (input: Parameters<Handlers["StartSession"]>[0]) => {
  const running = activeSession();
  if (running) {
    if (!input.replaceActive) {
      throw new ActiveSessionExists({ message: "A session is already running.", session: toSession(running) });
    }
    endSession(running, "stopped", new Date());
  }
  const now = new Date();
  const segments = [{ startedAt: now, endedAt: null }];
  const session: DemoSession = {
    id: newId(),
    label: input.label ?? null,
    plannedMinutes: input.minutes,
    status: "running",
    segments,
    endsAt: computeEndsAt(input.minutes, segments, now),
    endedAt: null,
    privacy: input.privacy ?? settings.defaultPrivacy,
    shareToLive: input.shareToLive ?? settings.defaultShareToLive,
  };
  data.sessions.push(session);
  const { id, label, privacy, shareToLive } = session;
  record({ kind: "session_started", subjectId: id, title: label, privacy, shareToLive, minutes: input.minutes });
  return toSession(session, now);
};

const sessionsOn = (date: LocalDate) => {
  activeSession();
  const now = new Date();
  const sessions = data.sessions
    .filter((session) => sessionDate(session) === date)
    .map((session) => toSession(session, now))
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const focusedMinutes = Math.floor(sessions.reduce((total, { elapsedMs }) => total + elapsedMs, 0) / 60_000);
  return { date, focusedMinutes, sessions };
};

const goalsForDay = (date: LocalDate) =>
  new GoalsForDay({
    date,
    active: data.goals.filter((goal) => goal.status === "active"),
    completed: data.goals.filter((goal) => goal.completedAt && localDateOf(goal.completedAt, timeZone) === date),
  });

const activityOn = (username: string, date: LocalDate) => {
  if (addDays(date, HISTORY_DAYS - 1) < today() || username !== ME) return pastActivity(date);
  return data.events.filter(
    (event) =>
      event.actor === username && event.date === date && (GRAPH_KINDS as readonly string[]).includes(event.kind),
  ).length;
};

const handlers: Handlers = {
  Bootstrap: () => new BootstrapResult({ settings, tags: [...data.tags] }),
  UpdateSettings: (patch) => {
    settings = new Settings(mergePatch({ ...settings }, patch));
    return settings;
  },
  GetAiUsage: () =>
    new AiUsage({
      used: 32,
      limit: 150,
      remaining: 118,
      period: today().slice(0, 7),
      resetsAt: monthEnd,
    }),
  DeleteAccount: () => {
    throw cannot("This is a demo account, so there's nothing to delete.");
  },

  ListTags: () => [...data.tags],
  CreateTag: ({ name, color }) => {
    const tag = new Tag({ id: newId(), name, color, systemKind: null, createdAt: new Date() });
    data.tags.push(tag);
    return tag;
  },
  UpdateTag: ({ id, ...patch }) => {
    checkTag(id);
    return replace(data.tags, new Tag({ ...data.tags.find((tag) => tag.id === id)!, ...patch }));
  },
  DeleteTag: ({ id }) => {
    checkTag(id);
    drop(data.tags, id);
    data.tasks = data.tasks.map((task) => (task.tagId === id ? new Task({ ...task, tagId: defaultTag() }) : task));
    return id;
  },

  CreateTask: createTask,
  UpdateTask: ({ id, ...patch }) => {
    checkTag(patch.tagId);
    return replace(data.tasks, new Task({ ...mergePatch({ ...findTask(id) }, patch), updatedAt: new Date() }));
  },
  SetTaskStatus: ({ id, status }) => setTaskStatus(id, status),
  DeleteTask: ({ id }) => {
    findTask(id);
    drop(data.tasks, id);
    data.links = data.links.filter((link) => link.itemId !== id);
    forget(id);
    return id;
  },
  GetTask: ({ id }) => findTask(id),
  ListTasksForDay: ({ date }) => tasksForDay(date),
  ListUnscheduledTasks: ({ settledOn }) => unscheduledTasks(settledOn),
  ListTasks: ({ status, tagIds, from, to, query }) => {
    const words = query?.trim().toLowerCase();
    const inRange = (date: LocalDate | null) => date !== null && (!from || date >= from) && (!to || date <= to);
    return new TaskPage({
      tasks: data.tasks
        .filter(
          (task) =>
            (!status || status.length === 0 || status.includes(task.status)) &&
            (!tagIds || tagIds.length === 0 || tagIds.includes(task.tagId)) &&
            (!words || task.title.toLowerCase().includes(words)) &&
            ((!from && !to) || inRange(task.assignedDate) || inRange(task.deadlineDate)),
        )
        .sort(byNewest),
      nextCursor: null,
    });
  },

  CreateHabit: ({ schedule, ...input }) => {
    const now = new Date();
    const habit = new Habit({
      id: newId(),
      description: null,
      startDate: today(),
      privacy: settings.defaultPrivacy,
      shareToLive: settings.defaultShareToLive,
      ...input,
      ...scheduleFields(schedule),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    data.habits.push(habit);
    return habit;
  },
  UpdateHabit: ({ id, schedule, ...patch }) =>
    patchHabit(id, { ...patch, ...(schedule ? scheduleFields(schedule) : {}) }),
  PauseHabit: ({ id }) => patchHabit(id, { status: "paused" }),
  ResumeHabit: ({ id }) => patchHabit(id, { status: "active" }),
  ArchiveHabit: ({ id }) => patchHabit(id, { status: "archived" }),
  DeleteHabit: ({ id }) => {
    findHabit(id);
    drop(data.habits, id);
    data.links = data.links.filter((link) => link.itemId !== id);
    forget(id);
    return id;
  },
  CheckInHabit: ({ id, date }) => tapHabit(id, date, 1),
  UndoCheckInHabit: ({ id, date }) => tapHabit(id, date, -1),
  ListHabitsForDay: ({ date }) => habitsForDay(date),
  ListHabits: () => data.habits.map(habitSummary),
  GetHabit: ({ id }) => habitSummary(findHabit(id)),

  CreateGoal: ({ value, targetCount, progressMode, ...input }) => {
    if (progressMode === "count" && targetCount === undefined) throw cannot("A count goal needs a target.");
    const now = new Date();
    const empty = { progressMode, progressPercent: 0, targetCount: targetCount ?? null, currentCount: null };
    const goal = new Goal({
      id: newId(),
      description: null,
      targetDate: null,
      privacy: settings.defaultPrivacy,
      shareToLive: settings.defaultShareToLive,
      ...input,
      ...withValue(empty, value ?? 0),
      status: "active",
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    data.goals.push(goal);
    return goal;
  },
  UpdateGoal: ({ id, progressMode, targetCount, ...patch }) => {
    const goal = findGoal(id);
    const changed = progressMode !== undefined || targetCount !== undefined;
    return saveGoal(goal, {
      ...patch,
      ...(changed ? convertProgress(goal, progressMode ?? goal.progressMode, targetCount ?? null) : {}),
    });
  },
  SetGoalProgress: ({ id, value }) => moveGoal(findGoal(id), value),
  AdjustGoalProgress: ({ id, delta }) => {
    const goal = findGoal(id);
    return moveGoal(goal, goalValue(goal) + delta);
  },
  PauseGoal: ({ id }) => saveGoal(findGoal(id), { status: "paused" }),
  ResumeGoal: ({ id }) => saveGoal(findGoal(id), { status: "active" }),
  ReopenGoal: ({ id }) => {
    forget(id, "goal_completed");
    return saveGoal(findGoal(id), { status: "active", completedAt: null });
  },
  DeleteGoal: ({ id }) => {
    findGoal(id);
    drop(data.goals, id);
    data.links = data.links.filter((link) => link.goalId !== id);
    forget(id);
    return id;
  },
  LinkGoalItem: ({ goalId, itemType, itemId, amount = 1 }) => {
    findGoal(goalId);
    itemTitle(itemType, itemId);
    const same = data.links.find((link) => link.goalId === goalId && link.itemId === itemId);
    const link = { id: same?.id ?? newId(), goalId, itemType, itemId, amount, createdAt: new Date() };
    if (same) replace(data.links, link);
    else data.links.push(link);
    return toLink(link);
  },
  UnlinkGoalItem: ({ goalId, itemId }) => {
    data.links = data.links.filter((link) => link.goalId !== goalId || link.itemId !== itemId);
  },
  ListGoalsForDay: ({ date }) => goalsForDay(date),
  ListGoals: ({ status }) =>
    data.goals.filter((goal) => !status || status.length === 0 || status.includes(goal.status)).map(goalSummary),
  GetGoal: ({ id }) => goalSummary(findGoal(id)),
  ListItemGoals: ({ itemType, itemId }) =>
    data.links
      .filter((link) => link.itemType === itemType && link.itemId === itemId)
      .map((link) => new ItemGoal({ goal: findGoal(link.goalId), link: toLink(link) })),

  CreateNote: createNote,
  UpdateNote: ({ id, ...patch }) => {
    const note = replace(data.notes, new Note({ ...mergePatch({ ...findNote(id) }, patch), updatedAt: new Date() }));
    data.events = data.events.map((event) =>
      event.subjectId === id
        ? { ...event, title: note.body, privacy: note.privacy, shareToLive: note.shareToLive }
        : event,
    );
    return note;
  },
  DeleteNote: ({ id }) => {
    findNote(id);
    drop(data.notes, id);
    forget(id);
    return id;
  },
  ListNotesForDay: ({ date }) => new NotesForDay({ date, notes: notesOn(date) }),
  ListNotes: ({ query }) => {
    const words = query?.trim().toLowerCase();
    const notes = data.notes.filter((note) => !words || note.body.toLowerCase().includes(words)).sort(byNewest);
    return new NotePage({
      days: datesOf(notes, (note) => note.localDate).map(
        (date) => new NoteDay({ date, notes: notes.filter((note) => note.localDate === date) }),
      ),
      nextCursor: null,
    });
  },

  StartSession: startSession,
  PauseSession: ({ id }) =>
    changeSession(id, "pause", (session, now) => ({
      ...session,
      status: "paused",
      endsAt: null,
      segments: session.segments.map((segment) => (segment.endedAt ? segment : { ...segment, endedAt: now })),
    })),
  ResumeSession: ({ id }) =>
    changeSession(id, "resume", (session, now) => {
      const segments = [...session.segments, { startedAt: now, endedAt: null }];
      return { ...session, status: "running", segments, endsAt: computeEndsAt(session.plannedMinutes, segments, now) };
    }),
  ExtendSession: ({ id, minutes }) =>
    changeSession(id, "extend", (session, now) => {
      const plannedMinutes = session.plannedMinutes + minutes;
      const endsAt = session.status === "running" ? computeEndsAt(plannedMinutes, session.segments, now) : null;
      return { ...session, plannedMinutes, endsAt };
    }),
  StopSession: ({ id }) => changeSession(id, "stop", (session, now) => endSession(session, "stopped", now)),
  DeleteSession: ({ id }) => {
    drop(data.sessions, id);
    forget(id);
    return id;
  },
  GetActiveSession: () => {
    const session = activeSession();
    return session ? toSession(session) : null;
  },
  ListSessions: () =>
    new SessionPage({
      days: datesOf(data.sessions, sessionDate).map((date) => new SessionDay(sessionsOn(date))),
      nextCursor: null,
    }),
  ListSessionsForDay: ({ date }) => new SessionsForDay(sessionsOn(date)),

  GetDay: ({ date }) =>
    new Day({
      date,
      tasks: tasksForDay(date),
      unscheduled: unscheduledTasks(date),
      habits: habitsForDay(date),
      goals: goalsForDay(date),
      sessions: new SessionsForDay(sessionsOn(date)),
      notesCount: notesOn(date).length,
    }),
  GetUpcoming: ({ from, days }) => {
    const until = addDays(from, days);
    const habits = new Map<LocalDate, UpcomingHabit[]>();
    for (const habit of data.habits.filter((entry) => entry.status !== "archived")) {
      for (const { date, period, ...progress } of occurrences(
        habit,
        pausesOf(habit),
        checkinsOf(habit.id),
        from,
        until,
      )) {
        const entry = new UpcomingHabit({
          habit,
          schedule: describeSchedule(habit),
          progress: new HabitProgress({ ...progress, periodStart: period.start, periodEnd: period.end }),
        });
        habits.set(date, [...(habits.get(date) ?? []), entry]);
      }
    }
    const result: UpcomingDay[] = [];
    for (let date = from; date < until; date = addDays(date, 1)) {
      const day = new UpcomingDay({
        date,
        tasks: tasksForDay(date).open,
        habits: habits.get(date) ?? [],
        goals: data.goals.filter((goal) => goal.status === "active" && goal.targetDate === date),
      });
      if (day.tasks.length || day.habits.length || day.goals.length) result.push(day);
    }
    return new Upcoming({ from, until, days: result });
  },

  GetLive: ({ days, scope }) => {
    const since = addDays(today(), 1 - days);
    const events = newestEvents(
      (event) =>
        event.date >= since &&
        event.shareToLive &&
        visible(event) &&
        !(event.kind === "habit_checked" && isCovered(event)) &&
        (scope === "all" || (scope === "mine" ? event.actor === ME : findPerson(event.actor).connected)),
    );
    return new LivePage({
      events: events.map((event) => {
        const { username, name, color } = findPerson(event.actor);
        return new LiveEvent({
          id: event.id,
          actor: new LiveActor({ username, name, image: null, color }),
          mine: username === ME,
          kind: event.kind,
          occurredAt: event.occurredAt,
          display: "full",
          title: event.title,
          meta: new LiveEventMeta(metaOf(event)),
        });
      }),
      nextCursor: null,
      hasConnections: true,
    });
  },
  GetPath: () => {
    const kinds: readonly ActivityKind[] = ["task_settled", "habit_checked", "goal_progressed", "session_completed"];
    return new Path({
      date: today(),
      events: newestEvents((event) => event.actor === ME && event.date === today() && kinds.includes(event.kind))
        .reverse()
        .map(
          (event) =>
            new PathEvent({
              id: event.id,
              kind: event.kind as PathKind,
              occurredAt: event.occurredAt,
              title: event.title,
              meta: metaOf(event),
            }),
        ),
    });
  },
  GetDiary: ({ username, cursor, from }) => {
    const owner = findPerson(username).username;
    const kinds: readonly ActivityKind[] = DIARY_KINDS;
    const events = newestEvents(
      (event) =>
        event.actor === owner &&
        visible(event) &&
        kinds.includes(event.kind) &&
        !isCovered(event) &&
        (!cursor || event.date < cursor) &&
        (!from || event.date <= from),
    );
    const on = (date: LocalDate) => events.filter((event) => event.date === date);
    const { dates, more } = pickDiaryDays(
      datesOf(events, (event) => event.date).map((date) => ({ date, count: on(date).length })),
    );
    return new DiaryPage({
      days: dates.map(
        (date) =>
          new DiaryDay({
            date,
            entries: on(date)
              .reverse()
              .map(({ id, kind, title, occurredAt, privacy, ...event }) => {
                const meta = new LiveEventMeta(metaOf({ id, kind, title, occurredAt, privacy, ...event }));
                return new DiaryEntry({ id, kind, title, occurredAt, privacy, meta });
              }),
          }),
      ),
      nextCursor: more ? (dates.at(-1) ?? null) : null,
    });
  },
  GetContributionGraph: ({ username, from, to }) => {
    const owner = findPerson(username).username;
    const range = graphRange(today(), from, to);
    if (!range) throw cannot("Pick a range of at most 53 weeks.");
    const days: ContributionDay[] = [];
    for (let date = range.from; date <= range.to; date = addDays(date, 1)) {
      const count = activityOn(owner, date);
      if (count > 0) days.push(new ContributionDay({ date, count }));
    }
    const total = days.reduce((sum, { count }) => sum + count, 0);
    return new ContributionGraph({ ...range, today: today(), days, total });
  },
  GetLeaderboard: ({ scope, period }) => {
    const share = { all: 1, month: 0.22, week: 0.07, today: 0.015 }[period];
    const people = PEOPLE.filter((person) => scope === "public" || person.connected || person.username === ME);
    const entries = people
      .map((person) => ({ person: personOf(person), points: Math.round(person.points * share) }))
      .sort((a, b) => b.points - a.points)
      .map((entry, index) => new LeaderboardEntry({ ...entry, rank: index + 1 }));
    return new Leaderboard({
      entries,
      me: entries.find((entry) => entry.person.username === ME) ?? null,
      from: period === "all" ? null : period === "today" ? today() : addDays(today(), period === "week" ? -6 : -29),
    });
  },

  GetProfile: ({ username }) => {
    const person = findPerson(username);
    return new Profile({
      person: personOf(person),
      joinedAt: new Date(Date.now() - 210 * 86_400_000),
      color: person.color,
      status: statusOf(person),
      counts: new ProfileCounts({
        connections: person.username === ME ? PEOPLE.filter(({ connected }) => connected).length : 2,
        points: person.points,
        tasksSettled: Math.round(person.points * 0.51),
        habitsCompleted: Math.round(person.points * 0.34),
        goalsCompleted: 4,
        sessionsCompleted: Math.round(person.points * 0.14),
      }),
      askEnabled: person.username === ME ? ask.enabled : false,
    });
  },
  GetProfileItems: ({ username, feed }) => {
    const owner = findPerson(username).username;
    return new ProfileItemPage({
      items: newestEvents(
        (event) => event.actor === owner && visible(event) && FEED_KINDS[feed].includes(event.kind),
      ).map(
        ({ id, kind, title, date, occurredAt, privacy, minutes }) =>
          new ProfileItem({
            id,
            kind,
            title,
            localDate: date,
            occurredAt,
            privacy,
            plannedMinutes: minutes ?? null,
          }),
      ),
      nextCursor: null,
    });
  },
  GetSocialOverview: () =>
    new SocialOverview({
      connections: PEOPLE.filter(({ connected }) => connected).map(
        (person) => new Connection({ person: personOf(person), since: new Date(Date.now() - 90 * 86_400_000) }),
      ),
      incoming: [],
      outgoing: [],
      blocked: [],
    }),
  SearchPeople: ({ query }) => {
    const words = query.trim().replace(/^@/, "").toLowerCase();
    return PEOPLE.filter(
      ({ username, name }) => words && (username.includes(words) || name.toLowerCase().includes(words)),
    ).map((person) => new PersonResult({ person: personOf(person), status: statusOf(person) }));
  },
  SendConnectionRequest: ({ username }) => {
    const person = findPerson(username);
    if (!person.connected && person.username !== ME) requested.add(person.username);
    return statusOf(person);
  },
  CancelConnectionRequest: ({ requestId }) => {
    const person = requestPerson(requestId);
    requested.delete(person.username);
    return statusOf(person);
  },
  AcceptConnectionRequest: ({ requestId }) => statusOf(requestPerson(requestId)),
  DeclineConnectionRequest: ({ requestId }) => statusOf(requestPerson(requestId)),
  RemoveConnection: () => {
    throw cannot("You can't remove people in the demo.");
  },
  BlockUser: () => {
    throw cannot("You can't block people in the demo.");
  },
  UnblockUser: ({ username }) => statusOf(findPerson(username)),
  ListNotifications: () => [],
  GetUnseenNotifications: () => new NotificationsUnseen({ count: 0, tiboUnread: false }),
  MarkNotificationsSeen: () => undefined,

  GetAskPage: ({ username }) => {
    const person = findPerson(username);
    const mine = person.username === ME;
    return new AskPage({
      person: personOf(person),
      color: person.color,
      available: true,
      enabled: mine && ask.enabled,
      self: mine,
    });
  },
  GetAskSettings: () => ask,
  UpdateAskSettings: (patch) => {
    ask = new AskSettings(mergePatch({ ...ask }, patch));
    return ask;
  },
  AddAskDocument: ({ name, text }) => {
    ask = new AskSettings({
      ...ask,
      documents: [...ask.documents, { id: newId(), name, text, createdAt: new Date() }],
    });
    return ask;
  },
  DeleteAskDocument: ({ id }) => {
    ask = new AskSettings({ ...ask, documents: ask.documents.filter((document) => document.id !== id) });
    return ask;
  },
  ListAskConversations: () => [],
};

/** Answers one call, or throws the same error the API would send. */
export const answer = (tag: DemoTag, payload: unknown): unknown =>
  (handlers[tag] as (payload: unknown) => unknown)(payload);
