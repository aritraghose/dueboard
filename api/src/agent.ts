/// <reference types="@cloudflare/workers-types" />

import { getAgentByName, routeAgentRequest } from "agents";
import type { AgentEnv } from "./AgentWorker.ts";
import { AskAgentBase } from "./ask/AskAgent.ts";
import { askEnv } from "./ask-env.ts";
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
    const { capStore, idempotencyStore } = createSchedulerDispatchStores(getJobScheduler(env));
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
      capStore,
      idempotencyStore,
    });
  },
};
