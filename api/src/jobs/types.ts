import { z } from "zod";
import { TIBO_EVENT_KIND } from "../domain/tibo/tibo-constants.ts";
import type { DomainBinding, TiboEventJson, TiboProactiveContext } from "../domain-client.ts";
import type { MemoryAgentRpc, MemoryPipelineEnv } from "../tibo/memory-pipeline.ts";
import type { ProactiveSchedulerRpc } from "./scheduler-rules.ts";

export const JOB_TYPES = [
  "memory.run",
  "memory.migrate",
  "proactive.checkin",
  "glance.refresh",
  "tibo.events",
  "tibo.wipe",
  "relay.sync",
] as const;

export type JobType = (typeof JOB_TYPES)[number];

const NonEmptyId = z.string().min(1).max(128);
const IsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const TiboEventSchema = z
  .object({
    id: NonEmptyId,
    userId: NonEmptyId,
    kind: z.enum(TIBO_EVENT_KIND),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.string().min(1).max(64),
  })
  .strict();

export const JOB_PAYLOAD_SCHEMAS = {
  "memory.run": z
    .object({
      trigger: z.enum(["turn", "idle", "daily", "continue", "forget", "manual"]).optional(),
      scrubDays: z.array(IsoDay).max(20).optional(),
      forgottenText: z.string().min(1).max(400).optional(),
    })
    .strict(),
  "memory.migrate": z
    .object({
      targetModel: z.string().min(1).max(128),
      cursor: z.string().max(128).optional(),
    })
    .strict(),
  "proactive.checkin": z
    .object({
      kind: z.enum(["morning_plan", "deadline_nudge", "habit_check"]),
      day: IsoDay,
      at: z.number().int().positive(),
    })
    .strict(),
  "glance.refresh": z
    .object({
      window: z.string().min(1).max(64),
    })
    .strict(),
  "tibo.events": z
    .object({
      events: z.array(TiboEventSchema).min(1).max(200),
    })
    .strict(),
  "tibo.wipe": z
    .object({
      userId: NonEmptyId,
    })
    .strict(),
  "relay.sync": z
    .object({
      relayId: NonEmptyId,
      userId: NonEmptyId,
    })
    .strict(),
} as const;

export type JobPayloads = {
  [K in JobType]: z.infer<(typeof JOB_PAYLOAD_SCHEMAS)[K]>;
};

export interface JobEnvelope<T extends JobType = JobType> {
  readonly id: string;
  readonly type: T;
  readonly userId: string; // fairness key ("system" for global)
  readonly payload: JobPayloads[T]; // schema-validated on enqueue + consume
  readonly idempotencyKey: string;
  readonly enqueuedAt: number;
}

export type JobOutcome =
  | { readonly status: "done" | "skipped"; readonly reason?: string; readonly metrics?: Record<string, number> }
  | {
      readonly status: "more";
      readonly delaySeconds: number;
      readonly nextPayload?: unknown;
      readonly metrics?: Record<string, number>;
    }
  | { readonly status: "retry"; readonly delaySeconds?: number; readonly error: string };

export interface JobEnqueueOptions {
  readonly delaySeconds?: number;
}

export type ProactiveCheckInJobResult =
  | { readonly status: "done"; readonly aiCalls?: number }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "retry"; readonly error: string };

export interface TiboJobTarget extends Partial<MemoryAgentRpc> {
  deliverEvents(events: readonly TiboEventJson[], context?: TiboProactiveContext): Promise<{ readonly ok: true }>;
  relaySync(relayId: string): Promise<{ readonly ok: boolean }>;
  wipe(): Promise<unknown>;
  proactiveCheckIn(input: JobPayloads["proactive.checkin"]): Promise<ProactiveCheckInJobResult>;
}

export interface JobRuntime {
  readonly now: () => number;
  readonly attempt: number;
  readonly enqueue: <T extends JobType>(job: JobEnvelope<T>, options?: JobEnqueueOptions) => Promise<void>;
  readonly getTiboAgent: (userId: string) => Promise<TiboJobTarget>;
  readonly domain?: DomainBinding;
  readonly scheduler?: ProactiveSchedulerRpc;
  readonly memoryEnv?: MemoryPipelineEnv;
}

export interface JobHandler<T extends JobType = JobType> {
  readonly type: T;
  readonly touchesNeon: boolean; // enforces Neon wake rules in tests
  readonly maxPerUserPerDay: number;
  readonly run: (job: JobEnvelope<T>, ctx: JobRuntime) => Promise<JobOutcome>;
}

export type AnyJobHandler = { [K in JobType]: JobHandler<K> }[JobType];

const EnvelopeBaseSchema = z
  .object({
    id: NonEmptyId,
    type: z.enum(JOB_TYPES),
    userId: NonEmptyId,
    payload: z.unknown(),
    idempotencyKey: z.string().min(1).max(256),
    enqueuedAt: z.number().int().nonnegative(),
  })
  .strict();

export type EnvelopeParseResult<T extends JobType = JobType> =
  | { readonly ok: true; readonly job: JobEnvelope<T> }
  | { readonly ok: false; readonly error: string };

export function parseJobPayload<T extends JobType>(
  type: T,
  payload: unknown,
): { readonly ok: true; readonly payload: JobPayloads[T] } | { readonly ok: false; readonly error: string } {
  const result = JOB_PAYLOAD_SCHEMAS[type].safeParse(payload);
  if (!result.success) {
    return { ok: false, error: formatZodError(result.error) };
  }
  return { ok: true, payload: result.data as JobPayloads[T] };
}

export function parseJobEnvelope(raw: unknown): EnvelopeParseResult {
  const base = EnvelopeBaseSchema.safeParse(raw);
  if (!base.success) {
    return { ok: false, error: formatZodError(base.error) };
  }
  const parsedPayload = parseJobPayload(base.data.type, base.data.payload);
  if (!parsedPayload.ok) {
    return { ok: false, error: `Invalid payload for ${base.data.type}: ${parsedPayload.error}` };
  }
  return {
    ok: true,
    job: {
      id: base.data.id,
      type: base.data.type,
      userId: base.data.userId,
      payload: parsedPayload.payload,
      idempotencyKey: base.data.idempotencyKey,
      enqueuedAt: base.data.enqueuedAt,
    },
  };
}

export interface CreateJobInput<T extends JobType> {
  readonly id?: string;
  readonly type: T;
  readonly userId: string;
  readonly payload: JobPayloads[T];
  readonly idempotencyKey: string;
  readonly enqueuedAt?: number;
}

export function createJobEnvelope<T extends JobType>(input: CreateJobInput<T>): JobEnvelope<T> {
  const candidate = {
    id: input.id ?? crypto.randomUUID(),
    type: input.type,
    userId: input.userId,
    payload: input.payload,
    idempotencyKey: input.idempotencyKey,
    enqueuedAt: input.enqueuedAt ?? Date.now(),
  };
  const parsed = parseJobEnvelope(candidate);
  if (!parsed.ok) {
    throw new Error(`Invalid job envelope (${input.type}): ${parsed.error}`);
  }
  return parsed.job as JobEnvelope<T>;
}

function formatZodError(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
}
