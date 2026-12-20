/// <reference types="@cloudflare/workers-types" />

import { DurableObject } from "cloudflare:workers";
import type { AgentEnv } from "../AgentWorker.ts";
import type { ClaimTickResult, ProactiveUserRegistration } from "./scheduler-rules.ts";
import { JobSchedulerStore, type SchedulerStatus } from "./scheduler-store.ts";
import type { JobType } from "./types.ts";

export const JOB_SCHEDULER_NAME = "global";

export class JobScheduler extends DurableObject<AgentEnv> {
  private readonly store: JobSchedulerStore;

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);
    this.store = new JobSchedulerStore(ctx.storage.sql);
    this.store.migrate();
  }

  claimTick(scheduledTimeMs: number): ClaimTickResult {
    return this.store.claimTick(scheduledTimeMs, Date.now());
  }

  releaseMaintenance(bucketKey: string): void {
    this.store.releaseMaintenance(bucketKey);
  }

  releaseProactive(bucketKey: string): void {
    this.store.releaseProactive(bucketKey);
  }

  registerProactiveUser(user: ProactiveUserRegistration): void {
    this.store.registerProactiveUser(user, Date.now());
  }

  unregisterProactiveUser(userId: string): void {
    this.store.unregisterProactiveUser(userId);
  }

  touchProactiveUser(userId: string, lastActiveAt: number): void {
    this.store.touchProactiveUser(userId, lastActiveAt, Date.now());
  }

  getProactiveUser(userId: string): ProactiveUserRegistration | null {
    return this.store.getProactiveUser(userId);
  }

  listProactiveUsers(): ProactiveUserRegistration[] {
    return this.store.listProactiveUsers();
  }

  getDailyCapCount(userId: string, jobType: JobType, day: string): number {
    return this.store.getDailyCapCount(userId, jobType, day);
  }

  incrementDailyCap(userId: string, jobType: JobType, day: string): void {
    this.store.incrementDailyCap(userId, jobType, day);
  }

  hasCompletedJob(idempotencyKey: string): boolean {
    return this.store.hasCompletedJob(idempotencyKey);
  }

  markJobCompleted(idempotencyKey: string, completedAtMs: number): void {
    this.store.markJobCompleted(idempotencyKey, completedAtMs);
  }

  getStatus(): SchedulerStatus {
    return this.store.getStatus();
  }
}
