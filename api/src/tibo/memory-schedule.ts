/**
 * Keeps a Tibo's memory jobs on at most one pending alarm.
 *
 * Every trigger (a chat turn, a follow-up, a retry, the watchdog) asks for a
 * run at some time; only the earliest request survives, so triggers can no
 * longer start parallel chains. The watchdog exists only while a run is in
 * flight, and a run that finishes, even by failing, cancels it.
 */

export const MEMORY_JOB_CALLBACK = "runMemoryJobs";
export const MEMORY_JOB_WATCHDOG_S = 15 * 60;
export const MEMORY_JOB_RETRY_S = 10 * 60;

export interface MemoryJobPayload {
  readonly reason: string;
}

/** What to schedule after a run: a delay in seconds and a reason, or nothing. */
export type MemoryJobNext = { readonly delaySeconds: number; readonly reason: string } | null;

export interface PendingSchedule {
  readonly id: string;
  readonly callback: string;
  readonly payload: unknown;
  /** Unix seconds. */
  readonly time: number;
}

/** The slice of the Agent's schedule API the memory jobs need. */
export interface ScheduleHost {
  listSchedules(): Promise<readonly PendingSchedule[]>;
  schedule(at: Date, callback: typeof MEMORY_JOB_CALLBACK, payload: MemoryJobPayload): Promise<unknown>;
  cancelSchedule(id: string): Promise<unknown>;
}

const isWatchdog = (schedule: PendingSchedule) =>
  typeof schedule.payload === "object" &&
  schedule.payload !== null &&
  (schedule.payload as { reason?: unknown }).reason === "watchdog";

export class MemoryJobSchedule {
  #running = false;
  #owed = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: ScheduleHost,
    private readonly options: { readonly continueSeconds: number; readonly now?: () => number },
  ) {}

  get running() {
    return this.#running;
  }

  /** True when a trigger fired during the current run, so it should go again. */
  get owed() {
    return this.#owed;
  }

  /** Ask for a run after `delaySeconds`; an earlier pending run wins. */
  request(delaySeconds: number, reason: string) {
    return this.#serial(() => this.#request(delaySeconds, reason));
  }

  /** Drop every pending memory-job alarm but the earliest. */
  dedupe() {
    return this.#serial(async () => {
      await this.#pending();
    });
  }

  /**
   * Called when the alarm fires. Returns the run, to keep the Agent alive
   * while it works, or null when a run is already going (it then goes again).
   * The run is wrapped so awaiting `start` doesn't wait for it to finish.
   */
  async start(run: () => Promise<MemoryJobNext>): Promise<{ readonly finished: Promise<void> } | null> {
    if (this.#running) {
      this.#owed = true;
      // The trigger that just fired may have been the in-flight run's watchdog.
      await this.request(MEMORY_JOB_WATCHDOG_S, "watchdog");
      return null;
    }
    this.#running = true;
    try {
      await this.request(MEMORY_JOB_WATCHDOG_S, "watchdog");
    } catch (error) {
      this.#running = false;
      throw error;
    }
    return { finished: this.#finish(run) };
  }

  async #finish(run: () => Promise<MemoryJobNext>) {
    let next: MemoryJobNext;
    try {
      next = await run();
    } catch (error) {
      console.error("Tibo memory job failed", error);
      next = { delaySeconds: MEMORY_JOB_RETRY_S, reason: "retry" };
    }
    try {
      await this.#serial(async () => {
        for (const schedule of await this.#all()) {
          if (isWatchdog(schedule)) await this.host.cancelSchedule(schedule.id);
        }
        if (next) await this.#request(next.delaySeconds, next.reason);
      });
    } finally {
      const owed = this.#owed;
      this.#running = false;
      this.#owed = false;
      if (owed) await this.request(this.options.continueSeconds, "continue");
    }
  }

  async #request(delaySeconds: number, reason: string) {
    const at = (this.options.now?.() ?? Date.now()) + Math.max(delaySeconds, 0) * 1000;
    const earliest = await this.#pending();
    if (earliest && earliest.time * 1000 <= at) return;
    if (earliest) await this.host.cancelSchedule(earliest.id);
    await this.host.schedule(new Date(at), MEMORY_JOB_CALLBACK, { reason });
  }

  async #all() {
    return (await this.host.listSchedules()).filter((schedule) => schedule.callback === MEMORY_JOB_CALLBACK);
  }

  /** The earliest pending memory-job alarm, after cancelling the rest. */
  async #pending() {
    const [earliest, ...rest] = [...(await this.#all())].sort((a, b) => a.time - b.time);
    for (const schedule of rest) await this.host.cancelSchedule(schedule.id);
    return earliest;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }
}
