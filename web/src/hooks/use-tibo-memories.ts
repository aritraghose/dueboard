import { TIBO_AGENT, TIBO_MEMORIES_PATH, type TiboMemory, type TiboMemoryPatch } from "@dueboard/api/tibo";
import { useCallback, useEffect, useState } from "react";

const memoriesUrl = (id?: string) =>
  `/agents/${TIBO_AGENT}/me/${TIBO_MEMORIES_PATH}${id ? `/${encodeURIComponent(id)}` : ""}`;

export type TiboMemoriesState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly memories: readonly TiboMemory[] };

export type UpdateMemoryResult =
  | { readonly ok: true; readonly memory: TiboMemory }
  | { readonly ok: false; readonly error: string; readonly notFound?: boolean };

const DURABLE_KINDS = new Set<TiboMemory["kind"]>(["fact", "preference", "person"]);

export function useTiboMemories() {
  const [state, setState] = useState<TiboMemoriesState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(memoriesUrl())
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { memories } = (await response.json()) as { memories: TiboMemory[] };
        if (!cancelled) setState({ status: "ready", memories });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const reload = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const update = useCallback(async (memory: TiboMemory, patch: TiboMemoryPatch): Promise<UpdateMemoryResult> => {
    const nextKind = patch.kind ?? memory.kind;
    const nextEventDate = patch.eventDate !== undefined ? patch.eventDate : memory.eventDate;
    const optimistic: TiboMemory = {
      ...memory,
      text: patch.text !== undefined ? patch.text.trim() : memory.text,
      kind: nextKind,
      source: "user_edit",
      eventDate: nextEventDate,
      expiresAt: DURABLE_KINDS.has(nextKind) ? null : memory.expiresAt,
      updatedAt: Date.now(),
    };

    setState((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            memories: current.memories.map((other) => (other.id === memory.id ? optimistic : other)),
          }
        : current,
    );

    const response = await fetch(memoriesUrl(memory.id), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);

    if (response?.ok) {
      const { memory: saved } = (await response.json()) as { memory: TiboMemory };
      setState((current) =>
        current.status === "ready"
          ? {
              status: "ready",
              memories: current.memories.map((other) => (other.id === memory.id ? saved : other)),
            }
          : current,
      );
      return { ok: true, memory: saved };
    }

    if (response?.status === 404) {
      setState((current) =>
        current.status === "ready"
          ? { status: "ready", memories: current.memories.filter((other) => other.id !== memory.id) }
          : current,
      );
      return { ok: false, notFound: true, error: "That memory expired or was already replaced." };
    }

    let message = "Couldn't save changes. Try again.";
    if (response) {
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error.trim()) message = body.error;
      } catch {}
    }

    setState((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            memories: current.memories.map((other) => (other.id === memory.id ? memory : other)),
          }
        : current,
    );
    return { ok: false, error: message };
  }, []);

  const remove = useCallback(async (memory: TiboMemory): Promise<boolean> => {
    setState((current) =>
      current.status === "ready"
        ? { status: "ready", memories: current.memories.filter((other) => other.id !== memory.id) }
        : current,
    );
    const response = await fetch(memoriesUrl(memory.id), { method: "DELETE" }).catch(() => null);
    if (response && (response.ok || response.status === 404)) return true;
    setState((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            memories: [...current.memories, memory].sort((a, b) => b.createdAt - a.createdAt),
          }
        : current,
    );
    return false;
  }, []);

  const clearAll = useCallback(async (): Promise<boolean> => {
    let previous: readonly TiboMemory[] = [];
    setState((current) => {
      if (current.status !== "ready") return current;
      previous = current.memories;
      return { status: "ready", memories: [] };
    });
    const response = await fetch(memoriesUrl(), { method: "DELETE" }).catch(() => null);
    if (response?.ok) return true;
    setState((current) => (current.status === "ready" ? { status: "ready", memories: previous } : current));
    return false;
  }, []);

  return { state, reload, update, remove, clearAll };
}
