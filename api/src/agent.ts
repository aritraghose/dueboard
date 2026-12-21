/// <reference types="@cloudflare/workers-types" />

import { getAgentByName, routeAgentRequest } from "agents";
import type { AgentEnv } from "./AgentWorker.ts";
import { AskAgentBase } from "./ask/AskAgent.ts";
import { askEnv } from "./ask-env.ts";
import { runDecisionImageProbe, runEmbedProbe } from "./dev-probes.ts";
import { dispatchJobBatch, handleDlqBatch } from "./jobs/dispatch.ts";
import { createDefaultJobRegistry } from "./jobs/handlers.ts";
import { JOB_SCHEDULER_NAME, JobScheduler } from "./jobs/JobScheduler.ts";
import { createSchedulerDispatchStores } from "./jobs/scheduler-store.ts";
import { runScheduledSweep } from "./jobs/sweep.ts";
import type { JobEnvelope } from "./jobs/types.ts";
import { TiboAgent } from "./tibo/TiboAgent.ts";

export { JobScheduler, TiboAgent };

export class AskAgent extends AskAgentBase {
  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, askEnv(env));
  }
}

const jobRegistry = createDefaultJobRegistry();
const QUEUE_SEND_BATCH_MAX = 100;

async function enqueueBatch(queue: Queue<unknown>, jobs: readonly JobEnvelope[]) {
  for (let i = 0; i < jobs.length; i += QUEUE_SEND_BATCH_MAX) {
    const slice = jobs.slice(i, i + QUEUE_SEND_BATCH_MAX);
    await queue.sendBatch(slice.map((body) => ({ body })));
  }
}

function getJobScheduler(env: AgentEnv): DurableObjectStub<JobScheduler> {
  const schedulerNs = env.JobScheduler as DurableObjectNamespace<JobScheduler>;
  return schedulerNs.get(schedulerNs.idFromName(JOB_SCHEDULER_NAME));
}

export default {
  async fetch(request: Request, env: AgentEnv) {
    if (env.TIBO_DEV === "true") {
      const devResponse = await handleDevRoute(request, env);
      if (devResponse) return devResponse;
    }
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
  async scheduled(controller: ScheduledController, env: AgentEnv, ctx: ExecutionContext) {
    const scheduler = getJobScheduler(env);
    ctx.waitUntil(
      runScheduledSweep(controller.scheduledTime, {
        scheduler,
        domain: env.DOMAIN,
        enqueueBatch: (jobs) => enqueueBatch(env.JOBS_QUEUE, jobs),
      }).catch((error: unknown) => console.error("Scheduled maintenance sweep failed", error)),
    );
  },
  async queue(batch: MessageBatch<unknown>, env: AgentEnv, _ctx: ExecutionContext) {
    if (batch.queue === env.JOBS_DLQ_NAME) {
      handleDlqBatch(batch);
      return;
    }
    const scheduler = getJobScheduler(env);
    const { capStore, idempotencyStore } = createSchedulerDispatchStores(scheduler);
    await dispatchJobBatch(batch, {
      registry: jobRegistry,
      enqueue: async (job, options) => {
        await env.JOBS_QUEUE.send(
          job,
          options?.delaySeconds !== undefined ? { delaySeconds: options.delaySeconds } : undefined,
        );
      },
      getTiboAgent: (userId) => getAgentByName(env.TiboAgent as DurableObjectNamespace<TiboAgent>, userId),
      domain: env.DOMAIN,
      scheduler,
      memoryEnv: {
        AI: env.AI,
        AI_GATEWAY_ID: env.AI_GATEWAY_ID,
        MEMORY: env.MEMORY,
        TIBO_FILES: env.TIBO_FILES,
        dev: env.TIBO_DEV === "true",
      },
      capStore,
      idempotencyStore,
    });
  },
};

async function handleDevRoute(request: Request, env: AgentEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/dev/scheduler" && request.method === "GET") {
    const scheduler = getJobScheduler(env);
    const [status, users, memoryUsers] = await Promise.all([
      scheduler.getStatus(),
      scheduler.listProactiveUsers(),
      scheduler.listMemoryUsers(),
    ]);
    return Response.json({ status, users, memoryUsers });
  }
  if (url.pathname === "/dev/sweep" && request.method === "POST") {
    const rawAt = url.searchParams.get("at");
    const scheduledTimeMs = rawAt ? (/^\d+$/.test(rawAt) ? Number(rawAt) : Date.parse(rawAt)) : Date.now();
    if (!Number.isFinite(scheduledTimeMs)) {
      return Response.json({ error: "at must be an ISO timestamp or epoch milliseconds" }, { status: 400 });
    }
    const scheduler = getJobScheduler(env);
    const result = await runScheduledSweep(scheduledTimeMs, {
      scheduler,
      domain: env.DOMAIN,
      enqueueBatch: (jobs) => enqueueBatch(env.JOBS_QUEUE, jobs),
    });
    return Response.json(result);
  }
  if (url.pathname === "/dev/embed-probe" && request.method === "POST") {
    return runEmbedProbe(env);
  }
  if (url.pathname === "/dev/decision-image-probe" && request.method === "POST") {
    return runDecisionImageProbe(env);
  }
  return null;
}
