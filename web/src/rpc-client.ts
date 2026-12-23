import { ApiRpcs } from "@dueboard/api/rpc";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as AtomRpc from "effect/reactivity/AtomRpc";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { isDemo } from "./lib/demo.ts";

const browserProtocol = RpcClient.layerProtocolHttp({ url: "/rpc" }).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(RpcSerialization.layerJson),
);

/**
 * Queries run in the browser only. During server rendering the protocol never becomes ready, so every query
 * stays in its loading state and the server's HTML matches the browser's first render.
 */
const serverProtocol: typeof browserProtocol = Layer.effect(RpcClient.Protocol, Effect.never);

/** On `/demo`, every call is answered in the browser from sample data and nothing reaches the server. */
const demoClient =
  typeof window !== "undefined" && isDemo()
    ? Effect.promise(() => import("./demo/client.ts")).pipe(Effect.flatMap((module) => module.makeDemoClient))
    : undefined;

export class ApiClient extends AtomRpc.Service<ApiClient>()("ApiClient", {
  group: ApiRpcs,
  protocol: typeof window === "undefined" ? serverProtocol : browserProtocol,
  makeEffect: demoClient,
}) {}
