import {
  type ActivityKind,
  addDays,
  Goal,
  type GoalItemRef,
  Habit,
  type LocalDate,
  localDateOf,
  Note,
  type Privacy,
  startOfWeek,
  Tag,
  type TagColor,
  Task,
  type UserColor,
} from "@dueboard/api/rpc";
import type { TiboMessage } from "@dueboard/api/tibo";
import { DEMO_USER } from "../lib/demo.ts";

/** The people, plans and history the demo starts with. Every date is counted from today. */

export const ME = DEMO_USER.username;

export interface DemoPerson {
  readonly username: string;
  readonly name: string;
  readonly color: UserColor;
  readonly connected: boolean;
  readonly points: number;
}

export const PEOPLE: readonly DemoPerson[] = [
  { username: ME, name: DEMO_USER.name, color: "blue", connected: false, points: 412 },
  { username: "hannah", name: "Hannah Sullivan", color: "pink", connected: true, points: 438 },
  { username: "mayachen", name: "Maya Chen", color: "amber", connected: true, points: 297 },
  { username: "samdev", name: "Sam Ortiz", color: "green", connected: true, points: 351 },
  { username: "priya", name: "Priya Nair", color: "violet", connected: false, points: 264 },
];

export interface DemoEvent {
  readonly id: string;
  readonly actor: string;
  readonly kind: ActivityKind;
  readonly subjectId: string;
  readonly title: string | null;
  readonly occurredAt: Date;
  readonly date: LocalDate;
  readonly privacy: Privacy;
  readonly shareToLive: boolean;
  readonly minutes?: number;
  readonly count?: number;
  readonly percent?: number;
  readonly rose?: boolean;
  readonly before?: number;
}

export interface DemoSession {
  readonly id: string;
  readonly label: string | null;
  readonly plannedMinutes: number;
  readonly status: "running" | "paused" | "completed" | "stopped";
  readonly segments: readonly { readonly startedAt: Date; readonly endedAt: Date | null }[];
  readonly endsAt: Date | null;
  readonly endedAt: Date | null;
  readonly privacy: Privacy;
  readonly shareToLive: boolean;
}

export interface DemoLink extends GoalItemRef {
  readonly id: string;
  readonly goalId: string;
  readonly amount: number;
  readonly createdAt: Date;
}

export interface DemoProgress {
  readonly id: string;
  readonly goalId: string;
  readonly delta: number;
  readonly valueAfter: number;
  readonly source: "manual" | "habit" | "task";
  readonly sourceId: string | null;
  readonly sourceDate: LocalDate | null;
  readonly createdAt: Date;
}

export const TASK_ID = { oauth: "t-oauth", cupcakes: "t-cupcakes", story: "t-story" } as const;

const MINUTE = 60_000;

export function seed(timeZone: string, now = new Date()) {
  const today = localDateOf(now, timeZone);
  const day = (offset: number) => addDays(today, offset);
  const midnight = new Date(now).setHours(0, 0, 0, 0);

  /** Minutes ago, squeezed so that it is still today just after midnight. */
  const ago = (minutes: number) => {
    const since = now.getTime() - midnight;
    const back = minutes * MINUTE;
    return new Date(now.getTime() - (back < since ? back : since * (minutes / (minutes + 60))));
  };
  const at = (daysAgo: number, clock: string) => {
    const [hours = 0, minutes = 0] = clock.split(":").map(Number);
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    date.setHours(hours, minutes, 0, 0);
    return date;
  };

  const tag = (id: string, name: string, color: TagColor, systemKind: Tag["systemKind"] = null) =>
    new Tag({ id, name, color, systemKind, createdAt: at(200, "09:00") });
  const tags = [
    tag("tag-default", "default", "gray", "default"),
    tag("tag-habit", "habit", "green", "habit"),
    tag("tag-goal", "goal", "violet", "goal"),
    tag("tag-work", "Work", "teal"),
    tag("tag-family", "Family", "amber"),
    tag("tag-home", "Home", "blue"),
  ];

  const task = (id: string, title: string, tagId: string, extra: Partial<Task> = {}) =>
    new Task({
      id,
      title,
      description: null,
      assignedDate: null,
      deadlineDate: null,
      tagId,
      status: "idle",
      settledAt: null,
      privacy: "connections",
      shareToLive: true,
      importance: null,
      expectedMinutes: null,
      createdAt: at(3, "09:00"),
      updatedAt: at(3, "09:00"),
      ...extra,
    });

  const settled = (id: string, title: string, tagId: string, when: Date, extra: Partial<Task> = {}) =>
    task(id, title, tagId, {
      assignedDate: localDateOf(when, timeZone),
      status: "settled",
      settledAt: when,
      updatedAt: when,
      ...extra,
    });

  const tasks = [
    task(TASK_ID.oauth, "Fix OAuth redirect bug before standup", "tag-work", {
      assignedDate: today,
      status: "working",
      importance: 4,
      expectedMinutes: 30,
      createdAt: at(3, "09:00"),
    }),
    task(TASK_ID.cupcakes, "Pick up cupcakes for Maya's birthday", "tag-family", {
      assignedDate: today,
      deadlineDate: today,
      importance: 5,
      expectedMinutes: 20,
      createdAt: at(3, "09:05"),
    }),
    task(TASK_ID.story, "Read bedtime story to Leo", "tag-family", {
      assignedDate: today,
      expectedMinutes: 15,
      createdAt: at(2, "20:00"),
    }),
    task("t-lego", "Order Leo's surprise Lego set", "tag-family", {
      privacy: "private",
      shareToLive: false,
      importance: 3,
      createdAt: at(2, "20:05"),
    }),
    task("t-changelog", "Draft the v2 changelog", "tag-work", { assignedDate: day(1), expectedMinutes: 45 }),
    task("t-bike", "Fix the squeaky bike brake", "tag-home", { assignedDate: day(2), expectedMinutes: 20 }),
    task("t-dentist", "Call the dentist about Thursday", "tag-family", { deadlineDate: day(3) }),
    task("t-insurance", "Renew the car insurance", "tag-home", { deadlineDate: day(6), importance: 3 }),
    settled("t-reply", "Reply to Sam's API question", "tag-work", ago(95), { expectedMinutes: 10 }),
    settled("t-webhook", "Write tests for webhook retries", "tag-work", at(1, "11:20")),
    settled("t-groceries", "Order groceries for the week", "tag-home", at(1, "18:45")),
    settled("t-migration", "Ship the billing migration", "tag-work", at(2, "16:10"), { importance: 5 }),
    settled("t-school", "Sign Leo's school trip form", "tag-family", at(2, "08:15")),
    settled("t-onboarding", "Sketch the new onboarding flow", "tag-work", at(3, "14:30")),
    settled("t-shelf", "Put up the shelf in Leo's room", "tag-home", at(4, "10:40")),
    settled("t-flaky", "Fix the flaky login test", "tag-work", at(5, "15:05")),
    settled("t-invites", "Send Maya's birthday invites", "tag-family", at(6, "19:30")),
  ];

  const habit = (id: string, title: string, startDaysAgo: number, extra: Partial<Habit>) =>
    new Habit({
      id,
      title,
      description: null,
      scheduleKind: "flexible",
      targetCount: 1,
      periodUnit: "day",
      periodLength: 1,
      weekdays: null,
      monthDays: null,
      startDate: day(-startDaysAgo),
      status: "active",
      privacy: "connections",
      shareToLive: true,
      createdAt: at(startDaysAgo, "09:00"),
      updatedAt: at(startDaysAgo, "09:00"),
      ...extra,
    });
  const habits = [
    habit("h-walk", "Evening walk with Hannah", 59, { targetCount: 3, periodUnit: "week" }),
    habit("h-read", "Read 20 pages", 21, {}),
    habit("h-stretch", "Stretch before coffee", 40, {}),
  ];
  const checkins = new Map<string, Map<LocalDate, number>>([
    ["h-walk", new Map()],
    ["h-read", new Map()],
    ["h-stretch", new Map([[today, 1]])],
  ]);
  for (let back = 1; back <= 12; back++) checkins.get("h-read")!.set(day(-back), 1);
  for (let back = 1; back <= 26; back++) checkins.get("h-stretch")!.set(day(-back), 1);
  const walks = checkins.get("h-walk")!;
  const week = startOfWeek(today);
  for (let back = 1; back <= 8; back++) for (const offset of [1, 3, 5]) walks.set(addDays(week, offset - back * 7), 1);
  // Two of this week's three walks are done, whatever day it is.
  if (week === today) walks.set(today, 2);
  else if (addDays(week, 1) === today) walks.set(week, 2);
  else for (const back of [1, 2]) walks.set(day(-back), 1);

  const goal = (id: string, name: string, extra: Partial<Goal>) =>
    new Goal({
      id,
      name,
      description: null,
      progressMode: "count",
      progressPercent: 0,
      targetCount: null,
      currentCount: null,
      targetDate: null,
      status: "active",
      completedAt: null,
      privacy: "connections",
      shareToLive: true,
      createdAt: at(30, "09:00"),
      updatedAt: at(1, "11:20"),
      ...extra,
    });
  const goals = [
    goal("g-release", "Ship v2 release", {
      targetCount: 20,
      currentCount: 14,
      progressPercent: 70,
      targetDate: day(12),
    }),
    goal("g-marathon", "Train for the half marathon", {
      progressMode: "slider",
      progressPercent: 45,
      targetDate: day(58),
      createdAt: at(28, "09:00"),
    }),
  ];
  const links: DemoLink[] = [
    {
      id: "l-oauth",
      goalId: "g-release",
      itemType: "task",
      itemId: TASK_ID.oauth,
      amount: 1,
      createdAt: at(3, "09:10"),
    },
  ];
  const progress: DemoProgress[] = [
    {
      id: "p-1",
      goalId: "g-release",
      delta: 1,
      valueAfter: 14,
      source: "manual",
      sourceId: null,
      sourceDate: null,
      createdAt: at(1, "11:20"),
    },
    {
      id: "p-2",
      goalId: "g-release",
      delta: 2,
      valueAfter: 13,
      source: "manual",
      sourceId: null,
      sourceDate: null,
      createdAt: at(2, "16:10"),
    },
  ];

  const note = (id: string, body: string, when: Date, privacy: Privacy = "connections") =>
    new Note({
      id,
      body,
      localDate: localDateOf(when, timeZone),
      privacy,
      shareToLive: privacy !== "private",
      createdAt: when,
      updatedAt: when,
    });
  const notes = [
    note("n-pancakes", "Made chocolate chip pancakes before morning standup.", ago(140)),
    note("n-dinosaur", "Leo helped me name a TypeScript variable 'dinosaur'.", at(1, "17:40"), "public"),
    note("n-billing", "Billing migration went out without a single page.", at(2, "16:30")),
    note("n-rain", "Got soaked on the walk. Worth it.", at(3, "20:10")),
    note("n-shelf", "The shelf is level. I checked four times.", at(4, "11:00")),
    note("n-gift", "Hide the Lego set behind the winter coats.", at(5, "21:15"), "private"),
  ];

  const session = (id: string, label: string, plannedMinutes: number, startedAt: Date): DemoSession => {
    const endedAt = new Date(Math.min(now.getTime(), startedAt.getTime() + plannedMinutes * MINUTE));
    return {
      id,
      label,
      plannedMinutes,
      status: "completed",
      segments: [{ startedAt, endedAt }],
      endsAt: null,
      endedAt,
      privacy: "connections",
      shareToLive: true,
    };
  };
  const sessions = [
    session("s-webhook", "Refactor webhook retries", 25, ago(75)),
    session("s-review", "Code review with Sam", 30, at(1, "10:00")),
    session("s-tests", "Webhook tests", 50, at(1, "10:35")),
    session("s-billing", "Billing migration", 50, at(2, "14:50")),
    session("s-sketch", "Onboarding sketches", 25, at(3, "13:50")),
    session("s-flaky", "Flaky login test", 25, at(5, "14:30")),
  ];

  const events: DemoEvent[] = [];
  const log = (event: Omit<DemoEvent, "id" | "date">) =>
    events.push({ ...event, id: `e-${events.length}`, date: localDateOf(event.occurredAt, timeZone) });

  for (const { id, title, settledAt, privacy, shareToLive } of tasks) {
    if (settledAt)
      log({ actor: ME, kind: "task_settled", subjectId: id, title, occurredAt: settledAt, privacy, shareToLive });
  }
  for (const { id, body, createdAt, privacy, shareToLive } of notes) {
    log({ actor: ME, kind: "note_created", subjectId: id, title: body, occurredAt: createdAt, privacy, shareToLive });
  }
  for (const { id, label, plannedMinutes, endedAt, privacy, shareToLive } of sessions) {
    log({
      actor: ME,
      kind: "session_completed",
      subjectId: id,
      title: label,
      occurredAt: endedAt!,
      privacy,
      shareToLive,
      minutes: plannedMinutes,
    });
  }
  const mine = { actor: ME, privacy: "connections", shareToLive: true } as const;
  for (let back = 0; back <= 6; back++) {
    const occurredAt = back === 0 ? ago(170) : at(back, "07:10");
    const stretch = { ...mine, subjectId: "h-stretch", title: "Stretch before coffee", occurredAt };
    log({ ...stretch, kind: "habit_checked", count: 1 });
    log({ ...stretch, kind: "habit_completed" });
    if (back > 0) {
      const read = { ...mine, subjectId: "h-read", title: "Read 20 pages", occurredAt: at(back, "21:40") };
      log({ ...read, kind: "habit_checked", count: 1 });
      log({ ...read, kind: "habit_completed" });
    }
  }
  const moved = { ...mine, kind: "goal_progressed", subjectId: "g-release", title: "Ship v2 release" } as const;
  log({ ...moved, occurredAt: at(1, "11:20"), percent: 70, rose: true });
  log({ ...moved, occurredAt: at(2, "16:10"), percent: 65, rose: true });

  const theirs = (
    actor: string,
    kind: ActivityKind,
    title: string | null,
    occurredAt: Date,
    extra: Partial<DemoEvent> = {},
  ) =>
    log({
      actor,
      kind,
      title,
      occurredAt,
      subjectId: `x-${events.length}`,
      privacy: "connections",
      shareToLive: true,
      ...extra,
    });
  theirs("hannah", "habit_completed", "Morning pages", ago(6));
  theirs("samdev", "session_started", null, ago(14), { minutes: 50 });
  theirs("mayachen", "task_settled", "Pick a cake (chocolate, obviously)", ago(31));
  theirs("hannah", "task_settled", "Book the pottery class", ago(52));
  theirs("samdev", "goal_progressed", "Learn Rust properly", ago(110), { percent: 40, rose: true });
  theirs("priya", "session_completed", null, ago(128), { minutes: 25, privacy: "public" });
  theirs("mayachen", "note_created", "Found the good umbrella.", ago(155));
  theirs("hannah", "session_completed", null, at(1, "20:30"), { minutes: 25 });
  theirs("samdev", "task_settled", "Upgrade the build machines", at(1, "17:05"));
  theirs("mayachen", "goal_completed", "Read 12 books this year", at(1, "21:55"));
  theirs("samdev", "habit_completed", "Rust exercises", at(2, "22:10"));

  const said = (
    id: string,
    role: TiboMessage["role"],
    body: string,
    when: Date,
    extra: Partial<TiboMessage> = {},
  ): TiboMessage => ({ id, turnId: `turn-${id}`, role, body, createdAt: when.getTime(), ...extra });
  const messages = [
    said(
      "m-1",
      "tibo",
      "Morning! Two things matter today: the OAuth bug before standup, and Maya's cupcakes.",
      ago(165),
    ),
    said("m-2", "user", "can you remind me about the cupcakes at 4?", ago(160), { seen: true, reaction: "👍" }),
    said("m-3", "tibo", "Will do. Chocolate ones, she's been dropping hints all week.", ago(159)),
  ];

  return { today, tags, tasks, habits, checkins, goals, links, progress, notes, sessions, events, messages };
}

export type DemoData = ReturnType<typeof seed>;

/** A steady, made-up amount of activity for days further back than the sample history. */
export const pastActivity = (date: LocalDate): number => {
  let hash = 7;
  for (const char of date) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 15), 2246822519) >>> 0;
  return [0, 0, 1, 2, 3, 3, 4, 5, 6, 8][(hash >>> 8) % 10]!;
};
