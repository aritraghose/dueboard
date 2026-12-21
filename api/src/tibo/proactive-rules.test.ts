import { describe, expect, test } from "bun:test";
import type { TiboProactiveSettings } from "../domain-client.ts";
import { instantIn } from "./dates.ts";
import {
  cancelLegacyProactiveAlarms,
  checkInFocus,
  checkInSection,
  clockLabel,
  DORMANT_MS,
  type GateInput,
  gate,
  localGate,
  nextSlot,
  parsePlanFingerprint,
  planFingerprint,
  QUIET_MS,
  resolveLocalGate,
  STALE_MS,
  slotStillPlanned,
  slotTime,
  syncTiboUnread,
} from "./proactive-rules.ts";
import type { DayJson, HabitOnDayJson, TaskJson } from "./views.ts";

const settings = (patch: Partial<TiboProactiveSettings> = {}): TiboProactiveSettings => ({
  enabled: true,
  morningPlan: true,
  morningTime: "08:00",
  deadlineNudges: true,
  habitCheck: true,
  eveningTime: "20:00",
  ...patch,
});

const NY = "America/New_York";
const at = (iso: string) => Date.parse(iso);

describe("slots", () => {
  test("each timed kind has its time, and none while off", () => {
    expect(slotTime("morning_plan", settings({ morningTime: "07:30" }))).toBe("07:30");
    expect(slotTime("deadline_nudge", settings())).toBe("15:00");
    expect(slotTime("habit_check", settings({ eveningTime: "21:00" }))).toBe("21:00");
    expect(slotTime("habit_check", settings({ habitCheck: false }))).toBeNull();
    expect(slotTime("morning_plan", settings({ enabled: false }))).toBeNull();
  });

  test("the next slot is today while it's ahead, otherwise tomorrow, in the user's zone", () => {
    const now = at("2026-11-04T12:00:00Z");
    expect(nextSlot("morning_plan", NY, "08:00", now)).toEqual({
      kind: "morning_plan",
      day: "2026-11-04",
      at: at("2026-11-04T13:00:00Z"),
    });
    expect(nextSlot("morning_plan", NY, "08:00", at("2026-11-04T14:00:00Z")).day).toBe("2026-11-05");
  });

  test("a slot that just came due is kept within the grace, and moves on without it", () => {
    const slotAt = at("2026-11-04T13:00:00Z");
    expect(nextSlot("morning_plan", NY, "08:00", slotAt + 60_000, 2 * 60_000).day).toBe("2026-11-04");
    expect(nextSlot("morning_plan", NY, "08:00", slotAt).day).toBe("2026-11-05");
  });

  test("DST keeps the local time, not the instant", () => {
    expect(instantIn(NY, "2026-10-31", "08:00")).toBe(at("2026-10-31T12:00:00Z"));
    expect(nextSlot("morning_plan", NY, "08:00", at("2026-10-31T13:00:00Z"))).toMatchObject({
      day: "2026-11-01",
      at: at("2026-11-01T13:00:00Z"),
    });
  });

  test("a slot armed under other settings or another zone no longer counts", () => {
    const slot = nextSlot("morning_plan", NY, "08:00", at("2026-11-04T12:00:00Z"));
    expect(slotStillPlanned(slot, settings(), NY)).toBe(true);
    expect(slotStillPlanned(slot, settings({ morningTime: "09:00" }), NY)).toBe(false);
    expect(slotStillPlanned(slot, settings(), "Europe/London")).toBe(false);
    expect(slotStillPlanned(slot, settings({ morningPlan: false }), NY)).toBe(false);
    expect(planFingerprint(settings(), NY)).not.toBe(planFingerprint(settings(), "Europe/London"));
  });
});

describe("gate", () => {
  const now = at("2026-11-04T13:00:30Z");
  const input = (patch: Partial<GateInput> = {}): GateInput => ({
    kind: "morning_plan",
    settings: settings(),
    now,
    at: at("2026-11-04T13:00:00Z"),
    lastMessageAt: now - 5 * 60 * 60_000,
    busy: false,
    lastSeenAt: now - 60 * 60_000,
    ...patch,
  });

  test("goes when nothing stands in the way", () => {
    expect(gate(input())).toBeNull();
    expect(gate(input({ lastMessageAt: null }))).toBeNull();
  });

  test("the switches", () => {
    expect(gate(input({ settings: settings({ enabled: false }) }))).toBe("off");
    expect(gate(input({ settings: settings({ morningPlan: false }) }))).toBe("kind_off");
  });

  test("quiet while they're mid-conversation, and while a turn runs", () => {
    expect(gate(input({ lastMessageAt: now - QUIET_MS + 1000 }))).toBe("quiet");
    expect(gate(input({ lastMessageAt: now - QUIET_MS - 1000 }))).toBeNull();
    expect(gate(input({ busy: true }))).toBe("busy");
  });

  test("old alarms and events are never sent late", () => {
    expect(gate(input({ now: input().at + STALE_MS + 1 }))).toBe("stale");
    expect(gate(input({ now: input().at + STALE_MS - 1000, lastSeenAt: input().at }))).toBeNull();
  });

  test("timed check-ins pause for someone who stopped opening the app", () => {
    expect(gate(input({ lastSeenAt: now - DORMANT_MS - 1 }))).toBe("dormant");
    expect(gate(input({ lastSeenAt: null }))).toBe("dormant");
  });

  test("localGate and cached plan fingerprint work without hitting settings", () => {
    expect(localGate(input())).toBeNull();
    expect(localGate(input({ lastSeenAt: now - DORMANT_MS - 1 }))).toBe("dormant");
    expect(localGate(input({ lastMessageAt: now - 60_000 }))).toBe("quiet");
    expect(localGate(input({ busy: true }))).toBe("busy");
    expect(localGate(input({ now: input().at + STALE_MS + 1 }))).toBe("stale");

    const raw = planFingerprint(settings({ morningTime: "07:30" }), NY);
    expect(parsePlanFingerprint(raw)).toEqual({ timeZone: NY, ...settings({ morningTime: "07:30" }) });
    expect(parsePlanFingerprint(null)).toBeNull();
    expect(parsePlanFingerprint("{broken")).toBeNull();
    expect(parsePlanFingerprint("{}")).toBeNull();
  });
});

describe("resolveLocalGate dormancy fallback", () => {
  const now = at("2026-11-04T13:00:30Z");
  const base = {
    now,
    at: at("2026-11-04T13:00:00Z"),
    lastMessageAt: now - 5 * 60 * 60_000,
    busy: false,
    lastSeenAt: now - 6 * 24 * 60 * 60_000,
  };

  test("never reads Neon while DO last_seen_at is within 7 days", async () => {
    let reads = 0;
    const updated: number[] = [];
    const hooks = {
      readLastActive: async () => {
        reads += 1;
        return now;
      },
      updateLastSeen: (value: number) => {
        updated.push(value);
      },
    };

    expect(await resolveLocalGate(base, hooks)).toEqual({ kind: "proceed" });
    expect(await resolveLocalGate({ ...base, busy: true }, hooks)).toEqual({ kind: "skip", reason: "busy" });
    expect(await resolveLocalGate({ ...base, lastMessageAt: now - 60_000 }, hooks)).toEqual({
      kind: "skip",
      reason: "quiet",
    });
    expect(await resolveLocalGate({ ...base, now: base.at + STALE_MS + 1 }, hooks)).toEqual({
      kind: "skip",
      reason: "stale",
    });
    expect(reads).toBe(0);
    expect(updated).toEqual([]);
  });

  test("reads Neon only past 7 days and refreshes last_seen_at when active on the web app", async () => {
    let reads = 0;
    const updated: number[] = [];
    const activeAt = now - 2 * 60 * 60_000;
    const result = await resolveLocalGate(
      { ...base, lastSeenAt: now - DORMANT_MS - 1 },
      {
        readLastActive: async () => {
          reads += 1;
          return activeAt;
        },
        updateLastSeen: (value) => updated.push(value),
      },
    );
    expect(result).toEqual({ kind: "proceed" });
    expect(reads).toBe(1);
    expect(updated).toEqual([activeAt]);
  });

  test("marks dormant when Neon last_active_at is also past 7 days or missing", async () => {
    let reads = 0;
    const updated: number[] = [];
    const hooks = (lastActive: number | null) => ({
      readLastActive: async () => {
        reads += 1;
        return lastActive;
      },
      updateLastSeen: (value: number) => updated.push(value),
    });

    expect(await resolveLocalGate({ ...base, lastSeenAt: now - DORMANT_MS - 1 }, hooks(now - DORMANT_MS - 1))).toEqual({
      kind: "skip",
      reason: "dormant",
    });
    expect(await resolveLocalGate({ ...base, lastSeenAt: null }, hooks(null))).toEqual({
      kind: "skip",
      reason: "dormant",
    });
    expect(reads).toBe(2);
    expect(updated).toEqual([]);
  });

  test("returns error instead of marking dormant when Neon lookup fails", async () => {
    const boom = new Error("neon unavailable");
    const result = await resolveLocalGate(
      { ...base, lastSeenAt: now - DORMANT_MS - 1 },
      {
        readLastActive: async () => {
          throw boom;
        },
        updateLastSeen: () => {},
      },
    );
    expect(result).toEqual({ kind: "error", error: boom });
  });
});

describe("syncTiboUnread", () => {
  const harness = () => {
    let synced: string | null = null;
    const writes: boolean[] = [];
    let failNext = false;
    return {
      writes,
      get synced() {
        return synced;
      },
      failOnce() {
        failNext = true;
      },
      deps: {
        getSynced: () => synced,
        setSynced: (value: "0" | "1") => {
          synced = value;
        },
        clearSynced: () => {
          synced = null;
        },
        write: async (unread: boolean) => {
          if (failNext) {
            failNext = false;
            throw new Error("db error");
          }
          writes.push(unread);
        },
      },
    };
  };

  test("writes to Neon only once per unread spell and clears on read", async () => {
    const h = harness();

    // Reading while already clean (unset defaults to false) never writes.
    expect(await syncTiboUnread(h.deps, false)).toBe(false);
    expect(h.writes).toEqual([]);

    // Multiple bubbles / onClose during one unread spell write true only once.
    expect(await syncTiboUnread(h.deps, true)).toBe(true);
    expect(await syncTiboUnread(h.deps, true)).toBe(false);
    expect(await syncTiboUnread(h.deps, true)).toBe(false);
    expect(h.writes).toEqual([true]);

    // Opening Tibo and sending read clears it once; extra reads don't re-write.
    expect(await syncTiboUnread(h.deps, false)).toBe(true);
    expect(await syncTiboUnread(h.deps, false)).toBe(false);
    expect(h.writes).toEqual([true, false]);

    // A later unread spell writes true again.
    expect(await syncTiboUnread(h.deps, true)).toBe(true);
    expect(h.writes).toEqual([true, false, true]);
  });

  test("retries after a failed Neon write without clobbering a newer state", async () => {
    const h = harness();
    h.failOnce();
    expect(await syncTiboUnread(h.deps, true)).toBe(false);
    expect(h.synced).toBeNull();
    expect(await syncTiboUnread(h.deps, true)).toBe(true);
    expect(h.writes).toEqual([true]);

    // If a slow write(true) fails after a newer write(false) succeeded, keep "0".
    let rejectFirst!: (error: Error) => void;
    const h2 = harness();
    let call = 0;
    const deps = {
      ...h2.deps,
      write: (unread: boolean) => {
        call += 1;
        if (call === 1) {
          return new Promise<void>((_, reject) => {
            rejectFirst = reject;
          });
        }
        h2.writes.push(unread);
        return Promise.resolve();
      },
    };
    const first = syncTiboUnread(deps, true);
    expect(await syncTiboUnread(deps, false)).toBe(true);
    rejectFirst(new Error("late failure"));
    expect(await first).toBe(false);
    expect(h2.synced).toBe("0");
    expect(h2.writes).toEqual([false]);
  });
});

describe("what's worth saying", () => {
  const task = (title: string): TaskJson => ({
    id: title,
    title,
    description: null,
    assignedDate: null,
    deadlineDate: "2026-11-04",
    tagId: "t",
    status: "idle",
    privacy: "private",
    importance: null,
    expectedMinutes: null,
  });
  const habit = (title: string, status: HabitOnDayJson["status"]): HabitOnDayJson => ({
    habit: { id: title, title, status: "active", privacy: "private" },
    schedule: "Every day",
    date: "2026-11-04",
    status,
    progress: { done: 0, target: 1, complete: false, periodStart: "2026-11-04", periodEnd: "2026-11-04" },
    countOnDay: 0,
    streak: 0,
  });
  const day = (patch: Partial<DayJson> = {}): DayJson => ({
    date: "2026-11-04",
    tasks: { open: [], settled: [] },
    unscheduled: { open: [], settled: [] },
    habits: { due: [], settled: [], allChecked: false },
    goals: { active: [], completed: [] },
    sessions: { focusedMinutes: 0, sessions: [] },
    notesCount: 0,
    ...patch,
  });

  test("an empty day says nothing", () => {
    for (const kind of ["morning_plan", "deadline_nudge", "habit_check"] as const) {
      expect(checkInFocus(kind, day())).toBeNull();
    }
    expect(checkInFocus("morning_plan", null)).toBeNull();
  });

  test("the morning plan names tasks and due habits", () => {
    const focus = checkInFocus(
      "morning_plan",
      day({
        tasks: { open: [{ task: task("Report"), role: "assigned" }], settled: [] },
        habits: { due: [habit("Run", "due")], settled: [], allChecked: false },
      }),
    );
    expect(focus?.items).toEqual(["Report", "Run"]);
  });

  test("the deadline nudge only counts tasks due today", () => {
    const tasks = {
      open: [
        { task: task("Planned"), role: "assigned" as const },
        { task: task("Due"), role: "deadline" as const },
        { task: task("Both"), role: "both" as const },
      ],
      settled: [],
    };
    expect(checkInFocus("deadline_nudge", day({ tasks }))?.items).toEqual(["Due", "Both"]);
    expect(checkInFocus("deadline_nudge", day({ tasks: { open: [tasks.open[0]!], settled: [] } }))).toBeNull();
  });

  test("the habit check only counts habits still due", () => {
    const habits = { due: [habit("Read", "due"), habit("Done", "complete")], settled: [], allChecked: false };
    expect(checkInFocus("habit_check", day({ habits }))?.items).toEqual(["Read"]);
  });

  test("clock labels", () => {
    expect(clockLabel("08:00")).toBe("8:00 AM");
    expect(clockLabel("12:00")).toBe("12:00 PM");
    expect(clockLabel("20:30")).toBe("8:30 PM");
  });

  test("checkInSection matches Tibo's blunt voice while keeping proactive guardrails", () => {
    const morning = checkInSection({ kind: "morning_plan", items: ["Report", "Run"] });
    const deadline = checkInSection({ kind: "deadline_nudge", items: ["Pitch deck"] });
    const habits = checkInSection({ kind: "habit_check", items: ["Read"] });

    expect(morning.body).toContain("opinionated game plan");
    expect(deadline.body).toContain('"Pitch deck"');
    expect(deadline.body).toContain("Call it out straight");
    expect(deadline.body).not.toContain("No guilt");
    expect(habits.body).toContain('"Read"');
    expect(habits.body).toContain("mention a streak only if one is at stake");
    expect(habits.body).not.toContain("light, encouraging");

    for (const section of [morning, deadline, habits]) {
      expect(section.body).toContain("Don't start with a reaction line.");
      expect(section.body).toContain("Don't use tools in this message");
    }
  });
});

describe("cancelLegacyProactiveAlarms", () => {
  test("cancels leftover proactiveFire and replanProactive alarms once while keeping reminders, relays, and memory jobs", async () => {
    const schedules = [
      { id: "p1", callback: "proactiveFire", payload: { kind: "morning_plan" }, time: 1000 },
      { id: "p2", callback: "proactiveFire", payload: { kind: "habit_check" }, time: 2000 },
      { id: "p3", callback: "replanProactive", payload: { retry: true }, time: 1500 },
      { id: "r1", callback: "reminderFire", payload: { id: "rem-1" }, time: 1200 },
      { id: "l1", callback: "relayTurnFire", payload: { relayId: "rel-1", kind: "deliver" }, time: 1100 },
      { id: "m1", callback: "runMemoryJobs", payload: { reason: "idle" }, time: 1300 },
    ];
    let listCalls = 0;
    const cancelled: string[] = [];
    const host = {
      listSchedules: async () => {
        listCalls += 1;
        return schedules.filter((s) => !cancelled.includes(s.id));
      },
      cancelSchedule: async (id: string) => {
        cancelled.push(id);
      },
    };
    let flag: string | null = null;
    const state = {
      get: () => flag,
      set: (value: string) => {
        flag = value;
      },
    };

    // First onStart cancels only proactiveFire and replanProactive.
    expect(await cancelLegacyProactiveAlarms(host, state)).toBe(3);
    expect(cancelled).toEqual(["p1", "p2", "p3"]);
    expect(state.get()).toBe("1");
    expect(listCalls).toBe(1);

    // Remaining schedules are untouched: reminderFire, relayTurnFire, runMemoryJobs.
    const remaining = schedules.filter((s) => !cancelled.includes(s.id)).map((s) => s.callback);
    expect(remaining).toEqual(["reminderFire", "relayTurnFire", "runMemoryJobs"]);

    // Second onStart is a no-op and does not scan schedules again.
    expect(await cancelLegacyProactiveAlarms(host, state)).toBe(0);
    expect(listCalls).toBe(1);
  });
});
