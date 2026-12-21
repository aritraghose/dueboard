import type { TiboMemory, TiboMemoryKind } from "@dueboard/api/tibo";
import { CalendarCheck2, CalendarClock, Heart, Info, type LucideIcon, Trash2, UserRound } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useTiboMemories } from "@/hooks/use-tibo-memories";
import { cn } from "@/lib/utils";

export const MEMORY_KIND: Record<TiboMemoryKind, { label: string; icon: LucideIcon }> = {
  fact: { label: "Fact", icon: Info },
  preference: { label: "Preference", icon: Heart },
  person: { label: "Person", icon: UserRound },
  event: { label: "Event", icon: CalendarCheck2 },
  plan: { label: "Plan", icon: CalendarClock },
};

const MEMORIES_SHOWN = 20;

export function TiboMemoryList({ labelledBy, compact = false }: { labelledBy?: string; compact?: boolean }) {
  const { state, remove, clearAll } = useTiboMemories();
  const [showAll, setShowAll] = useState(false);
  const [clearing, setClearing] = useState(false);
  const memories = state.status === "ready" ? state.memories : [];
  const shown = showAll ? memories : memories.slice(0, MEMORIES_SHOWN);

  const forget = async (memory: TiboMemory) => {
    if (!(await remove(memory))) toast.error("Couldn't delete that memory. Try again.");
  };

  const handleClearAll = async () => {
    setClearing(true);
    const ok = await clearAll();
    setClearing(false);
    if (!ok) toast.error("Couldn't clear memories. Try again.");
  };

  if (state.status === "loading") {
    return (
      <ul aria-label="Loading what Tibo remembers" className="flex flex-col divide-y">
        {["w-4/5", "w-3/5", "w-2/3", "w-1/2"].map((width) => (
          <li key={width} className="flex items-start gap-3 py-3">
            <Skeleton className="size-4 rounded-full" />
            <div className="flex flex-1 flex-col gap-1.5">
              <Skeleton className={cn("h-3.5", width)} />
              <Skeleton className="h-3 w-24" />
            </div>
          </li>
        ))}
      </ul>
    );
  }
  if (state.status !== "ready") {
    return (
      <p className="py-4 text-sm text-muted-foreground">Couldn't load what Tibo remembers. Reload to try again.</p>
    );
  }
  if (memories.length === 0) {
    return (
      <p className="py-4 text-sm text-muted-foreground">
        Nothing yet. Tibo keeps what matters as you chat, or say “remember that…”.
      </p>
    );
  }
  return (
    <>
      <ul aria-labelledby={labelledBy} className="flex flex-col divide-y">
        {shown.map((memory) => {
          const { label, icon: Icon } = MEMORY_KIND[memory.kind];
          return (
            <li key={memory.id} className="flex items-start gap-3 py-3">
              <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="sr-only">{label}:</span>
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col gap-0.5",
                  !compact && "sm:flex-row sm:items-baseline sm:gap-4",
                )}
              >
                <p className="min-w-0 flex-1 text-sm">{memory.text}</p>
                <p className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
                  {compact ? `${label}, since ` : "Since "}
                  {new Date(memory.createdAt).toLocaleDateString(undefined, { month: "short", year: "numeric" })}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                className="-my-1 shrink-0 text-muted-foreground hover:text-destructive"
                aria-label={`Delete memory: ${memory.text}`}
                onClick={() => void forget(memory)}
              >
                <Trash2 />
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2 py-2">
        {!showAll && memories.length > MEMORIES_SHOWN ? (
          <Button variant="ghost" size="sm" className="-mx-2.5" onClick={() => setShowAll(true)}>
            Show all {memories.length}
          </Button>
        ) : (
          <span />
        )}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="-mx-2.5 text-muted-foreground hover:text-destructive"
              disabled={clearing}
            >
              Clear all memories
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Clear all memories?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently deletes everything Tibo remembers about you along with its conversation summaries. Your
                original chat messages stay untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={clearing}>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={clearing} onClick={() => void handleClearAll()}>
                Clear all memories
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </>
  );
}
