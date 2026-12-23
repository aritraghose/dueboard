import type { ApiRpcs } from "@dueboard/api/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import type { RpcClient, RpcClientError, RpcGroup } from "effect/rpc";
import { answer, type DemoTag } from "./backend.ts";

type Client = RpcClient.RpcClient.Flat<RpcGroup.Rpcs<typeof ApiRpcs>, RpcClientError.RpcClientError>;

let refresh: ((keys: readonly string[]) => void) | undefined;

/** Reloads what the app shows for these keys, as a poll or a socket message would. */
export const refreshDemo = (keys: readonly string[]) => refresh?.(keys);

export const makeDemoClient = Effect.gen(function* () {
  const reactivity = Option.getOrUndefined(yield* Effect.serviceOption(Reactivity.Reactivity));
  refresh = (keys) => reactivity?.invalidateUnsafe([...keys]);
  return ((tag: DemoTag, payload: unknown) =>
    Effect.try({ try: () => answer(tag, payload), catch: (error) => error })) as unknown as Client;
});
