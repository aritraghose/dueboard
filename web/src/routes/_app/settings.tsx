import {
  type AiUsage,
  ASK_DOCUMENT_MAX_BYTES,
  ASK_DOCUMENT_MAX_LENGTH,
  ASK_DOCUMENTS_MAX,
  ASK_INSTRUCTIONS_MAX_LENGTH,
  ASK_MONTHLY_ANSWER_CAP_MAX,
  ASK_QUESTION_RETENTION_DAYS,
  ASK_SHARED_CONTEXT_MAX_LENGTH,
  ASK_SIGNED_IN_MONTHLY_ANSWERS,
  type AskConversation,
  type AskSettings,
  type AskSettingsPatch,
  isFamilyAvailable,
  MODEL_FAMILIES,
  MODEL_FAMILY_INFO,
  type ModelFamily,
  PRIVACY,
  type Privacy,
  RELAY_POLICY,
  type RelayPolicy,
  type SettingsPatch,
  TIBO_DEADLINE_NUDGE_TIME,
  TIBO_EVENING_TIMES,
  TIBO_MORNING_TIMES,
  type Settings as UserSettings,
} from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ChevronRight, ExternalLink, FileText, FileUp, Trash2, UserRound } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AskTranscript } from "@/components/ask-thread";
import { LoadingRows } from "@/components/loading-rows";
import { Page, PageHeader } from "@/components/page";
import { PeopleList, PeopleLoadFailed, statusOf } from "@/components/people-lists";
import { PersonAvatar } from "@/components/person-avatar";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { TiboMemoryList } from "@/components/tibo-memory-list";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { resetLine, useAiUsage } from "@/hooks/use-ai-usage";
import {
  askConversationsAtom,
  askSettingsAtom,
  CONVERT_ERROR,
  useAskDocuments,
  useUpdateAskSettings,
} from "@/hooks/use-ask";
import { useBootstrap, useTimeZone } from "@/hooks/use-bootstrap";
import { useMounted } from "@/hooks/use-mounted";
import { useUpdateSettings } from "@/hooks/use-settings";
import { socialOverviewAtom, useSocialActions } from "@/hooks/use-social";
import { failureMessage, useRun } from "@/hooks/use-tasks";
import { PRIVACY_ICON } from "@/lib/notes";
import { PRIVACY_LABEL } from "@/lib/privacy";
import { cn } from "@/lib/utils";
import { authClient } from "../../auth-client.ts";
import { ApiClient } from "../../rpc-client.ts";

const TABS = [
  { value: "general", label: "General" },
  { value: "connections", label: "Connections" },
  { value: "tibo", label: "Tibo" },
  { value: "ask", label: "Ask page" },
  { value: "account", label: "Account" },
] as const;
type SettingsTab = (typeof TABS)[number]["value"];

type SettingsSearch = { tab?: Exclude<SettingsTab, "general"> | undefined };

export const Route = createFileRoute("/_app/settings")({
  validateSearch: (search: Record<string, unknown>): SettingsSearch => ({
    tab: TABS.some(({ value }) => value !== "general" && value === search.tab)
      ? (search.tab as SettingsSearch["tab"])
      : undefined,
  }),
  head: () => ({ meta: [{ title: "Settings · Dueboard" }] }),
  component: Settings,
});

function Settings() {
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <Page>
      <PageHeader title="Settings" />
      <Tabs
        value={tab ?? "general"}
        onValueChange={(value) =>
          void navigate({
            search: { tab: value === "general" ? undefined : (value as SettingsSearch["tab"]) },
            replace: true,
          })
        }
        className="w-full gap-5 pb-8 md:flex-row! md:items-start md:gap-8"
      >
        <TabsList className="max-md:w-full md:sticky md:top-4 md:h-auto! md:w-44 md:shrink-0 md:flex-col md:items-stretch md:gap-0.5">
          {TABS.map(({ value, label }) => (
            <TabsTrigger key={value} value={value} className="md:h-8 md:flex-none md:justify-start md:px-2.5">
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="general">
          <General />
        </TabsContent>
        <TabsContent value="connections">
          <Connections />
        </TabsContent>
        <TabsContent value="tibo">
          <Tibo />
        </TabsContent>
        <TabsContent value="ask">
          <AskPageSettings />
        </TabsContent>
        <TabsContent value="account">
          <Account />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col divide-y rounded-xl border bg-card px-5 shadow-(--card-shadow)", className)}>
      {children}
    </div>
  );
}

function Row({
  title,
  description,
  children,
  id,
  inline = false,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  id?: string;
  inline?: boolean;
}) {
  const label = (
    <div className="flex min-w-0 flex-col gap-0.5">
      <h2 id={id} className="font-medium">
        {title}
      </h2>
      {description && <p className="text-sm text-muted-foreground">{description}</p>}
    </div>
  );
  if (inline) {
    return (
      <div className="flex items-center justify-between gap-4 py-4">
        {label}
        <div className="shrink-0">{children}</div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 py-4 md:grid md:grid-cols-[minmax(0,1fr)_20rem] md:gap-x-10">
      {label}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function Choice<T extends string>({
  labelledBy,
  options,
  value,
  onChange,
  disabled,
}: {
  labelledBy: string;
  options: readonly {
    value: T;
    label: string;
    hint?: string;
    icon?: React.ComponentType<{ className?: string }>;
    disabled?: boolean;
  }[];
  value: T | undefined;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const move = (from: number, step: number) => {
    for (let offset = 1; offset < options.length; offset += 1) {
      const next = options[(from + step * offset + options.length * offset) % options.length]!;
      if (next.disabled) continue;
      onChange(next.value);
      document.getElementById(`${labelledBy}-${next.value}`)?.focus();
      return;
    }
  };
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="flex w-full flex-col gap-1.5">
      {options.map((option, index) => {
        const checked = option.value === value;
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            id={`${labelledBy}-${option.value}`}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked || (value === undefined && index === 0) ? 0 : -1}
            disabled={disabled || option.disabled}
            onClick={() => !checked && onChange(option.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowRight") {
                event.preventDefault();
                move(index, 1);
              } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
                event.preventDefault();
                move(index, -1);
              }
            }}
            className={cn(
              "flex items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
              checked ? "border-primary bg-primary/5 dark:bg-primary/10" : "hover:bg-muted",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border",
                checked ? "border-primary" : "border-input",
              )}
            >
              {checked && <span className="size-2 rounded-full bg-primary" />}
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-1.5 text-sm font-medium">
                {Icon && <Icon className="size-3.5 text-muted-foreground" />}
                {option.label}
              </span>
              {option.hint && <span className="text-xs text-muted-foreground">{option.hint}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function useSaveSetting() {
  const update = useUpdateSettings();
  const [saving, setSaving] = useState(false);
  const save = async (patch: SettingsPatch, what: string) => {
    setSaving(true);
    const exit = await update(patch);
    setSaving(false);
    if (Exit.isFailure(exit)) toast.error(failureMessage(exit, `Couldn't save ${what}.`));
    return exit;
  };
  return { save, saving };
}

const PRIVACY_OPTIONS = PRIVACY.map((value) => ({
  value,
  label: PRIVACY_LABEL[value],
  icon: PRIVACY_ICON[value],
}));

function General() {
  const settings = useBootstrap()?.settings;
  const timeZone = useTimeZone();
  const { save, saving } = useSaveSetting();
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [share, setShare] = useState<boolean | null>(null);
  const [simplifiedNow, setSimplifiedNow] = useState<boolean | null>(null);
  const shownPrivacy = privacy ?? settings?.defaultPrivacy;
  const shownShare = share ?? settings?.defaultShareToLive;

  return (
    <Panel>
      <Row id="default-privacy" title="Who sees new items" description="You can change each item later.">
        <Choice
          labelledBy="default-privacy"
          options={PRIVACY_OPTIONS}
          value={shownPrivacy}
          disabled={!settings}
          onChange={(value) => {
            setPrivacy(value);
            void save({ defaultPrivacy: value }, "who sees new items").then(() => setPrivacy(null));
          }}
        />
      </Row>
      <Row inline title="Share new items to Live" description="Private items show without details.">
        <div className="flex items-center gap-2.5">
          <Label htmlFor="default-share" className="text-sm text-muted-foreground max-sm:sr-only">
            {(shownShare ?? true) ? "On Live" : "Off Live"}
          </Label>
          <Switch
            id="default-share"
            checked={shownShare ?? true}
            disabled={!settings || saving}
            onCheckedChange={(checked) => {
              setShare(checked);
              void save({ defaultShareToLive: checked }, "the Live default").then(() => setShare(null));
            }}
          />
        </div>
      </Row>
      <Row inline title="Simplified View on Now" description="One plain list for your day, without the Live feed.">
        <Switch
          aria-label="Simplified View on Now"
          checked={simplifiedNow ?? settings?.simplifiedNow ?? false}
          disabled={!settings || saving}
          onCheckedChange={(checked) => {
            setSimplifiedNow(checked);
            void save({ simplifiedNow: checked }, "the view on Now").then(() => setSimplifiedNow(null));
          }}
        />
      </Row>
      <Row inline title="Time zone" description="Follows your device.">
        <p className="font-medium">{timeZone.replaceAll("_", " ")}</p>
      </Row>
      <Row inline title="Theme">
        <ThemeSwitcher />
      </Row>
    </Panel>
  );
}

function Connections() {
  const result = useAtomValue(socialOverviewAtom);
  const { reload } = useSocialActions();
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;

  return (
    <Panel>
      <Row title="Blocked accounts" description="Accounts you block appear here.">
        <div className="w-full">
          {AsyncResult.isFailure(result) && !data ? (
            <PeopleLoadFailed what="the people you blocked" onRetry={() => void reload()} />
          ) : (
            <PeopleList
              people={data?.blocked.map((blocked) => ({
                key: blocked.person.username,
                person: blocked.person,
                status: statusOf("blocked"),
              }))}
              empty="You haven't blocked anyone."
            />
          )}
        </div>
      </Row>
    </Panel>
  );
}

const RELAY_OPTIONS: readonly { value: RelayPolicy; label: string; hint: string }[] = RELAY_POLICY.map((value) => ({
  value,
  label: { connections: "My connections", anyone: "Anyone", none: "No one" }[value],
  hint: {
    connections: "People you're connected with.",
    anyone: "Anyone on Dueboard who knows your username.",
    none: "Tibo turns every message away.",
  }[value],
}));

const MODEL_FAMILY_OPTIONS: readonly { value: ModelFamily; label: string; hint: string; disabled: boolean }[] =
  MODEL_FAMILIES.map((value) => ({
    value,
    label: MODEL_FAMILY_INFO[value].label,
    hint: isFamilyAvailable(value) ? MODEL_FAMILY_INFO[value].modelLabel : "Not available yet.",
    disabled: !isFamilyAvailable(value),
  }));

function Tibo() {
  const settings = useBootstrap()?.settings;
  const { save } = useSaveSetting();
  const [policy, setPolicy] = useState<RelayPolicy | null>(null);
  const [family, setFamily] = useState<ModelFamily | null>(null);

  return (
    <div className="flex flex-col gap-5">
      <Panel>
        <AiUsageRow />
      </Panel>
      <Panel>
        <Row
          id="tibo-model-family"
          title="Tibo's Model Family"
          description="The models behind Tibo's replies and check-ins, from your next message on. Every family costs the same messages."
        >
          <Choice
            labelledBy="tibo-model-family"
            options={MODEL_FAMILY_OPTIONS}
            value={family ?? settings?.tiboModelFamily}
            disabled={!settings}
            onChange={(value) => {
              setFamily(value);
              void save({ tiboModelFamily: value }, "Tibo's model family").then(() => setFamily(null));
            }}
          />
        </Row>
      </Panel>
      <Panel>
        <Row
          id="relay-policy"
          title="Tibo Message Relay"
          description="Who can ask their Tibo to pass you a message. Your Tibo tells you in chat and passes back only what you tell it to answer. Each message and its answer use half a message from each of you. Blocking someone blocks the relay with them."
        >
          <Choice
            labelledBy="relay-policy"
            options={RELAY_OPTIONS}
            value={policy ?? settings?.relayPolicy}
            disabled={!settings}
            onChange={(value) => {
              setPolicy(value);
              void save({ relayPolicy: value }, "who can message you").then(() => setPolicy(null));
            }}
          />
        </Row>
      </Panel>
      <TiboCheckIns />
      <TiboMemories />
    </div>
  );
}

type CheckInSettings = Pick<
  UserSettings,
  "tiboProactive" | "tiboMorningPlan" | "tiboMorningTime" | "tiboDeadlineNudges" | "tiboHabitCheck" | "tiboEveningTime"
>;

const clockLabel = (time: string, short = false) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    hour: "numeric",
    ...(short && minutes === 0 ? {} : { minute: "2-digit" }),
  }).format(new Date(Date.UTC(2000, 0, 1, hours, minutes)));
};

function TiboCheckIns() {
  const settings = useBootstrap()?.settings;
  const { save } = useSaveSetting();
  const [picked, setPicked] = useState<Partial<CheckInSettings>>({});
  const shown: CheckInSettings | undefined = settings && { ...settings, ...picked };
  const on = shown?.tiboProactive ?? false;

  const change = <K extends keyof CheckInSettings>(key: K, value: CheckInSettings[K], what: string) => {
    setPicked((current) => ({ ...current, [key]: value }));
    void save({ [key]: value } as SettingsPatch, what).then(() =>
      setPicked(({ [key]: _saved, ...rest }) => rest as Partial<CheckInSettings>),
    );
  };

  const kindSwitch = (key: "tiboMorningPlan" | "tiboDeadlineNudges" | "tiboHabitCheck", label: string) => (
    <Switch
      aria-label={label}
      checked={shown?.[key] ?? false}
      disabled={!shown || !on}
      onCheckedChange={(checked) => change(key, checked, label.toLowerCase())}
    />
  );

  const timeSelect = (
    key: "tiboMorningTime" | "tiboEveningTime",
    times: readonly string[],
    label: string,
    enabled: boolean,
  ) => (
    <Select
      value={shown?.[key]}
      disabled={!shown || !on || !enabled}
      onValueChange={(value) => change(key, value as CheckInSettings[typeof key], label.toLowerCase())}
    >
      <SelectTrigger size="sm" aria-label={label} className="w-28 tabular-nums">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-h-72">
        {times.map((time) => (
          <SelectItem key={time} value={time} className="tabular-nums">
            {clockLabel(time)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <Panel>
      <div className="flex flex-col gap-4 py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="font-medium">Tibo Proactivity</h2>
            <p className="text-sm text-muted-foreground">
              A few short check-ins a day, never while you're chatting. Each one counts as a request.
            </p>
          </div>
          <Switch
            aria-label="Tibo Proactivity"
            checked={on}
            disabled={!shown}
            onCheckedChange={(checked) => change("tiboProactive", checked, "check-ins")}
          />
        </div>
        {shown && on && <CheckInDay settings={shown} />}
      </div>
      <div className={cn("flex flex-col divide-y transition-opacity", !on && "opacity-55")}>
        <CheckInRow
          title="Morning plan"
          description="Your day, planned from your board."
          time={timeSelect("tiboMorningTime", TIBO_MORNING_TIMES, "Morning plan time", shown?.tiboMorningPlan ?? false)}
          toggle={kindSwitch("tiboMorningPlan", "Morning plan")}
        />
        <CheckInRow
          title="Deadline nudge"
          description={`At ${clockLabel(TIBO_DEADLINE_NUDGE_TIME)}, if something due today is still open.`}
          toggle={kindSwitch("tiboDeadlineNudges", "Deadline nudge")}
        />
        <CheckInRow
          title="Evening habit check"
          description="If habits are still due."
          time={timeSelect(
            "tiboEveningTime",
            TIBO_EVENING_TIMES,
            "Evening habit check time",
            shown?.tiboHabitCheck ?? false,
          )}
          toggle={kindSwitch("tiboHabitCheck", "Evening habit check")}
        />
      </div>
    </Panel>
  );
}

function CheckInRow({
  title,
  description,
  time,
  toggle,
}: {
  title: string;
  description: string;
  time?: ReactNode;
  toggle: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 py-3.5 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {time && <div className="max-sm:order-last max-sm:col-span-2">{time}</div>}
      <div className={cn("flex", !time && "sm:col-span-2 sm:justify-self-end")}>{toggle}</div>
    </div>
  );
}

const DAY_START = 5;
const DAY_END = 24;
const hourOf = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours + minutes / 60;
};

function CheckInDay({ settings }: { settings: CheckInSettings }) {
  const marks = [
    settings.tiboMorningPlan && { key: "morning", time: settings.tiboMorningTime, name: "morning plan", above: false },
    settings.tiboDeadlineNudges && {
      key: "deadline",
      time: TIBO_DEADLINE_NUDGE_TIME,
      name: "deadline nudge",
      above: true,
    },
    settings.tiboHabitCheck && { key: "evening", time: settings.tiboEveningTime, name: "habit check", above: false },
  ].filter((mark) => mark !== false);
  const description =
    marks.length === 0
      ? "Every kind of check-in is off."
      : `Tibo may write at ${marks.map((mark) => `${clockLabel(mark.time)} (${mark.name})`).join(", ")}.`;

  if (marks.length === 0) return <p className="text-sm text-muted-foreground">{description}</p>;
  return (
    <div role="img" aria-label={description} className="relative h-14 select-none">
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-check-in-track" />
      {marks.map((mark) => {
        const left = ((hourOf(mark.time) - DAY_START) / (DAY_END - DAY_START)) * 100;
        return (
          <div
            key={mark.key}
            aria-hidden="true"
            className="absolute top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center transition-[left] duration-300 motion-reduce:transition-none"
            style={{ left: `clamp(1.25rem, ${left}%, calc(100% - 1.25rem))` }}
          >
            <span
              className={cn(
                "absolute left-1/2 -translate-x-1/2 text-xs whitespace-nowrap text-muted-foreground tabular-nums",
                mark.above ? "bottom-4" : "top-4",
              )}
            >
              {clockLabel(mark.time, true)}
            </span>
            <span className="size-3 rounded-full bg-check-in-mark ring-3 ring-card" />
          </div>
        );
      })}
    </div>
  );
}

function TiboMemories() {
  return (
    <Panel>
      <div className="flex flex-col gap-0.5 py-4">
        <h2 id="tibo-memories" className="font-medium">
          Tibo's Memory of You
        </h2>
        <p className="text-sm text-muted-foreground">
          Things Tibo picked up from your chats. Edit anything that's off, or delete what you'd rather it forgot.
        </p>
      </div>
      <TiboMemoryList labelledBy="tibo-memories" />
    </Panel>
  );
}

const KNOB = 14;

function UsageMeter({ usage }: { usage: AiUsage }) {
  const { used, remaining, limit } = usage;
  const share = limit > 0 ? Math.min(used / limit, 1) : 1;
  const tone = remaining === 0 ? "empty" : share >= 0.8 ? "low" : "ok";
  const percent = used > 0 && share < 0.01 ? "<1" : String(Math.round(share * 100));
  const left = `${remaining} of ${limit} ${limit === 1 ? "request" : "requests"} left`;
  const [open, setOpen] = useState(false);
  return (
    <div className="flex w-full flex-col gap-2 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-muted-foreground">
          <span
            className={cn(
              "mr-1 text-2xl font-semibold text-foreground tabular-nums",
              tone === "low" && "text-usage-low",
              tone === "empty" && "text-usage-empty",
            )}
          >
            {percent}%
          </span>
          used
        </p>
        <p className="text-xs text-muted-foreground">{resetLine(usage)}</p>
      </div>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`${percent}% of Tibo requests used, ${left}`}
            onClick={(event) => {
              event.preventDefault();
              setOpen((was) => !was);
            }}
            className="group/usage -my-1 block w-full rounded-full py-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <div
              role="meter"
              aria-valuemin={0}
              aria-valuemax={limit}
              aria-valuenow={used}
              aria-valuetext={`${percent}% used, ${left}`}
              className="relative h-2 rounded-full bg-usage-track"
            >
              <div
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full bg-usage transition-[width]",
                  tone === "low" && "bg-usage-low",
                  tone === "empty" && "bg-usage-empty",
                )}
                style={{ width: `calc(${KNOB / 2}px + (100% - ${KNOB}px) * ${share})` }}
              />
              <div
                aria-hidden="true"
                className={cn(
                  "absolute top-1/2 -translate-1/2 rounded-full bg-usage transition-[left] group-focus-visible/usage:ring-3 group-focus-visible/usage:ring-ring/50",
                  tone === "low" && "bg-usage-low",
                  tone === "empty" && "bg-usage-empty",
                )}
                style={{
                  width: KNOB,
                  height: KNOB,
                  left: `calc(${KNOB / 2}px + (100% - ${KNOB}px) * ${share})`,
                }}
              />
            </div>
          </button>
        </TooltipTrigger>
        <TooltipContent>{left}</TooltipContent>
      </Tooltip>
      {tone === "empty" && (
        <p className="text-xs text-usage-empty">
          You've used this month's requests. Tibo can reply again once they reset.
        </p>
      )}
    </div>
  );
}

function AiUsageRow() {
  const { usage, failed } = useAiUsage();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <Row title="Tibo Requests this month">
      {usage ? (
        <UsageMeter usage={usage} />
      ) : (
        <p className="text-sm text-muted-foreground">{failed && mounted ? "Couldn't load your usage." : "Loading…"}</p>
      )}
    </Row>
  );
}

function AskPageSettings() {
  const { user } = Route.useRouteContext();
  const result = useAtomValue(askSettingsAtom);
  const settings = AsyncResult.isSuccess(result) ? result.value : undefined;
  const update = useUpdateAskSettings();
  const [saving, setSaving] = useState<string | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const mounted = useMounted();

  const save: AskSave = async (patch, what) => {
    setSaving(what);
    const exit = await update(patch);
    setSaving(null);
    if (Exit.isFailure(exit)) toast.error(failureMessage(exit, `Couldn't save ${what}.`));
    return exit;
  };

  if (AsyncResult.isFailure(result) && !settings && mounted) {
    return (
      <Panel>
        <p className="py-4 text-sm text-muted-foreground">Couldn't load your Ask page settings. Reload to try again.</p>
      </Panel>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <Panel>
        <Row
          inline
          id="ask-enabled"
          title="Ask page"
          description={
            <>
              When it's on, anyone can ask Tometo about you at{" "}
              <Link
                to="/@{$username}/ask"
                params={{ username: user.username }}
                className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                /@{user.username}/ask
                <ExternalLink aria-hidden="true" className="size-3" />
              </Link>
              . Tometo is your spokesperson: she answers only from what you give her below. You can preview the page
              while it's off.
            </>
          }
        >
          <Switch
            aria-labelledby="ask-enabled"
            checked={enabled ?? settings?.enabled ?? false}
            disabled={!settings}
            onCheckedChange={(value) => {
              setEnabled(value);
              void save({ enabled: value }, "your Ask page").then(() => setEnabled(null));
            }}
          />
        </Row>
      </Panel>
      {settings ? (
        <AskWriting settings={settings} saving={saving} save={save} />
      ) : (
        <Panel>
          <LoadingRows className="py-2" />
        </Panel>
      )}
      {settings && <AskPool settings={settings} saving={saving} save={save} />}
      <AskConversations />
    </div>
  );
}

type AskSave = (patch: AskSettingsPatch, what: string) => Promise<Exit.Exit<unknown, unknown>>;

const WRITING = "what Tometo knows";

function AskWriting({ settings, saving, save }: { settings: AskSettings; saving: string | null; save: AskSave }) {
  const [instructions, setInstructions] = useState(settings.instructions);
  const [context, setContext] = useState(settings.sharedContext);
  const dirty = instructions !== settings.instructions || context !== settings.sharedContext;
  const tooLong = instructions.length > ASK_INSTRUCTIONS_MAX_LENGTH || context.length > ASK_SHARED_CONTEXT_MAX_LENGTH;

  return (
    <Panel>
      <div className="flex flex-col gap-0.5 py-4">
        <h2 className="font-medium">What Tometo knows</h2>
        <p className="text-sm text-muted-foreground">
          Only what you write here is used. She can't see your tasks, habits, goals, notes, sessions, chats with Tibo or
          anything Tibo remembers. When something isn't covered, she says she doesn't know and points people to you.
        </p>
      </div>
      <AskField
        id="ask-instructions"
        title="Instructions"
        hint="How she should answer: the tone, what to point people to, and what not to discuss."
        placeholder="Be friendly and brief. For work requests, point people to my email. Don't discuss pricing."
        value={instructions}
        onChange={setInstructions}
        max={ASK_INSTRUCTIONS_MAX_LENGTH}
      />
      <AskField
        id="ask-context"
        title="What she can share"
        hint="The facts she answers from: what you do, what you're open to, when you're around, how to reach you."
        placeholder="I'm a product designer in Lisbon. Open to freelance work from March. Best reached at hello@example.com."
        value={context}
        onChange={setContext}
        max={ASK_SHARED_CONTEXT_MAX_LENGTH}
        rows={8}
      />
      <div className="flex items-center justify-end gap-2 py-3">
        {dirty && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setInstructions(settings.instructions);
              setContext(settings.sharedContext);
            }}
          >
            Discard changes
          </Button>
        )}
        <Button
          size="sm"
          disabled={!dirty || tooLong || saving === WRITING}
          onClick={() =>
            void save({ instructions, sharedContext: context }, WRITING).then((exit) => {
              if (Exit.isSuccess(exit)) {
                const saved = exit.value as AskSettings;
                setInstructions(saved.instructions);
                setContext(saved.sharedContext);
              }
            })
          }
        >
          {saving === WRITING ? "Saving…" : "Save"}
        </Button>
      </div>
      <AskFiles settings={settings} />
    </Panel>
  );
}

function AskField({
  id,
  title,
  hint,
  placeholder,
  value,
  onChange,
  max,
  rows = 4,
}: {
  id: string;
  title: string;
  hint: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  rows?: number;
}) {
  const over = value.length > max;
  return (
    <div className="flex flex-col gap-2 py-4">
      <div className="flex items-baseline justify-between gap-3">
        <Label htmlFor={id} className="font-medium">
          {title}
        </Label>
        <span className={cn("text-xs text-muted-foreground tabular-nums", over && "text-destructive")}>
          {value.length.toLocaleString()} / {max.toLocaleString()}
        </span>
      </div>
      <p id={`${id}-hint`} className="text-sm text-muted-foreground">
        {hint}
      </p>
      <Textarea
        id={id}
        aria-describedby={`${id}-hint`}
        aria-invalid={over || undefined}
        value={value}
        rows={rows}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="field-sizing-fixed max-h-96 resize-y"
      />
    </div>
  );
}

function AskFiles({ settings }: { settings: AskSettings }) {
  const { convert, add, remove } = useAskDocuments();
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [review, setReview] = useState<{ name: string; text: string; truncated: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const full = settings.documents.length >= ASK_DOCUMENTS_MAX;

  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > ASK_DOCUMENT_MAX_BYTES) return void toast.error(CONVERT_ERROR.too_large);
    setReading(file.name);
    const result = await convert(file);
    setReading(null);
    if (input.current) input.current.value = "";
    if (!result.ok) return void toast.error(CONVERT_ERROR[result.error]);
    setReview({ name: result.name, text: result.text, truncated: result.truncated });
  };

  const save = async () => {
    if (!review) return;
    setSaving(true);
    const exit = await add(review.name.trim() || "Document.pdf", review.text);
    setSaving(false);
    if (Exit.isFailure(exit)) return void toast.error(failureMessage(exit, "Couldn't save that file."));
    setReview(null);
    toast.success("Tometo can answer from it now.");
  };

  const drop = async (id: string) => {
    setRemoving(id);
    const exit = await remove(id);
    setRemoving(null);
    if (Exit.isFailure(exit)) toast.error(failureMessage(exit, "Couldn't remove that file."));
  };

  const over = (review?.text.length ?? 0) > ASK_DOCUMENT_MAX_LENGTH;
  return (
    <div className="flex flex-col py-1">
      <div className="flex flex-wrap items-start justify-between gap-3 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id="ask-files" className="font-medium">
            Files
          </h3>
          <p className="text-sm text-muted-foreground">
            Add a PDF, like your CV, and Tometo answers from its text too. Anything in it can be shared with visitors,
            so you'll review the text first and can remove what you'd rather keep private.
          </p>
        </div>
        <input
          ref={input}
          type="file"
          accept="application/pdf,.pdf"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => void pick(event.target.files?.[0])}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={full || reading !== null}
          onClick={() => input.current?.click()}
          title={full ? `Your Ask page can keep ${ASK_DOCUMENTS_MAX} files` : undefined}
        >
          {reading ? <Spinner /> : <FileUp />}
          {reading ? "Reading…" : "Add a PDF"}
        </Button>
      </div>
      {reading && (
        <p className="py-3 text-sm text-muted-foreground" role="status">
          Reading {reading}…
        </p>
      )}
      {settings.documents.length === 0 && !reading ? (
        <p className="pb-4 text-sm text-muted-foreground">No files yet. Up to {ASK_DOCUMENTS_MAX} PDFs, 4 MB each.</p>
      ) : (
        <ul aria-labelledby="ask-files" className="flex flex-col divide-y pb-2">
          {settings.documents.map((document) => (
            <li key={document.id} className="flex items-center gap-3 py-3">
              <FileText aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-1 flex-col">
                <p className="truncate text-sm font-medium">{document.name}</p>
                <p className="text-xs text-muted-foreground">
                  {document.text.length.toLocaleString()} characters, added{" "}
                  {document.createdAt.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-muted-foreground hover:text-destructive"
                aria-label={`Remove ${document.name}`}
                disabled={removing === document.id}
                onClick={() => void drop(document.id)}
              >
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={review !== null} onOpenChange={(open) => !open && !saving && setReview(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Check the text from {review?.name}</DialogTitle>
            <DialogDescription>
              This is what your Ask page will answer from, and visitors can be told any of it. Remove anything private,
              like a phone number or address, before you save.
            </DialogDescription>
          </DialogHeader>
          {review?.truncated && (
            <p className="rounded-lg bg-muted px-3 py-2 text-sm">
              It was long, so only the first {ASK_DOCUMENT_MAX_LENGTH.toLocaleString()} characters are kept.
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <Label htmlFor="ask-file-text">Text</Label>
              <span className={cn("text-xs text-muted-foreground tabular-nums", over && "text-destructive")}>
                {(review?.text.length ?? 0).toLocaleString()} / {ASK_DOCUMENT_MAX_LENGTH.toLocaleString()}
              </span>
            </div>
            <Textarea
              id="ask-file-text"
              value={review?.text ?? ""}
              aria-invalid={over || undefined}
              onChange={(event) => setReview((current) => current && { ...current, text: event.target.value })}
              className="field-sizing-fixed h-[min(22rem,50dvh)] resize-y"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={saving} onClick={() => setReview(null)}>
              Cancel
            </Button>
            <Button disabled={saving || over || !review?.text.trim()} onClick={() => void save()}>
              {saving ? "Saving…" : "Save file"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const POOL_OPTIONS = [5, 10, 25, 50].filter((value) => value <= ASK_MONTHLY_ANSWER_CAP_MAX);
const POOL = "the answers for logged-out visitors";

function AnswerMeter({
  who,
  used,
  cap,
  resetsAt,
}: {
  who: "Signed-in" | "Logged-out";
  used: number;
  cap: number;
  resetsAt: Date;
}) {
  const shown = Math.min(used, cap);
  return (
    <div className="flex flex-col gap-2">
      <div
        role="meter"
        aria-label={`${who} answers used this month`}
        aria-valuemin={0}
        aria-valuemax={cap}
        aria-valuenow={shown}
        className="h-1.5 overflow-hidden rounded-full bg-usage-track"
      >
        <div className="h-full rounded-full bg-usage" style={{ width: `${(shown / cap) * 100}%` }} />
      </div>
      <p className="flex justify-between gap-3 text-xs text-muted-foreground">
        <span className={cn(shown >= cap && "text-usage-empty")}>
          {shown >= cap
            ? `All used this month: ${who.toLowerCase()} visitors see “unavailable right now”`
            : `${shown} of ${cap} used this month`}
        </span>
        <span className="shrink-0">
          Resets {resetsAt.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
        </span>
      </p>
    </div>
  );
}

function AskPool({ settings, saving, save }: { settings: AskSettings; saving: string | null; save: AskSave }) {
  const [picked, setPicked] = useState<number | null>(null);
  const cap = picked ?? settings.monthlyAnswerCap;
  const options = POOL_OPTIONS.includes(cap) ? POOL_OPTIONS : [...POOL_OPTIONS, cap].sort((a, b) => a - b);
  return (
    <Panel>
      <Row
        title="Answers for signed-in visitors"
        description="People with an account share these each month, and your own test questions count too. Asking never uses anyone's AI requests."
      >
        <AnswerMeter
          who="Signed-in"
          used={settings.signedInUsed}
          cap={ASK_SIGNED_IN_MONTHLY_ANSWERS}
          resetsAt={settings.resetsAt}
        />
      </Row>
      <Row
        id="ask-pool"
        title="Answers for logged-out visitors"
        description="People who aren't signed in share this many answers each month."
      >
        <div className="flex flex-col gap-2">
          <Select
            value={String(cap)}
            disabled={saving === POOL}
            onValueChange={(value) => {
              const next = Number(value);
              setPicked(next);
              void save({ monthlyAnswerCap: next }, POOL).then(() => setPicked(null));
            }}
          >
            <SelectTrigger aria-labelledby="ask-pool" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((value) => (
                <SelectItem key={value} value={String(value)}>
                  {value} a month
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <AnswerMeter who="Logged-out" used={settings.poolUsed} cap={cap} resetsAt={settings.resetsAt} />
        </div>
      </Row>
    </Panel>
  );
}

const askedAt = (date: Date) =>
  date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function AskConversations() {
  const result = useAtomValue(askConversationsAtom);
  const [openId, setOpenId] = useState<string | null>(null);
  const conversations = AsyncResult.isSuccess(result) ? result.value : undefined;
  const mounted = useMounted();
  return (
    <Panel className="divide-y-0">
      <div className="flex flex-col gap-0.5 py-4">
        <h2 id="ask-conversations" className="font-medium">
          Recent conversations
        </h2>
        <p className="text-sm text-muted-foreground">
          What people asked Tometo, kept for {ASK_QUESTION_RETENTION_DAYS} days. If she said she didn't know, add the
          answer above.
        </p>
      </div>
      {!conversations ? (
        AsyncResult.isFailure(result) && mounted ? (
          <p className="pb-5 text-sm text-muted-foreground">Couldn't load your conversations. Reload to try again.</p>
        ) : (
          <ul aria-label="Loading conversations" className="flex flex-col gap-2 pb-5">
            {[0, 1].map((row) => (
              <li
                key={row}
                className="flex items-center gap-3 rounded-xl border border-bubble-tibo-border/70 bg-bubble-tibo/60 p-3"
              >
                <Skeleton className="size-9 rounded-full" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-3.5 w-4/5" />
                </div>
              </li>
            ))}
          </ul>
        )
      ) : conversations.length === 0 ? (
        <p className="pb-5 text-sm text-muted-foreground">No questions yet. Share your Ask page link to get some.</p>
      ) : (
        <ul aria-labelledby="ask-conversations" className="flex flex-col gap-2 pb-5">
          {conversations.map((conversation) => (
            <AskConversationRow
              key={conversation.id}
              conversation={conversation}
              open={conversation.id === openId}
              onOpenChange={(open) => setOpenId(open ? conversation.id : null)}
            />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function AskConversationRow({
  conversation: { asker, exchanges },
  open,
  onOpenChange,
}: {
  conversation: AskConversation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const first = exchanges[0];
  const last = exchanges.at(-1);
  if (!first || !last) return null;
  const name = asker?.name ?? "Logged-out visitor";
  const count = exchanges.length === 1 ? "1 question" : `${exchanges.length} questions`;
  return (
    <li>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogTrigger className="flex w-full items-center gap-3 rounded-xl border border-bubble-tibo-border/70 bg-bubble-tibo/60 p-3 text-left shadow-sm transition-colors outline-none hover:bg-bubble-tibo focus-visible:ring-2 focus-visible:ring-ring">
          <AskerAvatar asker={asker} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="truncate text-sm font-semibold">{name}</span>
              {asker && <span className="truncate text-xs text-muted-foreground">@{asker.username}</span>}
            </span>
            <span className="truncate text-sm text-foreground/80">{first.question}</span>
            <span className="flex justify-between gap-3 text-xs text-muted-foreground">
              <span>{count}</span>
              <time dateTime={last.createdAt.toISOString()} className="shrink-0 whitespace-nowrap">
                {askedAt(last.createdAt)}
              </time>
            </span>
          </span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </DialogTrigger>
        <DialogContent className="flex max-h-[min(85dvh,44rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
          <DialogHeader className="flex-row items-center gap-3 border-b p-4 pr-12">
            <AskerAvatar asker={asker} />
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle className="flex min-w-0 items-baseline gap-1.5 leading-tight">
                {asker ? (
                  <Link
                    to="/@{$username}"
                    params={{ username: asker.username }}
                    className="flex min-w-0 items-baseline gap-1.5 rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="truncate">{name}</span>
                    <span className="truncate text-xs font-normal text-muted-foreground">@{asker.username}</span>
                  </Link>
                ) : (
                  name
                )}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {count}, {askedAt(first.createdAt)}
              </DialogDescription>
            </div>
          </DialogHeader>
          <AskTranscript
            exchanges={exchanges}
            className="min-h-0 flex-1 px-4 py-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        </DialogContent>
      </Dialog>
    </li>
  );
}

function AskerAvatar({ asker }: { asker: AskConversation["asker"] }) {
  if (asker) return <PersonAvatar person={asker} className="ring-2 ring-bubble-tibo-border" />;
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-full bg-tibo-soft text-tibo-foreground">
      <UserRound aria-hidden="true" className="size-4" />
    </span>
  );
}

function Account() {
  const { user } = Route.useRouteContext();
  const [open, setOpen] = useState(false);

  return (
    <Panel>
      <Row inline title="Delete your account" description="Deletes everything. This can't be undone.">
        <Button variant="destructive" onClick={() => setOpen(true)}>
          Delete account
        </Button>
      </Row>
      <DeleteAccountDialog username={user.username} open={open} onOpenChange={setOpen} />
    </Panel>
  );
}

function DeleteAccountDialog({
  username,
  open,
  onOpenChange,
}: {
  username: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const run = useRun();
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().replace(/^@/, "").toLowerCase() === username.toLowerCase();

  const remove = async () => {
    if (!matches || deleting) return;
    setDeleting(true);
    setError(null);
    const exit = await run(ApiClient.use((client) => client("DeleteAccount", { confirmUsername: typed })));
    if (Exit.isFailure(exit)) {
      setDeleting(false);
      setError(failureMessage(exit, "Couldn't delete your account."));
      return;
    }
    await authClient.signOut().catch(() => undefined);
    window.location.assign("/");
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (deleting) return;
        onOpenChange(next);
        if (!next) {
          setTyped("");
          setError(null);
        }
      }}
    >
      <AlertDialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void remove();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            <AlertDialogDescription>
              Everything you've added is deleted for good. This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="confirm-username">Type {username} to confirm</Label>
            <Input
              id="confirm-username"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={deleting}
              aria-invalid={error ? true : undefined}
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel type="button" disabled={deleting}>
              Keep my account
            </AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={!matches || deleting}>
              {deleting ? "Deleting…" : "Delete account"}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
