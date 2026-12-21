import {
  TIBO_MEMORY_KINDS,
  TIBO_MEMORY_MAX_LENGTH,
  TIBO_MEMORY_MIN_LENGTH,
  type TiboMemory,
  type TiboMemoryKind,
  type TiboMemoryPatch,
} from "@dueboard/api/tibo";
import {
  CalendarCheck2,
  CalendarClock,
  Clock,
  Heart,
  Info,
  type LucideIcon,
  Pencil,
  Search,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { type UpdateMemoryResult, useTiboMemories } from "@/hooks/use-tibo-memories";
import { cn } from "@/lib/utils";

export const MEMORY_KIND: Record<TiboMemoryKind, { label: string; icon: LucideIcon }> = {
  fact: { label: "Fact", icon: Info },
  preference: { label: "Preference", icon: Heart },
  person: { label: "Person", icon: UserRound },
  event: { label: "Event", icon: CalendarCheck2 },
  plan: { label: "Plan", icon: CalendarClock },
};

const MEMORIES_SHOWN = 20;
const EXPIRY_SOON_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

function formatExpiry(expiresAt: number, now: number): { readonly label: string; readonly soon: boolean } {
  const diff = expiresAt - now;
  const soon = diff <= EXPIRY_SOON_MS;
  const date = new Date(expiresAt);
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);

  if (date.toDateString() === today.toDateString()) return { label: "Expires today", soon: true };
  if (date.toDateString() === tomorrow.toDateString()) return { label: "Expires tomorrow", soon: true };
  const days = Math.ceil(diff / DAY_MS);
  if (days <= 7) return { label: `Expires in ${days} days`, soon: true };

  const sameYear = date.getFullYear() === today.getFullYear();
  const formatted = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  return { label: `Expires ${formatted}`, soon };
}

function validateMemoryText(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < TIBO_MEMORY_MIN_LENGTH) {
    return `Enter at least ${TIBO_MEMORY_MIN_LENGTH} characters.`;
  }
  if (trimmed.length > TIBO_MEMORY_MAX_LENGTH) {
    return `Keep it under ${TIBO_MEMORY_MAX_LENGTH} characters.`;
  }
  return null;
}

type KindFilter = "all" | TiboMemoryKind;

export function TiboMemoryList({ labelledBy, compact = false }: { labelledBy?: string; compact?: boolean }) {
  const { state, reload, update, remove, clearAll } = useTiboMemories();
  const [showAll, setShowAll] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const filterId = useId();
  const now = Date.now();

  const memories = state.status === "ready" ? state.memories : [];
  const trimmedQuery = query.trim().toLowerCase();
  const filtering = trimmedQuery.length > 0 || kindFilter !== "all";

  const filtered = useMemo(() => {
    if (!filtering) return memories;
    return memories.filter((memory) => {
      if (kindFilter !== "all" && memory.kind !== kindFilter) return false;
      if (trimmedQuery.length === 0) return true;
      const kindLabel = MEMORY_KIND[memory.kind].label.toLowerCase();
      return memory.text.toLowerCase().includes(trimmedQuery) || kindLabel.includes(trimmedQuery);
    });
  }, [memories, filtering, kindFilter, trimmedQuery]);

  const shown = showAll || filtering ? filtered : filtered.slice(0, MEMORIES_SHOWN);

  const forget = async (memory: TiboMemory) => {
    if (editingId === memory.id) setEditingId(null);
    if (!(await remove(memory))) toast.error("Couldn't delete that memory. Try again.");
  };

  const saveEdit = async (memory: TiboMemory, patch: TiboMemoryPatch): Promise<UpdateMemoryResult> => {
    setEditingId(null);
    const result = await update(memory, patch);
    if (!result.ok) toast.error(result.error);
    return result;
  };

  const handleClearAll = async () => {
    setClearing(true);
    setEditingId(null);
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
      <div className="flex flex-col items-start gap-2 py-4 text-sm">
        <p className="text-muted-foreground">Couldn't load what Tibo remembers.</p>
        <Button variant="outline" size="sm" onClick={reload}>
          Try again
        </Button>
      </div>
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
      <div
        className={cn(
          "flex items-center gap-2 py-3",
          compact ? "flex-wrap border-b border-tibo-side-border" : "flex-col sm:flex-row",
        )}
      >
        <div className="relative min-w-0 flex-1 max-sm:w-full">
          <Label htmlFor={`${filterId}-search`} className="sr-only">
            Search memories
          </Label>
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id={`${filterId}-search`}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search memories"
            className="h-8 pr-7 pl-8 text-sm"
          />
          {query.length > 0 && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
        <Select value={kindFilter} onValueChange={(value) => setKindFilter(value as KindFilter)}>
          <SelectTrigger
            size="sm"
            aria-label="Filter by memory type"
            className={cn("shrink-0", compact ? "w-full sm:w-32" : "w-full sm:w-36")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {TIBO_MEMORY_KINDS.map((kind) => {
              const { label, icon: Icon } = MEMORY_KIND[kind];
              return (
                <SelectItem key={kind} value={kind}>
                  <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  {label}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </div>

      {shown.length === 0 ? (
        <div className="flex flex-col items-start gap-2 py-5 text-sm">
          <p className="text-muted-foreground">No memories match your search.</p>
          <Button
            variant="ghost"
            size="sm"
            className="-mx-2.5"
            onClick={() => {
              setQuery("");
              setKindFilter("all");
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : (
        <ul aria-labelledby={labelledBy} className="flex flex-col divide-y">
          {shown.map((memory) =>
            editingId === memory.id ? (
              <li key={memory.id} className="py-3">
                <MemoryEditForm
                  memory={memory}
                  compact={compact}
                  onCancel={() => setEditingId(null)}
                  onSave={(patch) => void saveEdit(memory, patch)}
                />
              </li>
            ) : (
              <MemoryRowItem
                key={memory.id}
                memory={memory}
                compact={compact}
                now={now}
                onEdit={() => setEditingId(memory.id)}
                onDelete={() => void forget(memory)}
              />
            ),
          )}
        </ul>
      )}

      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 py-2",
          compact && "border-t border-tibo-side-border",
        )}
      >
        {!filtering && !showAll && memories.length > MEMORIES_SHOWN ? (
          <Button variant="ghost" size="sm" className="-mx-2.5" onClick={() => setShowAll(true)}>
            Show all {memories.length}
          </Button>
        ) : filtering ? (
          <p className="text-xs text-muted-foreground tabular-nums">
            {filtered.length} of {memories.length}
          </p>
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

function MemoryRowItem({
  memory,
  compact,
  now,
  onEdit,
  onDelete,
}: {
  memory: TiboMemory;
  compact: boolean;
  now: number;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { label, icon: Icon } = MEMORY_KIND[memory.kind];
  const expiry = memory.expiresAt !== null ? formatExpiry(memory.expiresAt, now) : null;

  return (
    <li className="flex items-start gap-3 py-3">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="sr-only">{label}:</span>
      <div className={cn("flex min-w-0 flex-1 flex-col gap-1", !compact && "sm:flex-row sm:items-baseline sm:gap-4")}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="min-w-0 text-sm break-words">{memory.text}</p>
          {expiry && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.7rem] leading-tight font-medium",
                  expiry.soon ? "bg-due text-due-foreground" : "bg-muted text-muted-foreground",
                )}
              >
                <Clock aria-hidden="true" className="size-3 shrink-0" />
                <time dateTime={new Date(memory.expiresAt!).toISOString()}>{expiry.label}</time>
              </span>
            </div>
          )}
        </div>
        <p className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
          {compact ? `${label}, since ` : "Since "}
          {new Date(memory.createdAt).toLocaleDateString(undefined, { month: "short", year: "numeric" })}
        </p>
      </div>
      <div className="-my-1 flex shrink-0 items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-foreground"
          aria-label={`Edit memory: ${memory.text}`}
          onClick={onEdit}
        >
          <Pencil />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-destructive"
          aria-label={`Delete memory: ${memory.text}`}
          onClick={onDelete}
        >
          <Trash2 />
        </Button>
      </div>
    </li>
  );
}

function MemoryEditForm({
  memory,
  compact,
  onCancel,
  onSave,
}: {
  memory: TiboMemory;
  compact: boolean;
  onCancel: () => void;
  onSave: (patch: TiboMemoryPatch) => void;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fieldId = useId();
  const [text, setText] = useState(memory.text);
  const [kind, setKind] = useState<TiboMemoryKind>(memory.kind);
  const [eventDate, setEventDate] = useState(memory.eventDate ?? "");
  const [interacted, setInteracted] = useState(false);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const showsDate = kind === "event" || kind === "plan";
  const normalizedDate = showsDate ? eventDate.trim() || null : null;
  const trimmedText = text.trim();
  const validationError = validateMemoryText(text);
  const showError = interacted && validationError !== null;
  const changed =
    trimmedText !== memory.text || kind !== memory.kind || (showsDate ? normalizedDate !== memory.eventDate : false);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setInteracted(true);
    if (validationError) {
      textareaRef.current?.focus();
      return;
    }
    if (!changed) {
      onCancel();
      return;
    }
    const patch: TiboMemoryPatch = {
      ...(trimmedText !== memory.text ? { text: trimmedText } : {}),
      ...(kind !== memory.kind ? { kind } : {}),
      ...(normalizedDate !== memory.eventDate ? { eventDate: normalizedDate } : {}),
    };
    onSave(patch);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      // IME-safe Enter-to-submit (handles Safari keyCode 229 ordering too).
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      formRef.current?.requestSubmit();
    }
  };

  return (
    <form ref={formRef} noValidate onSubmit={handleSubmit} className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${fieldId}-text`} className="sr-only">
          Memory text
        </Label>
        <Textarea
          ref={textareaRef}
          id={`${fieldId}-text`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => setInteracted(true)}
          onKeyDown={handleKeyDown}
          required
          minLength={TIBO_MEMORY_MIN_LENGTH}
          maxLength={TIBO_MEMORY_MAX_LENGTH}
          rows={compact ? 3 : 2}
          aria-invalid={showError ? "true" : "false"}
          aria-describedby={showError ? `${fieldId}-error` : undefined}
          className="min-h-14 text-sm"
        />
        <div className="flex items-center justify-between gap-2">
          {showError ? (
            <p id={`${fieldId}-error`} className="text-xs text-destructive">
              {validationError}
            </p>
          ) : (
            <span />
          )}
          {trimmedText.length > TIBO_MEMORY_MAX_LENGTH - 60 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {trimmedText.length}/{TIBO_MEMORY_MAX_LENGTH}
            </span>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={kind} onValueChange={(value) => setKind(value as TiboMemoryKind)}>
            <SelectTrigger size="sm" aria-label="Memory type" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TIBO_MEMORY_KINDS.map((option) => {
                const { label, icon: Icon } = MEMORY_KIND[option];
                return (
                  <SelectItem key={option} value={option}>
                    <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    {label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          {showsDate && (
            <div className="flex items-center gap-1">
              <Label htmlFor={`${fieldId}-date`} className="sr-only">
                Date
              </Label>
              <Input
                id={`${fieldId}-date`}
                type="date"
                value={eventDate}
                onChange={(event) => setEventDate(event.target.value)}
                aria-label="Event or plan date"
                className="h-8 w-36 text-xs tabular-nums"
              />
              {eventDate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Clear date"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => setEventDate("")}
                >
                  <X />
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!changed && !showError}>
            Save changes
          </Button>
        </div>
      </div>
    </form>
  );
}
