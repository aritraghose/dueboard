import { CheckIcon } from "lucide-react";
import { motion } from "motion/react";
import { type ReactNode, useRef } from "react";
import { LoadingRows } from "@/components/loading-rows";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export function TaskRowsSkeleton({ fill, rows }: { fill?: "page" | "pane"; rows?: number }) {
  return <LoadingRows fill={fill} rows={rows} lead="size-4.5" className="px-2" />;
}

/** Stands in for the habits under the day's tasks: a heading and cards the size of the real ones. */
export function InlineHabitsSkeleton() {
  return (
    <div data-loading aria-hidden="true" className="flex shrink-0 flex-col gap-2 pt-4">
      <Skeleton className="mx-2 my-0.5 h-3 w-12" />
      <LoadingRows
        rows={2}
        lead="size-8"
        className="gap-1.5"
        rowClassName="rounded-xl border border-sidebar-border bg-sidebar py-2 pr-16 pl-2.5"
      />
    </div>
  );
}

/** Stands in for the goals under the day's tasks: name and percent, progress bar, then dates. */
export function InlineGoalsSkeleton() {
  return (
    <div data-loading aria-hidden="true" className="flex shrink-0 flex-col gap-2 px-2 pt-4">
      <Skeleton className="my-0.5 h-3 w-10" />
      <div className="flex flex-col gap-1.5">
        {[46, 34].map((width) => (
          <div
            key={width}
            className="flex flex-col gap-3 rounded-xl border border-sidebar-border bg-sidebar px-3 pt-3.5 pb-3"
          >
            <div className="flex items-center justify-between gap-3">
              <Skeleton className="h-3.5" style={{ width: `${width}%` }} />
              <Skeleton className="h-3.5 w-9 shrink-0" />
            </div>
            <Skeleton className="h-2 rounded-full" />
            <Skeleton className="h-3 w-24" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function SettledState({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="status"
      className={cn(
        "mx-2 flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-success/25 bg-success/5 px-4 py-8 text-center text-sm font-medium text-success",
        className,
      )}
    >
      <span className="grid size-9 place-items-center rounded-full bg-success text-background">
        <CheckIcon aria-hidden="true" className="size-5" strokeWidth={3} />
      </span>
      {children}
    </div>
  );
}

export function EmptyState({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "mx-2 flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Counted({ label, count }: { label: string; count: number | null }) {
  const first = useRef<number | null>(null);
  const changed = useRef(false);
  if (first.current === null) first.current = count;
  else if (count !== first.current) changed.current = true;
  const bump = changed.current;
  return (
    <>
      {label}
      <motion.span
        key={count ?? "loading"}
        initial={bump ? { scale: 1.4 } : false}
        animate={{ scale: 1 }}
        transition={{ type: "spring", stiffness: 600, damping: 18 }}
        className="inline-flex"
      >
        <Badge
          variant="secondary"
          className="h-4 min-w-4 px-1 text-[0.6875rem] tabular-nums sm:h-4.5 sm:min-w-4.5 sm:text-xs"
        >
          {count ?? 0}
        </Badge>
      </motion.span>
    </>
  );
}
