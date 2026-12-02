import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type RefObject,
} from "react";

function rendered(element: Element): boolean {
  return element.isConnected && element.getClientRects().length > 0;
}

function usable(element: Element): boolean {
  return rendered(element) && !(element instanceof HTMLButtonElement && element.disabled);
}

/**
 * Keeps keyboard focus inside a window whose header control loses its use while focused (#4596).
 * A zoom step can hide the button that made it (a zoomed header gives its buttons up as it narrows)
 * or disable it (the zoom limit), a reset to 100% can unmount the zoom group in a narrow window, and
 * a narrower browser can hide the focused minimize button. The browser then drops focus to the page
 * and the window's keyboard shortcuts lose their target. When the header's last focused control
 * is no longer usable and focus sits on it or fell to the page, focus moves to the zoom reset, or to
 * the window region when the reset is gone too. Focus that moved anywhere else is never taken back.
 */
export function useHeaderFocusContinuity(): {
  readonly headerRef: RefObject<HTMLElement | null>;
  readonly onHeaderFocus: (event: FocusEvent<HTMLElement>) => void;
  readonly onHeaderBlur: (event: FocusEvent<HTMLElement>) => void;
} {
  const headerRef = useRef<HTMLElement | null>(null);
  const lastFocused = useRef<Element | null>(null);
  const restore = useCallback((): void => {
    const control = lastFocused.current;
    const header = headerRef.current;
    if (control === null || header === null || usable(control)) return;
    const active = header.ownerDocument.activeElement;
    if (active !== control && active !== header.ownerDocument.body) return;
    const frame = header.closest<HTMLElement>(".window");
    if (frame === null || !rendered(frame)) return;
    const reset = header.querySelector<HTMLElement>(".win-zpct");
    lastFocused.current = null;
    (reset !== null && usable(reset) ? reset : frame).focus();
  }, []);
  // A re-render can hide, disable or unmount the focused control (a zoom step, a reset).
  useLayoutEffect(restore);
  // A narrower browser reflows the header without a zoom change.
  useEffect(() => {
    const header = headerRef.current;
    if (header === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(restore);
    observer.observe(header);
    return (): void => {
      observer.disconnect();
    };
  }, [restore]);
  return {
    headerRef,
    onHeaderFocus: (event: FocusEvent<HTMLElement>): void => {
      lastFocused.current = event.target;
    },
    onHeaderBlur: (event: FocusEvent<HTMLElement>): void => {
      // Focus that moved to a real target outside the header is the person's choice.
      const next = event.relatedTarget;
      if (next !== null && !event.currentTarget.contains(next)) lastFocused.current = null;
    },
  };
}
