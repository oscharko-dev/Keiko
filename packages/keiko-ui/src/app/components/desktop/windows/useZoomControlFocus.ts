import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Keeps keyboard focus on a window's zoom controls (#4596). A zoom step can hide the button that
 * made it (a zoomed header gives the zoom in/out buttons up when it runs out of room) or disable it
 * (at the zoom limit); the browser then drops focus to the page and the window's keyboard shortcuts
 * lose their target. When the step's own button lost its use that way, focus moves to the
 * percentage reset. A step made while focus was elsewhere never moves focus.
 */
export function useZoomControlFocus(zoom: number): {
  readonly resetRef: RefObject<HTMLButtonElement | null>;
  readonly noteZoomStep: (control: HTMLButtonElement) => void;
} {
  const resetRef = useRef<HTMLButtonElement | null>(null);
  const stepControl = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const control = stepControl.current;
    stepControl.current = null;
    if (control === null) return;
    const active = control.ownerDocument.activeElement;
    if (active !== control && active !== control.ownerDocument.body) return;
    if (!control.disabled && control.getClientRects().length > 0) return;
    resetRef.current?.focus();
  }, [zoom]);
  return {
    resetRef,
    noteZoomStep: (control: HTMLButtonElement): void => {
      stepControl.current = control.ownerDocument.activeElement === control ? control : null;
    },
  };
}
