import { useEffect } from "react";
import { rememberSimplifiedNow } from "@/lib/simplified-now";
import { useBootstrap } from "./use-bootstrap.ts";

/** The saved setting, or this browser's last known value until settings load. */
export function useSimplifiedNow(hint: boolean): boolean {
  const saved = useBootstrap()?.settings.simplifiedNow;
  useEffect(() => {
    if (saved !== undefined) rememberSimplifiedNow(saved);
  }, [saved]);
  return saved ?? hint;
}
