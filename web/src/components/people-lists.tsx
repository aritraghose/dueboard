import { type Person, SocialStatus } from "@dueboard/api/rpc";
import { UsersRoundIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ConnectionActions } from "@/components/connection-actions";
import { LoadingRows } from "@/components/loading-rows";
import { PersonRow } from "@/components/people-search";
import { Button } from "@/components/ui/button";

export function PeopleSection({
  title,
  description,
  count,
  action,
  bare = false,
  children,
}: {
  title: ReactNode;
  description?: string;
  count?: number;
  action?: ReactNode;
  bare?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3 px-1">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="flex items-center gap-2 text-[0.9375rem] font-semibold max-md:text-sm">
            {title}
            {count !== undefined && count > 0 && (
              <span className="rounded-full bg-tibo-soft px-2 py-px text-[0.6875rem] font-medium text-tibo-foreground tabular-nums">
                {count}
              </span>
            )}
          </h2>
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {bare ? (
        children
      ) : (
        <div className="rounded-2xl border bg-card px-3 py-1 shadow-(--card-shadow) md:px-4">{children}</div>
      )}
    </section>
  );
}

export function PeopleSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <LoadingRows
      rows={rows}
      lead="size-10 max-md:size-9"
      end="h-8 w-20 rounded-lg max-md:h-7 max-md:w-16"
      className="divide-y"
      rowClassName="py-3"
    />
  );
}

export function PeopleList({
  people,
  empty,
}: {
  people: readonly { readonly key: string; readonly person: Person; readonly status: SocialStatus }[] | undefined;
  empty: string;
}) {
  if (!people) return <PeopleSkeleton />;
  if (people.length === 0) {
    return (
      <div className="flex items-center gap-3 py-4">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-tibo-soft text-tibo-foreground max-md:size-9">
          <UsersRoundIcon aria-hidden="true" className="size-5" />
        </span>
        <p className="text-sm text-muted-foreground max-md:text-[0.8125rem]">{empty}</p>
      </div>
    );
  }
  return (
    <ul className="divide-y">
      {people.map(({ key, person, status }) => (
        <PersonRow key={key} person={person}>
          <ConnectionActions username={person.username} status={status} compact />
        </PersonRow>
      ))}
    </ul>
  );
}

export function PeopleLoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <p className="text-sm text-muted-foreground">Couldn't load {what}.</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

export const statusOf = (state: SocialStatus["state"], requestId: string | null = null) =>
  new SocialStatus({ state, requestId });
