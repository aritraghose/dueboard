import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Neon from "@alchemy.run/neon";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import AgentWorker, {
  Gateway,
  JobsDLQ,
  JobsQueue,
  MEMORY_METADATA,
  MEMORY_V2_METADATA,
  MemoryIndex,
  MemoryIndexV2,
} from "./src/AgentWorker.ts";
import ApiWorker from "./src/api.ts";
import { Hyperdrive, NeonDatabase } from "./src/database.ts";
import { JOBS_CONSUMER_SETTINGS } from "./src/jobs/dispatch.ts";
import { Api } from "./src/Stack.ts";

export default Api.make(
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Drizzle.providers(), Neon.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const { branch } = yield* NeonDatabase;
    const hd = yield* Hyperdrive;

    yield* ApiWorker;
    const memoryIndex = yield* MemoryIndex;
    for (const { id, propertyName, indexType } of MEMORY_METADATA) {
      yield* Cloudflare.Vectorize.MetadataIndex(id, { indexName: memoryIndex.indexName, propertyName, indexType });
    }
    const memoryIndexV2 = yield* MemoryIndexV2;
    for (const { id, propertyName, indexType } of MEMORY_V2_METADATA) {
      yield* Cloudflare.Vectorize.MetadataIndex(id, { indexName: memoryIndexV2.indexName, propertyName, indexType });
    }
    const agentWorker = yield* AgentWorker;
    const jobsQueue = yield* JobsQueue;
    const jobsDlq = yield* JobsDLQ;

    yield* Cloudflare.Queues.Consumer("JobsQueueConsumer", {
      queueId: jobsQueue.queueId,
      scriptName: agentWorker.workerName,
      deadLetterQueue: jobsDlq.queueName,
      settings: JOBS_CONSUMER_SETTINGS,
    });

    yield* Cloudflare.Queues.Consumer("JobsDLQConsumer", {
      queueId: jobsDlq.queueId,
      scriptName: agentWorker.workerName,
      settings: {
        batchSize: JOBS_CONSUMER_SETTINGS.batchSize,
        maxWaitTimeMs: JOBS_CONSUMER_SETTINGS.maxWaitTimeMs,
        maxConcurrency: 1,
      },
    });

    const gateway = yield* Gateway;

    return {
      branchId: branch.branchId,
      hyperdriveId: hd.hyperdriveId,
      aiGatewayId: gateway.gatewayId,
    };
  }),
);
