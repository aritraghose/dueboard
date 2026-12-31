import * as Reactivity from "effect/reactivity/Reactivity";
import { useEffect } from "react";
import { useRun } from "@/hooks/use-tasks";
import type { TiboStore } from "@/lib/tibo-store";
import { connectDemoTibo } from "./tibo.ts";

/** Stands in for `TiboConnection`: the same store and messages, with no socket behind them. */
export function DemoTiboConnection({ store }: { store: TiboStore }) {
  const run = useRun();
  useEffect(() => {
    store.onChanged((keys) => void run(Reactivity.invalidate([...keys])));
    const agent = connectDemoTibo((frame) => store.receiveRaw(JSON.stringify(frame)));
    store.attach({
      send: (data) => {
        if (typeof data === "string") agent.send(data);
      },
    });
    return () => {
      agent.close();
      store.attach(null);
      store.onChanged(undefined);
    };
  }, [store, run]);
  return null;
}
