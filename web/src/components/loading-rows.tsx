import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** Title and detail widths in percent of the row, so rows look like lines of different text. */
const LINES = [
  [58, 24],
  [41, 32],
  [72, 20],
  [49, 28],
  [64, 36],
  [36, 22],
] as const;

/** Rows enough to pass the bottom of a tall screen. */
const FILL_ROWS = 18;

const FILL = {
  page: "loading-page loading-fade",
  pane: "min-h-0 flex-1 loading-fade",
};

/** Placeholder rows with the same parts as the list they stand in for, so nothing jumps when it loads. */
export function LoadingRows({
  fill,
  rows = fill ? FILL_ROWS : 3,
  lead,
  meta = true,
  end,
  className,
  rowClassName,
}: {
  /** Take the rest of the page, or all of a flex column, and fade out at the bottom. */
  fill?: keyof typeof FILL;
  rows?: number;
  /** Size and shape of the mark that starts each row. */
  lead?: string;
  /** Whether each row has a second, smaller line. */
  meta?: boolean;
  /** Size of what sits at the end of each row. */
  end?: string;
  className?: string;
  rowClassName?: string;
}) {
  return (
    <div data-loading className={cn("flex flex-col", fill && FILL[fill], className)} aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => {
        const [title, detail] = LINES[row % LINES.length]!;
        return (
          <div key={row} className={cn("flex shrink-0 items-center gap-3 py-2", rowClassName)}>
            {lead && <Skeleton className={cn("shrink-0 rounded-full", lead)} />}
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className="h-3.5" style={{ width: `${title}%` }} />
              {meta && <Skeleton className="h-3" style={{ width: `${detail}%` }} />}
            </div>
            {end && <Skeleton className={cn("shrink-0", end)} />}
          </div>
        );
      })}
    </div>
  );
}
