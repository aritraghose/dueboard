import type { Task } from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo } from "react";
import type { LocalDate } from "@/lib/dates";
import { sortTasks } from "@/lib/tasks";
import { dayUnscheduledAtom, tasksForDayAtom } from "./use-day.ts";
import { useOptimisticStatus, useTagMap, useWithoutRemoved } from "./use-tasks.ts";
import type { ViewOptions } from "./use-view-options.ts";

/** A day's tasks, filtered and sorted by the view, with status changes applied before the server confirms them. */
export function useDayTasks(date: LocalDate, view: ViewOptions) {
  const dayResult = useAtomValue(tasksForDayAtom(date));
  const unscheduledResult = useAtomValue(dayUnscheduledAtom(date));
  const tags = useTagMap();
  const day = AsyncResult.isSuccess(dayResult) ? dayResult.value : undefined;
  const unscheduled = AsyncResult.isSuccess(unscheduledResult) ? unscheduledResult.value : undefined;

  const all = useMemo(
    () => [
      ...(day?.open ?? []).map(({ task }) => task),
      ...(day?.settled ?? []).map(({ task }) => task),
      ...(unscheduled?.open ?? []),
      ...(unscheduled?.settled ?? []),
    ],
    [day, unscheduled],
  );
  const { statusOf, change, overridden } = useOptimisticStatus(all);
  const kept = new Set(useWithoutRemoved(all).map((task) => task.id));
  const tagFilter = view.tags.filter((id) => tags.has(id));
  const shown = (task: Task) => kept.has(task.id) && (tagFilter.length === 0 || tagFilter.includes(task.tagId));

  const dayTasks = [...(day?.open ?? []), ...(day?.settled ?? [])].map(({ task }) => task).filter(shown);
  const open = sortTasks(
    dayTasks.filter((task) => statusOf(task) !== "settled"),
    view.sort,
    view.direction,
  );
  const unscheduledOpen = sortTasks(
    [...(unscheduled?.open ?? []), ...(unscheduled?.settled ?? [])].filter(
      (task) => shown(task) && statusOf(task) !== "settled",
    ),
    view.sort,
    view.direction,
  );
  const settled = all.filter((task) => shown(task) && statusOf(task) === "settled");
  const justSettled = settled.filter((task) => overridden.get(task.id) === "settled");
  const settledList = [...justSettled, ...settled.filter((task) => !justSettled.includes(task))];

  return {
    tags,
    tagFilter,
    failed: AsyncResult.isFailure(dayResult) || AsyncResult.isFailure(unscheduledResult),
    dayLoaded: day !== undefined,
    unscheduledLoaded: unscheduled !== undefined,
    loaded: day !== undefined && unscheduled !== undefined,
    dayTasks,
    open,
    unscheduledOpen,
    settledList,
    statusOf,
    change,
  };
}
