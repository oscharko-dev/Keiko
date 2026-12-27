import { useEffect, useState } from "react";
import type { JourneyOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-journey-outcome";

/** Each independent evidence lease can expire before the overall lifecycle observation. */
export function useJourneyClock(outcome: JourneyOutcome): number {
  return useEvidenceClock(
    Date.parse(outcome.expiresAt),
    outcome.readiness ? Date.parse(outcome.readiness.expiresAt) : undefined,
    outcome.description ? Date.parse(outcome.description.expiresAt) : undefined,
  );
}

/** Each deadline is the first invalid millisecond. Waking a view never requests a new proof. */
export function useEvidenceClock(primary?: number, secondary?: number, tertiary?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const deadlines = [primary, secondary, tertiary].filter(
      (value): value is number => value !== undefined && Number.isFinite(value),
    );
    if (deadlines.length === 0) return;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const wake = (): void => {
      globalThis.clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const next = Math.min(...deadlines.filter((value) => value > current));
      if (Number.isFinite(next)) {
        timer = globalThis.setTimeout(wake, Math.min(next - current, 2_147_483_647));
      }
    };
    // A deadline may have passed between render and subscription.
    timer = globalThis.setTimeout(wake, 0);
    document.addEventListener("visibilitychange", wake);
    globalThis.addEventListener("pageshow", wake);
    globalThis.addEventListener("focus", wake);
    return (): void => {
      globalThis.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      globalThis.removeEventListener("pageshow", wake);
      globalThis.removeEventListener("focus", wake);
    };
  }, [primary, secondary, tertiary]);
  // Browser timers may be suspended while the tab is hidden.
  return Math.max(now, Date.now());
}
