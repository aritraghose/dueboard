import { describe, expect, test } from "bun:test";
import {
  MEMORY_JOB_CALLBACK,
  MEMORY_JOB_RETRY_S,
  MEMORY_JOB_WATCHDOG_S,
  type MemoryJobNext,
  MemoryJobSchedule,
  type PendingSchedule,
  type ScheduleHost,
} from "./memory-schedule.ts";

const NOW = Date.parse("2026-12-16T10:00:00Z");

/** An in-memory stand-in for the Agent's schedule table. */
class FakeHost implements ScheduleHost {
  rows: PendingSchedule[] = [];
  #next = 0;

  async listSchedules() {
    return [...this.rows];
  }

  async schedule(at: Date, callback: string, payload: unknown) {
    const row = { id: `s${++this.#next}`, callback, payload, time: Math.floor(at.getTime() / 1000) };
    this.rows.push(row);
    return row;
  }

  async cancelSchedule(id: string) {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => row.id !== id);
    return this.rows.length < before;
  }

  memoryJobs() {
    return this.rows.filter((row) => row.callback === MEMORY_JOB_CALLBACK);
  }

  reasons() {
    return this.memoryJobs().map((row) => (row.payload as { reason: string }).reason);
  }
}

const setup = () => {
  const host = new FakeHost();
  const jobs = new MemoryJobSchedule(host, { continueSeconds: 5, now: () => NOW });
  return { host, jobs };
};

const at = (seconds: number) => Math.floor((NOW + seconds * 1000) / 1000);

describe("memory-job alarms", () => {
  test("a finished run leaves no watchdog behind", async () => {
    const { host, jobs } = setup();
    let seenDuringRun: string[] = [];
    const run = await jobs.start(async () => {
      seenDuringRun = host.reasons();
      return null;
    });
    await run?.finished;
    expect(seenDuringRun).toEqual(["watchdog"]);
    expect(host.memoryJobs()).toEqual([]);
    expect(jobs.running).toBe(false);
  });

  test("a finished run swaps the watchdog for its one follow-up", async () => {
    const { host, jobs } = setup();
    await (await jobs.start(async () => ({ delaySeconds: 12 * 3600, reason: "dayEnd" })))?.finished;
    expect(host.reasons()).toEqual(["dayEnd"]);
    expect(host.memoryJobs()[0]?.time).toBe(at(12 * 3600));
  });

  test("a failed run cancels the watchdog and schedules one retry", async () => {
    const { host, jobs } = setup();
    const original = console.error;
    console.error = () => {};
    try {
      await (
        await jobs.start(async () => {
          throw new Error("model down");
        })
      )?.finished;
    } finally {
      console.error = original;
    }
    expect(host.reasons()).toEqual(["retry"]);
    expect(host.memoryJobs()[0]?.time).toBe(at(MEMORY_JOB_RETRY_S));
  });

  test("repeated triggers leave only one pending memory-job schedule", async () => {
    const { host, jobs } = setup();
    await jobs.request(60, "turn");
    await jobs.request(60, "turn");
    await jobs.request(12 * 3600, "dayEnd");
    await jobs.request(300, "settle");
    await jobs.request(10 * 60, "retry");
    await Promise.all([jobs.request(30, "turn"), jobs.request(90, "turn"), jobs.request(5, "continue")]);
    expect(host.memoryJobs()).toHaveLength(1);
    expect(host.reasons()).toEqual(["continue"]);
    expect(host.memoryJobs()[0]?.time).toBe(at(5));
  });

  test("triggers during a run don't start a second chain", async () => {
    const { host, jobs } = setup();
    let release: (next: MemoryJobNext) => void = () => {};
    const run = await jobs.start(() => new Promise<MemoryJobNext>((resolve) => (release = resolve)));
    // Chat turns land while the run is busy, then one of them fires.
    await jobs.request(60, "turn");
    await jobs.request(60, "turn");
    expect(host.memoryJobs()).toHaveLength(1);
    host.rows = [];
    expect(await jobs.start(async () => null)).toBeNull();
    expect(host.reasons()).toEqual(["watchdog"]);
    release(null);
    await run?.finished;
    // The fired trigger was owed, so exactly one follow-up remains.
    expect(host.reasons()).toEqual(["continue"]);
  });

  test("dedupe keeps only the earliest of the stacked old alarms", async () => {
    const { host, jobs } = setup();
    for (let i = 0; i < 12; i++) {
      await host.schedule(new Date(NOW + (MEMORY_JOB_WATCHDOG_S - i * 60) * 1000), MEMORY_JOB_CALLBACK, {
        reason: "watchdog",
      });
    }
    await host.schedule(new Date(NOW + 3600_000), "proactiveFire", { reason: "watchdog" });
    await jobs.dedupe();
    expect(host.memoryJobs()).toHaveLength(1);
    expect(host.memoryJobs()[0]?.time).toBe(at(MEMORY_JOB_WATCHDOG_S - 11 * 60));
    expect(host.rows.filter((row) => row.callback === "proactiveFire")).toHaveLength(1);
  });
});
