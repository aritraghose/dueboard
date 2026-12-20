import { ClientOnly, useRouterState } from "@tanstack/react-router";
import { type LucideIcon, XIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { TiboMark } from "@/components/tibo-mark";
import { Button } from "@/components/ui/button";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { useIsMobile } from "@/hooks/use-mobile";
import { TiboContext, useTibo, useTiboThread } from "@/hooks/use-tibo";
import { createTiboStore } from "@/lib/tibo-store";
import { cn } from "@/lib/utils";

const TiboConnection = lazy(() =>
  import("@/components/tibo-connection").then((module) => ({ default: module.TiboConnection })),
);

const TiboThread = lazy(() => import("@/components/tibo-thread").then((module) => ({ default: module.TiboThread })));

export function TiboProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [store] = useState(createTiboStore);
  const onInbox = useRouterState({ select: (state) => state.location.pathname === "/inbox" });
  const active = open || onInbox;
  const value = useMemo(() => ({ open, setOpen, store }), [open, store]);
  return (
    <TiboContext.Provider value={value}>
      {children}
      {active && (
        <ClientOnly>
          <Suspense fallback={null}>
            <TiboConnection userId={userId} store={store} />
          </Suspense>
        </ClientOnly>
      )}
      <TiboSheet open={open} onOpenChange={setOpen} />
    </TiboContext.Provider>
  );
}

function UnreadDot({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("size-2.5 rounded-full bg-tibo-unread ring-2 ring-background", className)} />
  );
}

export function TiboButton() {
  const { open, setOpen } = useTibo();
  const { unread } = useTiboThread();
  const [spins, setSpins] = useState(0);
  return (
    <Button
      className="relative h-8 gap-1.5 rounded-full bg-tibo pr-3 pl-1.5 text-tibo-foreground shadow-sm hover:bg-tibo/85 max-sm:pr-1.5"
      aria-label={unread ? "Open Tibo, new message" : "Open Tibo"}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => {
        setSpins((n) => n + 1);
        setOpen(true);
      }}
    >
      <TiboMark spin={spins} className="size-6" />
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
  const { unread } = useTiboThread();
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
    <div className="flex flex-1 items-center justify-center">
      <Spinner />
    </div>
  );
}
