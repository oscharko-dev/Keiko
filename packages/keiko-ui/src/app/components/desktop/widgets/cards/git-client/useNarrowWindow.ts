import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Below this width the Git window stacks its two columns (design-system/git-window.html#narrow). */
const GIT_NARROW_WIDTH = 896;

/**
 * Whether the window's content is narrower than the stacking width, counted in its own layout
 * pixels: at a higher window zoom the same frame holds fewer of them.
 */
export function useNarrowWindow(ref: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      // A minimized window has no width; it keeps the layout it had.
      const width = element.offsetWidth;
      if (width > 0) setNarrow(width < GIT_NARROW_WIDTH);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [ref]);
  return narrow;
}

/**
 * Scrolls the stacked body to the diff or commit below the file list. Only that body scrolls; the
 * toolbar and every notice above it stay where they are.
 */
export function scrollToStacked(body: HTMLElement | null, pane: HTMLElement | null): void {
  if (body !== null && pane !== null) body.scrollTop = pane.offsetTop - body.offsetTop;
}

type Requested = readonly [wanted: string | null | undefined, selected: string | null];

/**
 * A file or commit the window was opened for is brought into sight like a chosen one, once: a
 * later change of width leaves the scroll position to the person.
 */
export function useShowRequested(
  show: () => void,
  narrow: boolean,
  requested: readonly Requested[],
): void {
  const shownRef = useRef<string | null>(null);
  const landed = requested.find(([wanted, selected]) => wanted != null && wanted === selected)?.[0];
  useEffect((): void => {
    if (!narrow || landed == null || shownRef.current === landed) return;
    shownRef.current = landed;
    show();
  }, [landed, narrow, show]);
}
