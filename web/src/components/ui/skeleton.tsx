import { cn } from "cn";

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn(
        "relative animate-skeleton overflow-hidden rounded-md bg-skeleton after:absolute after:inset-y-0 after:left-0 after:-translate-x-96 after:animate-skeleton-shimmer after:skeleton-shimmer after:content-['']",
        className,
      )}
      {...props}
    />
  );
}

export { Skeleton };
