import type { JobType } from "./types.ts";

export interface BgJobLog {
  readonly event: "bg.job";
  readonly jobId: string;
  readonly type: JobType | "unknown";
  readonly userId: string;
  readonly outcome: "done" | "skipped" | "more" | "retry" | "invalid" | "dlq";
  readonly attempt: number;
  readonly durationMs: number;
  readonly neon: boolean;
  readonly aiCalls: number;
  readonly lagMs: number;
  readonly reason?: string;
  readonly error?: string;
}

export interface BgSweepLog {
  readonly event: "bg.sweep";
  readonly neonWoke: boolean;
  readonly enqueued: number;
  readonly durationMs: number;
  readonly bucket?: string;
  readonly sessionsCompleted?: number;
  readonly askPruned?: number;
  readonly error?: string;
}

export interface BgDlqLog {
  readonly event: "bg.dlq";
  readonly jobId: string;
  readonly type: JobType | "unknown";
  readonly userId: string;
  readonly attempts: number;
  readonly idempotencyKey?: string;
  readonly error?: string;
}

export type BgLogEntry = BgJobLog | BgSweepLog | BgDlqLog;

export type BgLogSink = (level: "log" | "error", line: string) => void;

export const consoleLogSink: BgLogSink = (level, line) => {
  if (level === "error") console.error(line);
  else console.log(line);
};

export function emitBgLog(entry: BgLogEntry, sink: BgLogSink = consoleLogSink): void {
  const isError =
    entry.event === "bg.dlq" ||
    (entry.event === "bg.job" && (entry.outcome === "invalid" || entry.outcome === "dlq")) ||
    (entry.event === "bg.sweep" && Boolean(entry.error));
  sink(isError ? "error" : "log", JSON.stringify(entry));
}

export const logBgJob = (entry: Omit<BgJobLog, "event">, sink: BgLogSink = consoleLogSink): void =>
  emitBgLog({ event: "bg.job", ...entry }, sink);

export const logBgSweep = (entry: Omit<BgSweepLog, "event">, sink: BgLogSink = consoleLogSink): void =>
  emitBgLog({ event: "bg.sweep", ...entry }, sink);

export const logBgDlq = (entry: Omit<BgDlqLog, "event">, sink: BgLogSink = consoleLogSink): void =>
  emitBgLog({ event: "bg.dlq", ...entry }, sink);
