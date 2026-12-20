import { createJobRegistry, type JobRegistry } from "./registry.ts";
import type { JobHandler } from "./types.ts";

export const MAINTENANCE_DAILY_CAP = 1000;

export const tiboEventsHandler: JobHandler<"tibo.events"> = {
  type: "tibo.events",
  touchesNeon: true,
  maxPerUserPerDay: MAINTENANCE_DAILY_CAP,
  async run(job, ctx) {
    if (!ctx.domain) {
      return { status: "retry", error: "DomainWorker binding unavailable" };
    }
    const agent = await ctx.getTiboAgent(job.userId);
    await agent.deliverEvents(job.payload.events);
    await ctx.domain.tiboEventsDone(job.payload.events.map((event) => event.id));
    return { status: "done", metrics: { delivered: job.payload.events.length } };
  },
};

export const relaySyncHandler: JobHandler<"relay.sync"> = {
  type: "relay.sync",
  touchesNeon: true,
  maxPerUserPerDay: MAINTENANCE_DAILY_CAP,
  async run(job, ctx) {
    const agent = await ctx.getTiboAgent(job.payload.userId);
    const result = await agent.relaySync(job.payload.relayId);
    if (!result.ok) {
      return { status: "skipped", reason: "relay_not_found" };
    }
    return { status: "done" };
  },
};

export const tiboWipeHandler: JobHandler<"tibo.wipe"> = {
  type: "tibo.wipe",
  touchesNeon: true,
  maxPerUserPerDay: MAINTENANCE_DAILY_CAP,
  async run(job, ctx) {
    if (!ctx.domain) {
      return { status: "retry", error: "DomainWorker binding unavailable" };
    }
    const agent = await ctx.getTiboAgent(job.payload.userId);
    await agent.wipe();
    await ctx.domain.wipesDone([job.payload.userId]);
    return { status: "done" };
  },
};

export function createDefaultJobRegistry(): JobRegistry {
  return createJobRegistry([tiboEventsHandler, relaySyncHandler, tiboWipeHandler]);
}
