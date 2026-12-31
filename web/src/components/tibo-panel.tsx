import { ClientOnly, useRouterState } from "@tanstack/react-router";
import { type LucideIcon, XIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { CharacterLoading } from "@/components/character-loading";
import { CallBar, CallScreen } from "@/components/tibo-call";
import { TiboMark } from "@/components/tibo-mark";
import { Button } from "@/components/ui/button";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSuppressTiboUnread } from "@/hooks/use-notifications";
import { TiboContext, useTibo, useTiboCall, useTiboFace, useTiboUnread } from "@/hooks/use-tibo";
import { isDemo } from "@/lib/demo";
import { createTiboCalls } from "@/lib/tibo-call";
import { createTiboStore, type TiboStore } from "@/lib/tibo-store";
import { cn } from "@/lib/utils";

const AWAITING_REPLY_TIMEOUT_MS = 60_000;

const TiboConnection = lazy(() =>
  isDemo()
    ? import("@/demo/tibo-connection").then((module) => ({ default: module.DemoTiboConnection }))
    : import("@/components/tibo-connection").then((module) => ({ default: module.TiboConnection })),
);

const TiboThread = lazy(() => import("@/components/tibo-thread").then((module) => ({ default: module.TiboThread })));

export function TiboProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  // Made together: a store tells one `TiboCalls` about its calls.
  const [{ store, calls }] = useState(() => {
    const store = createTiboStore();
    return { store, calls: createTiboCalls(store) };
  });
  const value = useMemo(() => ({ open, setOpen, store, calls }), [open, store, calls]);
  useEffect(() => {
    // Leaving the page or signing out hangs up.
    window.addEventListener("pagehide", calls.hangUp);
    return () => {
      window.removeEventListener("pagehide", calls.hangUp);
      calls.hangUp();
    };
  }, [calls]);
  return (
    <TiboContext.Provider value={value}>
      {children}
      <TiboConnectionGate open={open} userId={userId} store={store} />
      <TiboSheet open={open} onOpenChange={setOpen} />
      <CallScreen />
      <FloatingCallBar />
    </TiboContext.Provider>
  );
}

/** Follows the user around the app. Where the chat is open, the bar sits in it instead. */
function FloatingCallBar() {
  const { open } = useTibo();
  // The page on screen, not the one being opened.
  const onInbox = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname === "/inbox",
  });
  if (open || onInbox) return null;
  return (
    <CallBar className="fixed right-20 bottom-[calc(6.25rem+env(safe-area-inset-bottom))] left-3 z-40 md:right-4 md:bottom-4 md:left-auto md:w-80" />
  );
}

function TiboConnectionGate({ open, userId, store }: { open: boolean; userId: string; store: TiboStore }) {
  const onInbox = useRouterState({ select: (state) => state.location.pathname === "/inbox" });
  const awaitingReply = useSyncExternalStore(
    store.subscribe,
    () => store.getState().awaitingReply,
    () => false,
  );
  const calling = useTiboCall() !== null;
  const suppressUnread = useSuppressTiboUnread();

  useEffect(() => {
    store.onRead(suppressUnread);
    return () => store.onRead(undefined);
  }, [store, suppressUnread]);

  useEffect(() => {
    if (open || onInbox) suppressUnread();
  }, [open, onInbox, suppressUnread]);

  useEffect(() => {
    if (open || onInbox || !awaitingReply) return;
    const timer = setTimeout(() => store.clearAwaitingReply(), AWAITING_REPLY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [open, onInbox, awaitingReply, store]);

  if (!open && !onInbox && !awaitingReply && !calling) return null;
  return (
    <ClientOnly>
      <Suspense fallback={null}>
        <TiboConnection userId={userId} store={store} />
      </Suspense>
    </ClientOnly>
  );
}

function UnreadDot({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("size-2.5 rounded-full bg-tibo-unread ring-2 ring-background", className)} />
  );
}

export function TiboButton() {
  const { open, setOpen } = useTibo();
  const unread = useTiboUnread();
  const face = useTiboFace();
  return (
    <Button
      className="relative h-8 gap-1.5 rounded-full bg-tibo pr-3 pl-1.5 text-tibo-foreground shadow-sm hover:bg-tibo/85 max-sm:pr-1.5"
      aria-label={unread ? "Open Tibo, new message" : "Open Tibo"}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => {
        setOpen(true);
      }}
    >
      <TiboMark face={face} className="size-6" />
      <span className="max-sm:sr-only">Tibo</span>
      {unread && <UnreadDot className="absolute -top-0.5 -right-0.5" />}
    </Button>
  );
}

export { UnreadDot };

export function NavIcon({ to, icon: Icon }: { to: string; icon: LucideIcon }) {
  if (to !== "/inbox") return <Icon />;
  return <InboxIcon icon={Icon} />;
}

function InboxIcon({ icon: Icon }: { icon: LucideIcon }) {
  const unread = useTiboUnread();
  return (
    <span className="relative inline-flex shrink-0">
      <Icon />
      {unread && (
        <>
          <UnreadDot className="absolute -top-0.5 -right-1 size-2! ring-[1.5px]!" />
          <span className="sr-only">, new message from Tibo</span>
        </>
      )}
    </span>
  );
}

function TiboSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const isMobile = useIsMobile();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isMobile ? "bottom" : "right"}
        showCloseButton={false}
        data-tibo-panel=""
        className={
          "gap-0 overflow-hidden rounded-3xl border p-0 shadow-xl " +
          "data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-auto data-[side=right]:w-[calc(100%-1.5rem)] data-[side=right]:sm:max-w-md " +
          "data-[side=bottom]:inset-x-2 data-[side=bottom]:bottom-[calc(0.5rem+env(safe-area-inset-bottom))] data-[side=bottom]:h-[min(85dvh,44rem)]"
        }
      >
        <SheetTitle className="sr-only">Tibo</SheetTitle>
        <SheetDescription className="sr-only">Chat with Tibo, your planning friend.</SheetDescription>
        {isMobile && (
          <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/30" />
        )}
        {open && (
          <ClientOnly fallback={<PanelLoading />}>
            <Suspense fallback={<PanelLoading />}>
              <TiboThread
                className="h-full min-h-0 flex-1 bg-popover"
                onNavigate={() => onOpenChange(false)}
                headerEnd={
                  <SheetClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="Close Tibo">
                      <XIcon />
                    </Button>
                  </SheetClose>
                }
              />
            </Suspense>
          </ClientOnly>
        )}
      </SheetContent>
    </Sheet>
  );
}

function PanelLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col pb-23">
      <CharacterLoading character="tibo" label="Finding where we left off…" className="pt-24" />
    </div>
  );
}
