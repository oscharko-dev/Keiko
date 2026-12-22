import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from "react";

function atEnd(region: HTMLElement): boolean {
  return region.scrollHeight - region.clientHeight - region.scrollTop <= 1;
}

function placeOf(region: HTMLElement): { readonly top: number; readonly height: number } {
  return { top: region.scrollTop, height: region.scrollHeight };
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
  const place = useRef({ top: 0, height: 0 });
  const attach = useCallback((node: HTMLElement | null): void => setRegion(node), []);
  useLayoutEffect(() => {
    if (region === null) return;
    region.scrollTop = pendingDecisionKey === undefined ? region.scrollHeight : 0;
    place.current = placeOf(region);
    deciding.current = pendingDecisionKey !== undefined;
    // A decision that fits the dock is at its start and at its end at once: it keeps its start.
    following.current = !deciding.current;
  }, [region, pendingDecisionKey]);
  useEffect(() => {
    if (region === null || typeof ResizeObserver === "undefined") return undefined;
    // A scroll is reported a frame late, when the dock may have grown again: only a move up is a
    // person leaving the end. A move over content that changed its height is the browser's own: it
    // pulls the dock up when something in it shrinks, and the size observer puts it back.
    const onScroll = (): void => {
      const before = place.current;
      place.current = placeOf(region);
      if (atEnd(region)) following.current = true;
      else if (place.current.height === before.height && place.current.top < before.top)
        following.current = false;
    };
    const observer = new ResizeObserver(() => {
      if (following.current) region.scrollTop = region.scrollHeight;
      else if (!deciding.current) following.current = atEnd(region);
      place.current = placeOf(region);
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
