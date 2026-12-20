import type { AnyJobHandler, JobHandler, JobType } from "./types.ts";

export interface JobRegistry {
  register<T extends JobType>(handler: JobHandler<T>): JobRegistry;
  get<T extends JobType>(type: T): JobHandler<T> | undefined;
  has(type: JobType): boolean;
  list(): readonly AnyJobHandler[];
}

export function createJobRegistry(initial: readonly AnyJobHandler[] = []): JobRegistry {
  const handlers = new Map<JobType, AnyJobHandler>();

  const registry: JobRegistry = {
    register<T extends JobType>(handler: JobHandler<T>) {
      if (handlers.has(handler.type)) {
        throw new Error(`Duplicate job handler registration for "${handler.type}"`);
      }
      handlers.set(handler.type, handler as unknown as AnyJobHandler);
      return registry;
    },
    get<T extends JobType>(type: T) {
      return handlers.get(type) as JobHandler<T> | undefined;
    },
    has(type: JobType) {
      return handlers.has(type);
    },
    list() {
      return [...handlers.values()];
    },
  };

  for (const handler of initial) {
    registry.register(handler as JobHandler<JobType>);
  }

  return registry;
}
