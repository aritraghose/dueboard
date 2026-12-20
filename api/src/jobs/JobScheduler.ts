/// <reference types="@cloudflare/workers-types" />

import { DurableObject } from "cloudflare:workers";
import type { AgentEnv } from "../AgentWorker.ts";
import type { TickPlan } from "./scheduler-rules.ts";
import { JobSchedulerStore, type SchedulerStatus } from "./scheduler-store.ts";

export const JOB_SCHEDULER_NAME = "global";

export class JobScheduler extends DurableObject<AgentEnv> {
  private readonly store: JobSchedulerStore;

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);
    this.store = new JobSchedulerStore(ctx.storage.sql);
    this.store.migrate();
  }

  claimTick(scheduledTimeMs: number): TickPlan {
    return this.store.claimTick(scheduledTimeMs, Date.now());
  }

  releaseMaintenance(bucketKey: string): void {
    this.store.releaseMaintenance(bucketKey);
  }

  getStatus(): SchedulerStatus {
    return this.store.getStatus();
  }
}
