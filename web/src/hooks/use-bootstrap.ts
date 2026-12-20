import type { Settings } from "@dueboard/api/rpc";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { ApiClient } from "../rpc-client.ts";

const bootstrapAtom = ApiClient.mutation("Bootstrap").pipe(Atom.keepAlive);

export const savedSettingsAtom = Atom.make<Settings | undefined>(undefined).pipe(Atom.keepAlive);
const bootstrappedZoneAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);

export const browserTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

export function useRunBootstrap() {
  const registry = useContext(RegistryContext);
  const bootstrap = useAtomSet(bootstrapAtom, { mode: "promiseExit" });
  useEffect(() => {
    const timeZone = browserTimeZone();
    if (registry.get(bootstrappedZoneAtom) === timeZone) return;
    registry.set(bootstrappedZoneAtom, timeZone);
    void bootstrap({ payload: { timeZone } }).then((exit) => {
      if (Exit.isFailure(exit)) {
        registry.set(bootstrappedZoneAtom, null);
        toast.error("Couldn't load your settings. Try reloading.");
      }
    });
  }, [bootstrap, registry]);
}

export function useBootstrap() {
  const result = useAtomValue(bootstrapAtom);
  const saved = useAtomValue(savedSettingsAtom);
  const value = AsyncResult.isSuccess(result) ? result.value : undefined;
  return useMemo(() => (value && saved ? { tags: value.tags, settings: saved } : value), [value, saved]);
}

export function useBootstrapFailed(): boolean {
  return AsyncResult.isFailure(useAtomValue(bootstrapAtom));
}

export function useTimeZone(): string {
  const bootstrap = useBootstrap();
  return bootstrap?.settings.timeZone ?? browserTimeZone();
}
