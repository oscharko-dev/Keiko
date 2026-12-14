"use client";
import { useRef, type RefObject } from "react";

/**
 * Keeps keyboard focus in a list whose row can leave it (#4698 review): when the focused row is
 * cleared and disappears, focus moves to the control that now takes its place, or the one before.
 */
export function useFocusFallback(): {
  readonly ref: RefObject<HTMLDivElement | null>;
  readonly leaving: (from: Element) => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  return {
    ref,
    leaving: (from): void => {
      const root = ref.current;
      if (root === null) return;
      // Only a row that held focus hands it on: a pointer click that never focused it moves nothing.
      if (document.activeElement !== from) return;
      const index = enabledControls(root).indexOf(from as HTMLElement);
      if (index === -1) return;
      // After the change has rendered: only a focus the change took away, or left on a control
      // that is now disabled, is moved.
      requestAnimationFrame(() => {
        const controls = enabledControls(root);
        if (controls.includes(document.activeElement as HTMLElement)) return;
        controls[Math.min(index, controls.length - 1)]?.focus();
      });
    },
  };
}

function enabledControls(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("button:not(:disabled)")];
}
