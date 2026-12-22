import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from "react";

function atEnd(region: HTMLElement): boolean {
  return region.scrollHeight - region.clientHeight - region.scrollTop <= 1;
}

// A smooth scroll answers a key or a wheel step within this time.
const GESTURE_MS = 500;
const SCROLL_KEYS = new Set(["Tab", "PageUp", "PageDown", "Home", "End"]);
const CARET_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** Whether a key can scroll the dock. An arrow does so through the draft's caret; elsewhere it is a control's. */
function scrollsByKey(event: KeyboardEvent): boolean {
  if (SCROLL_KEYS.has(event.key)) return true;
  return CARET_KEYS.has(event.key) && event.target instanceof HTMLTextAreaElement;
}

interface Watch {
  /** Whether what is watched can have caused this scroll. */
  readonly explains: (scroll: Event) => boolean;
  readonly stop: () => void;
}

/**
 * Notes that the region's content changed since the last painted frame. A browser reports a scroll
 * at the start of a frame, ahead of the animation callback that clears the note.
 */
function watchContent(region: HTMLElement): Watch {
  let frame: number | undefined;
  const observer = new MutationObserver(() => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined;
    });
  });
  observer.observe(region, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ["class", "hidden", "style"],
  });
  return {
    explains: () => frame !== undefined,
    stop: (): void => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
}

/** Notes a person's own means to scroll the region: wheel, touch, keys, its scrollbar, a text selection. */
function watchGestures(region: HTMLElement): Watch {
  let until = 0;
  let held = false;
  const step = (event: Event): void => {
    until = event.timeStamp + GESTURE_MS;
  };
  const key = (event: KeyboardEvent): void => {
    if (scrollsByKey(event)) step(event);
  };
  const press = (event: Event): void => {
    held = event.target === region || event.target instanceof HTMLTextAreaElement;
  };
  // Not every browser reports that a scrollbar was let go; the next free move of the pointer tells.
  const move = (event: PointerEvent): void => {
    if (event.buttons === 0) held = false;
  };
  const release = (): void => {
    held = false;
  };
  const listening = new AbortController();
  const { signal } = listening;
  region.addEventListener("wheel", step, { passive: true, signal });
  region.addEventListener("touchmove", step, { passive: true, signal });
  region.addEventListener("keydown", key, { signal });
  region.addEventListener("pointerdown", press, { signal });
  window.addEventListener("pointermove", move, { passive: true, signal });
  window.addEventListener("pointerup", release, { signal });
  window.addEventListener("pointercancel", release, { signal });
  return {
    explains: (scroll) => held || scroll.timeStamp <= until,
    stop: (): void => {
      listening.abort();
    },
  };
}

/**
 * Keeps the composer where it is while the dock above it grows. The dock is anchored to the bottom
 * of the window, so growth moves its top edge until the transcript is at its minimum height; from
 * there on it scrolls, and a longer status line would push the controls away under the pointer. The
 * dock therefore stays at its end, unless the person scrolled up or a decision has to be read first.
 * A browser also scrolls by itself: it pulls the dock up when a line leaves, even one that is back
 * within the same frame. A move up that comes with changed content and without a person's gesture is
 * therefore undone. Any other one stays, such as a search in the page or a screen reader's.
 */
export function useDockEnd(pendingDecisionKey: string | undefined): RefCallback<HTMLElement> {
  const [region, setRegion] = useState<HTMLElement | null>(null);
  const following = useRef(true);
  const deciding = useRef(pendingDecisionKey !== undefined);
  const top = useRef(0);
  const attach = useCallback((node: HTMLElement | null): void => setRegion(node), []);
  useLayoutEffect(() => {
    if (region === null) return;
    region.scrollTop = pendingDecisionKey === undefined ? region.scrollHeight : 0;
    top.current = region.scrollTop;
    deciding.current = pendingDecisionKey !== undefined;
    // A decision that fits the dock is at its start and at its end at once: it keeps its start.
    following.current = !deciding.current;
  }, [region, pendingDecisionKey]);
  useEffect(() => {
    if (region === null || typeof ResizeObserver === "undefined") return undefined;
    const gestures = watchGestures(region);
    const content = watchContent(region);
    // A scroll is reported a frame late, when the dock may have grown again: only a move up leaves it.
    const onScroll = (event: Event): void => {
      const movedUp = region.scrollTop < top.current;
      if (atEnd(region)) following.current = true;
      else if (movedUp && (gestures.explains(event) || !content.explains(event)))
        following.current = false;
      if (following.current) region.scrollTop = region.scrollHeight;
      top.current = region.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      if (following.current) region.scrollTop = region.scrollHeight;
      else if (!deciding.current) following.current = atEnd(region);
      top.current = region.scrollTop;
    });
    observer.observe(region);
    for (const part of region.children) observer.observe(part);
    region.addEventListener("scroll", onScroll, { passive: true });
    return (): void => {
      observer.disconnect();
      gestures.stop();
      content.stop();
      region.removeEventListener("scroll", onScroll);
    };
  }, [region]);
  return attach;
}
