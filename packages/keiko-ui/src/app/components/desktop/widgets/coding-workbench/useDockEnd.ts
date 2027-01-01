import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from "react";

function atEnd(region: HTMLElement): boolean {
  return region.scrollHeight - region.clientHeight - region.scrollTop <= 1;
}

// A smooth scroll answers a key or a wheel step within this time.
const GESTURE_MS = 500;
const CONTROLS =
  'button, a, input, select, summary, label, [role="button"], [role="combobox"], [role="option"]';

/**
 * Whether a key moves the region up. An arrow moves the draft's caret out of view; on a control it
 * opens or walks a list instead, and a key the composer used for its own list moves nothing.
 */
function scrollsUpByKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return false;
  if (event.key === "PageUp" || event.key === "Home") return true;
  const caret = event.key === "ArrowUp" || event.key === "ArrowLeft";
  return caret && event.target instanceof HTMLTextAreaElement;
}

interface Watch {
  /** Whether what is watched can have caused this scroll. */
  readonly explains: (scroll: Event) => boolean;
  readonly stop: () => void;
}

/**
 * Notes that the region's content changed, until the scroll it can cause was reported. WebKit reports
 * that scroll ahead of the next frame's animation callbacks, Chromium and Firefox only ahead of those
 * of the frame after. The second callback therefore clears the note, not the first.
 */
function watchContent(region: HTMLElement): Watch {
  let frame: number | undefined;
  const observer = new MutationObserver(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined;
      });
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

/**
 * Notes the region's size. A scroll that arrives while it has another one comes from the browser,
 * which cut the position to the new size: WebKit reports that ahead of the resize itself.
 */
function watchSize(region: HTMLElement): {
  readonly note: () => void;
  readonly changed: () => boolean;
} {
  let size = "";
  const read = (): string => `${String(region.clientWidth)}x${String(region.clientHeight)}`;
  const note = (): void => {
    size = read();
  };
  note();
  return { note, changed: () => read() !== size };
}

/** Whether a press on the scrollbar or on text, which can become a selection, is still held. */
function watchPress(region: HTMLElement, signal: AbortSignal): () => boolean {
  let held = false;
  const press = (event: Event): void => {
    held = event.target instanceof Element && event.target.closest(CONTROLS) === null;
  };
  // Not every browser reports that a scrollbar was let go; the next free move of the pointer tells.
  const move = (event: PointerEvent): void => {
    if (event.buttons === 0) held = false;
  };
  const release = (): void => {
    held = false;
  };
  region.addEventListener("pointerdown", press, { signal });
  window.addEventListener("pointermove", move, { passive: true, signal });
  window.addEventListener("pointerup", release, { signal });
  window.addEventListener("pointercancel", release, { signal });
  return () => held;
}

/**
 * Notes a person's own means to move the region up: wheel, touch, keys, its scrollbar, a text
 * selection. A click, another key or typed text ends the note: that did not scroll the region.
 */
function watchGestures(region: HTMLElement): Watch {
  let until = 0;
  let finger = 0;
  let tabbed = Number.NEGATIVE_INFINITY;
  const step = (event: Event): void => {
    until = event.timeStamp + GESTURE_MS;
  };
  const wheel = (event: WheelEvent): void => {
    // With Ctrl held the wheel zooms, as a pinch on a trackpad does.
    if (event.deltaY < 0 && !event.ctrlKey) step(event);
  };
  // Content follows the finger: moving it down brings the dock's upper part into view.
  const touch = (event: TouchEvent): void => {
    const y = event.touches[0]?.clientY ?? finger;
    if (event.type === "touchmove" && y > finger) step(event);
    finger = y;
  };
  // On the window, so that the composer has had the key first and Tab may come from outside.
  const key = (event: KeyboardEvent): void => {
    if (event.key === "Tab") tabbed = event.timeStamp;
    else if (event.target instanceof Node && region.contains(event.target))
      until = scrollsUpByKey(event) ? event.timeStamp + GESTURE_MS : 0;
  };
  const focus = (event: Event): void => {
    if (event.timeStamp - tabbed <= GESTURE_MS) step(event);
  };
  const use = (): void => {
    until = 0;
    tabbed = Number.NEGATIVE_INFINITY;
  };
  const listening = new AbortController();
  const { signal } = listening;
  const held = watchPress(region, signal);
  region.addEventListener("wheel", wheel, { passive: true, signal });
  region.addEventListener("touchstart", touch, { passive: true, signal });
  region.addEventListener("touchmove", touch, { passive: true, signal });
  region.addEventListener("focusin", focus, { signal });
  region.addEventListener("click", use, { signal });
  region.addEventListener("input", use, { signal });
  window.addEventListener("keydown", key, { signal });
  return {
    explains: (scroll) => held() || scroll.timeStamp <= until,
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
 * within the same frame. A move up that comes with changed content or a new size of the dock, and
 * without a person's gesture, is therefore undone. Any other one stays, such as a search in the page or a screen reader's.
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
    const size = watchSize(region);
    const byBrowser = (scroll: Event): boolean => content.explains(scroll) || size.changed();
    // A scroll is reported a frame late, when the dock may have grown again: only a move up leaves it.
    const onScroll = (event: Event): void => {
      const movedUp = region.scrollTop < top.current;
      if (atEnd(region)) following.current = true;
      else if (movedUp && (gestures.explains(event) || !byBrowser(event)))
        following.current = false;
      // At the end nothing is written: it would take back the first, tiny step of a slow scroll.
      if (following.current && !atEnd(region)) region.scrollTop = region.scrollHeight;
      top.current = region.scrollTop;
      size.note();
    };
    const observer = new ResizeObserver(() => {
      size.note();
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
