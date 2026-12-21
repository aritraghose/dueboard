import type { DomainBinding } from "../domain-client.ts";
import type { MemoryPipelineEnv } from "../tibo/memory-pipeline.ts";
import { type BgLogSink, consoleLogSink, logBgDlq, logBgJob } from "./log.ts";
import type { JobRegistry } from "./registry.ts";
import type { ProactiveSchedulerRpc } from "./scheduler-rules.ts";
import {
  createJobEnvelope,
  JOB_TYPES,
  type JobEnqueueOptions,
  type JobEnvelope,
  type JobOutcome,
  type JobPayloads,
  type JobRuntime,
  type JobType,
  parseJobEnvelope,
  parseJobPayload,
  type TiboJobTarget,
} from "./types.ts";

export const RETRY_BACKOFF_SECONDS = [60, 300, 1200] as const;
export const MAX_JOB_RETRIES = 5;
export const MAX_QUEUE_DELAY_SECONDS = 86_400; // Cloudflare Queues 24h ceiling

export const JOBS_CONSUMER_SETTINGS = {
  batchSize: 15,
  maxWaitTimeMs: 5000,
  maxConcurrency: 8,
  maxRetries: MAX_JOB_RETRIES,
} as const;

export interface QueueMessageLike<Body = unknown> {
  readonly id: string;
  readonly body: Body;
  readonly attempts: number;
  readonly timestamp?: Date;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike<Body = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike<Body>[];
}

export interface DailyCapStore {
  count(userId: string, type: JobType, day: string): number | Promise<number>;
  increment(userId: string, type: JobType, day: string): void | Promise<void>;
}

export interface IdempotencyStore {
  has(idempotencyKey: string): boolean | Promise<boolean>;
  markDone(idempotencyKey: string, nowMs: number): void | Promise<void>;
}

export function createMemoryDailyCapStore(): DailyCapStore {
  const counts = new Map<string, number>();
  const keyOf = (userId: string, type: JobType, day: string) => `${day}:${type}:${userId}`;
  return {
    count: (userId, type, day) => counts.get(keyOf(userId, type, day)) ?? 0,
    increment: (userId, type, day) => {
      const k = keyOf(userId, type, day);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    },
  };
}

export function createMemoryIdempotencyStore(): IdempotencyStore {
  const seen = new Set<string>();
  return {
    has: (key) => seen.has(key),
    markDone: (key) => {
      seen.add(key);
    },
  };
}

export function retryDelayForAttempt(attempt: number, overrideSeconds?: number): number {
  if (overrideSeconds !== undefined && Number.isFinite(overrideSeconds)) {
    return Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(0, Math.ceil(overrideSeconds)));
  }
  const index = Math.min(Math.max(Math.floor(attempt) - 1, 0), RETRY_BACKOFF_SECONDS.length - 1);
  return RETRY_BACKOFF_SECONDS[index]!;
}

export function utcDayOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function interleaveByUser<T>(items: readonly T[], userIdOf: (item: T) => string): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const userId = userIdOf(item);
    const list = buckets.get(userId);
    if (list) list.push(item);
    else buckets.set(userId, [item]);
  }
  const result: T[] = [];
  const queues = [...buckets.values()];
  let depth = 0;
  let remaining = items.length;
  while (remaining > 0) {
    for (const queue of queues) {
      if (depth < queue.length) {
        result.push(queue[depth]!);
        remaining--;
      }
    }
    depth++;
  }
  return result;
}

export interface DispatchOptions {
  readonly registry: JobRegistry;
  readonly enqueue: <T extends JobType>(job: JobEnvelope<T>, options?: JobEnqueueOptions) => Promise<void>;
  readonly getTiboAgent: (userId: string) => Promise<TiboJobTarget>;
  readonly domain?: DomainBinding;
  readonly scheduler?: ProactiveSchedulerRpc;
  readonly memoryEnv?: MemoryPipelineEnv;
  readonly maxRetries?: number;
  readonly capStore?: DailyCapStore;
  readonly idempotencyStore?: IdempotencyStore;
  readonly now?: () => number;
  readonly logSink?: BgLogSink;
}

export interface DispatchedItemResult {
  readonly messageId: string;
  readonly jobId: string;
  readonly type: JobType | "unknown";
  readonly userId: string;
  readonly action: "ack" | "retry" | "dlq";
  readonly outcome: "done" | "skipped" | "more" | "retry" | "invalid" | "dlq";
  readonly delaySeconds?: number;
}

export interface DispatchBatchResult {
  readonly results: readonly DispatchedItemResult[];
}

export async function dispatchJobBatch(
  batch: QueueBatchLike<unknown>,
  options: DispatchOptions,
): Promise<DispatchBatchResult> {
  const now = options.now ?? (() => Date.now());
  const maxRetries = options.maxRetries ?? MAX_JOB_RETRIES;
  const sink = options.logSink ?? consoleLogSink;
  const batchSeenKeys = new Set<string>();
  const results: DispatchedItemResult[] = [];

  interface ValidEntry {
    readonly message: QueueMessageLike<unknown>;
    readonly job: JobEnvelope;
  }

  const valid: ValidEntry[] = [];

  for (const message of batch.messages) {
    const startedAt = now();
    const parsed = parseJobEnvelope(message.body);
    if (!parsed.ok) {
      const meta = extractRawMeta(message.body, message.id);
      message.ack();
      logBgJob(
        {
          jobId: meta.jobId,
          type: meta.type,
          userId: meta.userId,
          outcome: "invalid",
          attempt: message.attempts,
          durationMs: Math.max(0, now() - startedAt),
          neon: false,
          aiCalls: 0,
          lagMs: 0,
          error: parsed.error,
        },
        sink,
      );
      results.push({
        messageId: message.id,
        jobId: meta.jobId,
        type: meta.type,
        userId: meta.userId,
        action: "ack",
        outcome: "invalid",
      });
      continue;
    }
    valid.push({ message, job: parsed.job });
  }

  const ordered = interleaveByUser(valid, (entry) => entry.job.userId);

  for (const { message, job } of ordered) {
    const startedAt = now();
    const lagMs = Math.max(0, startedAt - job.enqueuedAt);
    const handler = options.registry.get(job.type);

    if (!handler) {
      message.ack();
      logBgJob(
        {
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          outcome: "skipped",
          attempt: message.attempts,
          durationMs: Math.max(0, now() - startedAt),
          neon: false,
          aiCalls: 0,
          lagMs,
          reason: "unregistered_handler",
        },
        sink,
      );
      results.push({
        messageId: message.id,
        jobId: job.id,
        type: job.type,
        userId: job.userId,
        action: "ack",
        outcome: "skipped",
      });
      continue;
    }

    const alreadyDone =
      batchSeenKeys.has(job.idempotencyKey) ||
      (options.idempotencyStore ? await options.idempotencyStore.has(job.idempotencyKey) : false);
    if (alreadyDone) {
      message.ack();
      logBgJob(
        {
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          outcome: "skipped",
          attempt: message.attempts,
          durationMs: Math.max(0, now() - startedAt),
          neon: false,
          aiCalls: 0,
          lagMs,
          reason: "duplicate",
        },
        sink,
      );
      results.push({
        messageId: message.id,
        jobId: job.id,
        type: job.type,
        userId: job.userId,
        action: "ack",
        outcome: "skipped",
      });
      continue;
    }

    const day = utcDayOf(startedAt);
    if (options.capStore && Number.isFinite(handler.maxPerUserPerDay) && handler.maxPerUserPerDay > 0) {
      const used = await options.capStore.count(job.userId, job.type, day);
      if (used >= handler.maxPerUserPerDay) {
        message.ack();
        logBgJob(
          {
            jobId: job.id,
            type: job.type,
            userId: job.userId,
            outcome: "skipped",
            attempt: message.attempts,
            durationMs: Math.max(0, now() - startedAt),
            neon: false,
            aiCalls: 0,
            lagMs,
            reason: "daily_cap",
          },
          sink,
        );
        results.push({
          messageId: message.id,
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          action: "ack",
          outcome: "skipped",
        });
        continue;
      }
    }

    const runtime: JobRuntime = {
      now,
      attempt: message.attempts,
      enqueue: options.enqueue,
      getTiboAgent: options.getTiboAgent,
      // Enforce touchesNeon at runtime: non-Neon handlers never receive the DomainWorker binding.
      ...(handler.touchesNeon && options.domain ? { domain: options.domain } : {}),
      ...(options.scheduler ? { scheduler: options.scheduler } : {}),
      ...(options.memoryEnv ? { memoryEnv: options.memoryEnv } : {}),
    };

    let outcome: JobOutcome;
    try {
      outcome = await handler.run(job, runtime);
    } catch (error) {
      outcome = { status: "retry", error: errorMessage(error) };
    }

    if (outcome.status === "more") {
      try {
        const nextPayloadRaw = outcome.nextPayload === undefined ? job.payload : outcome.nextPayload;
        const validatedNext = parseJobPayload(job.type, nextPayloadRaw);
        if (!validatedNext.ok) {
          throw new Error(`Invalid nextPayload for ${job.type}: ${validatedNext.error}`);
        }
        const nextId = crypto.randomUUID();
        const nextJob = createJobEnvelope({
          id: nextId,
          type: job.type,
          userId: job.userId,
          payload: validatedNext.payload as JobPayloads[typeof job.type],
          idempotencyKey: `${job.idempotencyKey}:next:${nextId}`.slice(0, 256),
          enqueuedAt: now(),
        });
        await options.enqueue(nextJob, {
          delaySeconds: Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(0, Math.ceil(outcome.delaySeconds))),
        });
        batchSeenKeys.add(job.idempotencyKey);
        if (options.idempotencyStore) await options.idempotencyStore.markDone(job.idempotencyKey, now());
        if (options.capStore) await options.capStore.increment(job.userId, job.type, day);
        message.ack();
        logBgJob(
          {
            jobId: job.id,
            type: job.type,
            userId: job.userId,
            outcome: "more",
            attempt: message.attempts,
            durationMs: Math.max(0, now() - startedAt),
            neon: handler.touchesNeon,
            aiCalls: outcome.metrics?.aiCalls ?? 0,
            lagMs,
          },
          sink,
        );
        results.push({
          messageId: message.id,
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          action: "ack",
          outcome: "more",
        });
        continue;
      } catch (error) {
        outcome = { status: "retry", error: errorMessage(error) };
      }
    }

    if (outcome.status === "done" || outcome.status === "skipped") {
      batchSeenKeys.add(job.idempotencyKey);
      if (options.idempotencyStore) await options.idempotencyStore.markDone(job.idempotencyKey, now());
      if (outcome.status === "done" && options.capStore) {
        await options.capStore.increment(job.userId, job.type, day);
      }
      message.ack();
      logBgJob(
        {
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          outcome: outcome.status,
          attempt: message.attempts,
          durationMs: Math.max(0, now() - startedAt),
          neon: handler.touchesNeon,
          aiCalls: outcome.metrics?.aiCalls ?? 0,
          lagMs,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        },
        sink,
      );
      results.push({
        messageId: message.id,
        jobId: job.id,
        type: job.type,
        userId: job.userId,
        action: "ack",
        outcome: outcome.status,
      });
      continue;
    }

    // Transient failure: retry with backoff up to maxRetries; once exhausted, call retry()
    // with no delay so Cloudflare Queues routes immediately to the configured deadLetterQueue.
    const retryError = outcome.status === "retry" ? outcome.error : "Unexpected job outcome";
    const retryOverride = outcome.status === "retry" ? outcome.delaySeconds : undefined;
    if (message.attempts > maxRetries) {
      message.retry();
      logBgJob(
        {
          jobId: job.id,
          type: job.type,
          userId: job.userId,
          outcome: "dlq",
          attempt: message.attempts,
          durationMs: Math.max(0, now() - startedAt),
          neon: handler.touchesNeon,
          aiCalls: 0,
          lagMs,
          error: retryError,
        },
        sink,
      );
      results.push({
        messageId: message.id,
        jobId: job.id,
        type: job.type,
        userId: job.userId,
        action: "dlq",
        outcome: "dlq",
      });
      continue;
    }

    const delaySeconds = retryDelayForAttempt(message.attempts, retryOverride);
    message.retry({ delaySeconds });
    logBgJob(
      {
        jobId: job.id,
        type: job.type,
        userId: job.userId,
        outcome: "retry",
        attempt: message.attempts,
        durationMs: Math.max(0, now() - startedAt),
        neon: handler.touchesNeon,
        aiCalls: 0,
        lagMs,
        error: retryError,
      },
      sink,
    );
    results.push({
      messageId: message.id,
      jobId: job.id,
      type: job.type,
      userId: job.userId,
      action: "retry",
      outcome: "retry",
      delaySeconds,
    });
  }

  return { results };
}

export function handleDlqBatch(batch: QueueBatchLike<unknown>, sink: BgLogSink = consoleLogSink): number {
  for (const message of batch.messages) {
    const meta = extractRawMeta(message.body, message.id);
    logBgDlq(
      {
        jobId: meta.jobId,
        type: meta.type,
        userId: meta.userId,
        attempts: message.attempts,
        ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}),
        error: "dead_lettered",
      },
      sink,
    );
    message.ack();
  }
  return batch.messages.length;
}

const KNOWN_TYPES = new Set<string>(JOB_TYPES);

function extractRawMeta(
  body: unknown,
  fallbackId: string,
): { jobId: string; type: JobType | "unknown"; userId: string; idempotencyKey?: string } {
  if (typeof body !== "object" || body === null) {
    return { jobId: fallbackId, type: "unknown", userId: "unknown" };
  }
  const obj = body as Record<string, unknown>;
  const jobId = typeof obj.id === "string" && obj.id.length > 0 ? obj.id : fallbackId;
  const type = typeof obj.type === "string" && KNOWN_TYPES.has(obj.type) ? (obj.type as JobType) : "unknown";
  const userId = typeof obj.userId === "string" && obj.userId.length > 0 ? obj.userId : "unknown";
  const idempotencyKey =
    typeof obj.idempotencyKey === "string" && obj.idempotencyKey.length > 0 ? obj.idempotencyKey : undefined;
  return { jobId, type, userId, ...(idempotencyKey ? { idempotencyKey } : {}) };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
