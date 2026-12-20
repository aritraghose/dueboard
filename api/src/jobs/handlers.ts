import type { TiboProactiveContext } from "../domain-client.ts";
import { createJobRegistry, type JobRegistry } from "./registry.ts";
import { proactiveRegistrationOf } from "./scheduler-rules.ts";
import type { JobHandler } from "./types.ts";

export const MAINTENANCE_DAILY_CAP = 1000;
export const PROACTIVE_CHECKIN_DAILY_CAP = 3;

export const tiboEventsHandler: JobHandler<"tibo.events"> = {
  type: "tibo.events",
  touchesNeon: true,
  maxPerUserPerDay: MAINTENANCE_DAILY_CAP,
  async run(job, ctx) {
    if (!ctx.domain) {
      return { status: "retry", error: "DomainWorker binding unavailable" };
    }
    const hasSettingsChange = job.payload.events.some((event) => event.kind === "settings_changed");
    let context: TiboProactiveContext | undefined;
    if (hasSettingsChange && ctx.scheduler) {
      context = await ctx.domain.tiboProactive(job.userId);
      const decision = proactiveRegistrationOf({
        userId: job.userId,
        timeZone: context.timeZone,
        settings: context.proactive,
        lastActiveAt: context.lastActiveAt,
        nowMs: ctx.now(),
      });
      if (decision.action === "register") {
        await ctx.scheduler.registerProactiveUser(decision.user);
      } else {
        await ctx.scheduler.unregisterProactiveUser(job.userId);
      }
    }
    const agent = await ctx.getTiboAgent(job.userId);
    await agent.deliverEvents(job.payload.events, context);
    await ctx.domain.tiboEventsDone(job.payload.events.map((event) => event.id));
    return { status: "done", metrics: { delivered: job.payload.events.length } };
  },
};

export const proactiveCheckInHandler: JobHandler<"proactive.checkin"> = {
  type: "proactive.checkin",
  touchesNeon: true,
  maxPerUserPerDay: PROACTIVE_CHECKIN_DAILY_CAP,
  async run(job, ctx) {
    const agent = await ctx.getTiboAgent(job.userId);
    const result = await agent.proactiveCheckIn(job.payload);
    if (result.status === "retry") {
      return { status: "retry", error: result.error };
    }
    if (result.status === "skipped") {
      return { status: "skipped", reason: result.reason };
    }
    return { status: "done", metrics: { aiCalls: result.aiCalls ?? 1 } };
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
  return createJobRegistry([tiboEventsHandler, proactiveCheckInHandler, relaySyncHandler, tiboWipeHandler]);
}
