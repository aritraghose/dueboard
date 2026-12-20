import { useAgent } from "agents/react";
import * as Reactivity from "effect/reactivity/Reactivity";
import { useEffect, useRef } from "react";
import { useAiUsage } from "@/hooks/use-ai-usage";
import { useRun } from "@/hooks/use-tasks";
import type { TiboStore } from "@/lib/tibo-store";

export function TiboConnection({ userId, store }: { userId: string; store: TiboStore }) {
  const socket = useRef<{ send: (data: string) => void } | null>(null);
  const agent = useAgent({
    agent: "TiboAgent",
    name: userId,
    onOpen: () => store.attach(socket.current),
    onClose: () => store.attach(null),
    onMessage: (event: MessageEvent) => store.receiveRaw(event.data),
  });
  socket.current = agent;

  useEffect(() => () => store.attach(null), [store]);

  const { usage, refresh } = useAiUsage();
  useEffect(() => {
    if (usage) store.syncUsage(usage.remaining, usage.limit);
  }, [store, usage]);
  useEffect(() => {
    store.onCharged(refresh);
    return () => store.onCharged(undefined);
  }, [store, refresh]);
  const run = useRun();
  useEffect(() => {
    store.onChanged((keys) => void run(Reactivity.invalidate([...keys])));
    return () => store.onChanged(undefined);
  }, [store, run]);
  return null;
}
