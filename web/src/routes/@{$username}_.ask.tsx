import type { Person } from "@dueboard/api/rpc";
import { useAtomValue } from "@effect/atom-react";
import { ClientOnly, createFileRoute, Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { UserRoundXIcon } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { AskThread, HeaderPill, ProfileButton } from "@/components/ask-thread";
import { CharacterLoading } from "@/components/character-loading";
import { NotificationsButton } from "@/components/notifications-button";
import { PageEmpty } from "@/components/page";
import { PublicFrame } from "@/components/public-frame";
import { TometoMark } from "@/components/tometo-mark";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { askPageAtom } from "@/hooks/use-ask";
import { useMounted } from "@/hooks/use-mounted";
import { useSocialActions } from "@/hooks/use-social";
import { canonical, seo } from "@/lib/seo";
import { lastCheckedUser, type OnboardedUser, rememberCheckedUser } from "@/lib/session-cache";
import { readSidebarOpen } from "@/lib/sidebar-state";
import { getSessionUser } from "../session.ts";

export const Route = createFileRoute("/@{$username}_/ask")({
  beforeLoad: async ({ cause }): Promise<{ user: OnboardedUser | null; sidebarOpen: boolean }> => {
    const checked = lastCheckedUser();
    if (cause === "stay" && checked) return { user: checked, sidebarOpen: readSidebarOpen() };
    const session = await getSessionUser().catch(() => null);
    const user = session?.username ? { ...session, username: session.username } : null;
    if (user) rememberCheckedUser(user);
    return { user, sidebarOpen: readSidebarOpen() };
  },
  head: ({ params }) => {
    const username = params.username.toLowerCase();
    const path = `/@${username}/ask`;
    return {
      meta: seo({
        title: `Ask @${username} · Dueboard`,
        description: `Ask @${username} a question. Tometo answers for them from what they chose to share.`,
        path,
        noindex: true,
      }),
      links: [canonical(path)],
    };
  },
  staticData: { topBar: { tibo: false, notifications: false } },
  component: AskRoute,
});

function AskRoute() {
  const { user, sidebarOpen } = Route.useRouteContext();
  const { username } = Route.useParams();
  if (user) {
    return (
      <AppShell user={user} sidebarOpen={sidebarOpen}>
        <AskView
          username={username.toLowerCase()}
          signedIn
          height="h-[calc(100dvh-6.375rem-env(safe-area-inset-bottom))] md:h-[calc(100dvh-0.75rem)]"
        />
      </AppShell>
    );
  }
  return (
    <PublicFrame>
      <AskView username={username.toLowerCase()} signedIn={false} height="h-[calc(100dvh-6rem)]" />
    </PublicFrame>
  );
}

function AskView({ username, signedIn, height }: { username: string; signedIn: boolean; height: string }) {
  const result = useAtomValue(askPageAtom(username));
  const { reload } = useSocialActions();
  const mounted = useMounted();

  if (AsyncResult.isFailure(result) && mounted) {
    const error = Cause.squash(result.cause) as { _tag?: string } | undefined;
    const missing = error?._tag === "UserNotFound" || error?._tag === "InvalidInput";
    return (
      <main className="flex flex-1 flex-col px-3">
        <PageEmpty
          icon={UserRoundXIcon}
          title={missing ? "This Ask page isn't available" : "Couldn't load this Ask page"}
          description={
            missing
              ? `There's no one called @${username}, or you can't see their page.`
              : "Check your connection, then try again."
          }
        >
          {missing ? (
            <Button asChild variant="outline">
              <Link to={signedIn ? "/now" : "/"}>{signedIn ? "Back to Now" : "Go to Dueboard"}</Link>
            </Button>
          ) : (
            <Button variant="outline" onClick={() => void reload()}>
              Try again
            </Button>
          )}
        </PageEmpty>
      </main>
    );
  }

  const page = AsyncResult.isSuccess(result) ? result.value : undefined;
  if (page && !page.available) return <Unavailable person={page.person} />;

  return (
    <main className="flex flex-1 flex-col pt-1.5">
      <h1 className="sr-only">Ask @{username}</h1>
      <ClientOnly fallback={<div className={height} />}>
        {page ? (
          <AskThread
            page={page}
            signedIn={signedIn}
            className={`${height} min-h-96 text-foreground`}
            headerEnd={
              <>
                <HeaderPill className="border-primary/40 dark:border-bubble-tibo-border">
                  <ProfileButton person={page.person} />
                </HeaderPill>
                {signedIn && (
                  <HeaderPill>
                    <NotificationsButton />
                  </HeaderPill>
                )}
              </>
            }
          />
        ) : (
          // Padded like the thread's header and composer, so Tometo stays put when it takes over.
          <div className={`${height} flex min-h-96 flex-col pb-23`}>
            <CharacterLoading character="tometo" label="Finding your questions…" className="pt-24" />
          </div>
        )}
      </ClientOnly>
    </main>
  );
}

function Unavailable({ person }: { person: Person }) {
  const name = person.name.trim().split(/\s+/)[0] || `@${person.username}`;
  return (
    <main className="flex flex-1 flex-col px-3">
      <Empty className="min-h-80 flex-1">
        <EmptyHeader>
          <EmptyMedia>
            <TometoMark className="size-12" />
          </EmptyMedia>
          <EmptyTitle className="text-base">{name} hasn't put me on the job yet</EmptyTitle>
          <EmptyDescription>
            I'm Tometo. I answer questions for people, but {name} hasn't set me up for it. You can still visit their
            profile.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild variant="outline">
            <Link to="/@{$username}" params={{ username: person.username }}>
              View {name}'s profile
            </Link>
          </Button>
        </EmptyContent>
      </Empty>
    </main>
  );
}
