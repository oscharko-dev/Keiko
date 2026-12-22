import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from "react";

function atEnd(region: HTMLElement): boolean {
  return region.scrollHeight - region.clientHeight - region.scrollTop <= 1;
}

/**
 * Keeps the composer where it is while the dock above it grows. The dock is anchored to the bottom
 * of the window, so growth moves its top edge until the transcript is at its minimum height; from
 * there on it scrolls, and a longer status line would push the controls away under the pointer. The
 * dock therefore stays at its end, unless the person scrolled up or a decision has to be read first.
 */
export function useDockEnd(pendingDecisionKey: string | undefined): RefCallback<HTMLElement> {
  const [region, setRegion] = useState<HTMLElement | null>(null);
  const following = useRef(true);
  const deciding = useRef(pendingDecisionKey !== undefined);
  const place = useRef(0);
  const attach = useCallback((node: HTMLElement | null): void => setRegion(node), []);
  useLayoutEffect(() => {
    if (region === null) return;
    region.scrollTop = pendingDecisionKey === undefined ? region.scrollHeight : 0;
    place.current = region.scrollTop;
    deciding.current = pendingDecisionKey !== undefined;
    // A decision that fits the dock is at its start and at its end at once: it keeps its start.
    following.current = !deciding.current;
  }, [region, pendingDecisionKey]);
  useEffect(() => {
    if (region === null || typeof ResizeObserver === "undefined") return undefined;
    // A scroll is reported a frame late, when the dock may have grown again: only a move up is a
    // person leaving the end.
    const onScroll = (): void => {
      const movedUp = region.scrollTop < place.current;
      place.current = region.scrollTop;
      if (movedUp || atEnd(region)) following.current = atEnd(region);
    };
    const observer = new ResizeObserver(() => {
      if (following.current) region.scrollTop = region.scrollHeight;
      else if (!deciding.current) following.current = atEnd(region);
      place.current = region.scrollTop;
    });
    observer.observe(region);
    for (const part of region.children) observer.observe(part);
    region.addEventListener("scroll", onScroll, { passive: true });
    return (): void => {
      observer.disconnect();
      region.removeEventListener("scroll", onScroll);
    };
  }, [region]);
  return attach;
}
