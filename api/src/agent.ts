/// <reference types="@cloudflare/workers-types" />

import { getAgentByName, routeAgentRequest } from "agents";
import type { AgentEnv } from "./AgentWorker.ts";
import { AskAgentBase } from "./ask/AskAgent.ts";
import { askEnv } from "./ask-env.ts";
import { type TiboEventJson, tiboClient } from "./domain-client.ts";
import { dispatchJobBatch, handleDlqBatch } from "./jobs/dispatch.ts";
import { createJobRegistry } from "./jobs/registry.ts";
import { TiboAgent } from "./tibo/TiboAgent.ts";

const jobRegistry = createJobRegistry();

export { TiboAgent };

export class AskAgent extends AskAgentBase {
  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, askEnv(env));
  }
}

async function wipeDeletedThreads(env: AgentEnv) {
  const tibo = tiboClient(env.DOMAIN);
  const { userIds } = await tibo.pendingWipes();
  const done: string[] = [];
  for (const userId of userIds) {
    try {
      const agent = await getAgentByName(env.TiboAgent as DurableObjectNamespace<TiboAgent>, userId);
      await agent.wipe();
      done.push(userId);
    } catch (error) {
      console.error("Wiping a Tibo thread failed", userId, error);
    }
  }
  if (done.length > 0) await tibo.wipesDone(done);
}

async function deliverTiboEvents(env: AgentEnv) {
  const tibo = tiboClient(env.DOMAIN);
  const { events } = await tibo.pendingEvents();
  if (events.length === 0) return;
  const byUser = new Map<string, TiboEventJson[]>();
  for (const event of events) byUser.set(event.userId, [...(byUser.get(event.userId) ?? []), event]);
  const done: string[] = [];
  await Promise.all(
    [...byUser].map(async ([userId, userEvents]) => {
      try {
        const agent = await getAgentByName(env.TiboAgent as DurableObjectNamespace<TiboAgent>, userId);
        await agent.deliverEvents(userEvents);
        done.push(...userEvents.map((event) => event.id));
      } catch (error) {
        console.error("Delivering Tibo events failed", userId, error);
      }
    }),
  );
  if (done.length > 0) await tibo.eventsDone(done);
}

async function syncRelays(env: AgentEnv) {
  const { relays } = await env.DOMAIN.relaySweep();
  const agent = (userId: string) => getAgentByName(env.TiboAgent as DurableObjectNamespace<TiboAgent>, userId);
  await Promise.all(
    relays.flatMap((relay) =>
      [...(relay.recipientSynced ? [] : [relay.toUserId]), ...(relay.senderSynced ? [] : [relay.fromUserId])].map(
        async (userId) => {
          try {
            await (await agent(userId)).relaySync(relay.id);
          } catch (error) {
            console.error("Syncing a relay failed", relay.id, userId, error);
          }
        },
      ),
    ),
  );
}

export default {
  async fetch(request: Request, env: AgentEnv) {
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
  async scheduled(_controller: ScheduledController, env: AgentEnv, ctx: ExecutionContext) {
    ctx.waitUntil(deliverTiboEvents(env).catch((error: unknown) => console.error("Tibo event delivery failed", error)));
    ctx.waitUntil(syncRelays(env).catch((error: unknown) => console.error("Relay sync failed", error)));
    ctx.waitUntil(wipeDeletedThreads(env).catch((error: unknown) => console.error("Tibo wipe failed", error)));
  },
  async queue(batch: MessageBatch<unknown>, env: AgentEnv, _ctx: ExecutionContext) {
    if (batch.queue === env.JOBS_DLQ_NAME) {
      handleDlqBatch(batch);
      return;
    }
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
    });
  },
};
