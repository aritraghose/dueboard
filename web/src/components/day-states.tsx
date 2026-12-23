import { CheckIcon } from "lucide-react";
import { motion } from "motion/react";
import { type ReactNode, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export function TaskRowsSkeleton() {
  return (
    <div className="flex flex-col gap-3 px-2 py-2" aria-hidden="true">
      {[70, 45, 60].map((width) => (
        <div key={width} className="flex items-center gap-3">
          <Skeleton className="size-4.5 rounded-full" />
          <Skeleton className="h-4" style={{ width: `${width}%` }} />
        </div>
      ))}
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
