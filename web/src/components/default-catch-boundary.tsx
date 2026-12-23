import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { BackOrHomeButton, StatusPage } from "@/components/status-page";
import { Button } from "@/components/ui/button";

export function DefaultCatchBoundary({ error }: ErrorComponentProps) {
  const router = useRouter();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <StatusPage
      title="This page didn't load"
      description="Something went wrong on our side. Try again, and if it keeps happening, reload the page."
    >
      <Button onClick={() => router.invalidate()}>Try again</Button>
      <BackOrHomeButton />
    </StatusPage>
  );
}
