"use client";
import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Keeps keyboard focus in a list whose row can leave it (#4698 review): when the focused row is
 * cleared and disappears, focus moves to the control that now takes its place, or the one before.
 *
 * The change may render in the same frame or much later (a parent that waits for its store), so the
 * hand-off is settled on the render that actually takes the row away or disables it, never on a
 * fixed frame that can come before it.
 */
export function useFocusFallback(): {
  readonly ref: RefObject<HTMLDivElement | null>;
  readonly leaving: (from: Element) => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef<{ readonly from: HTMLElement; readonly index: number } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    const root = ref.current;
    const leave = pending.current;
    if (root === null || leave === undefined) return;
    const settled = settleFocus(root, leave.from, leave.index);
    if (settled) pending.current = undefined;
  });
  return {
    ref,
    leaving: (from): void => {
      const root = ref.current;
      if (root === null) return;
      // Only a row that held focus hands it on: a pointer click that never focused it moves nothing.
      if (document.activeElement !== from) return;
      const index = enabledControls(root).indexOf(from as HTMLElement);
      if (index === -1) return;
      pending.current = { from: from as HTMLElement, index };
    },
  };
}

/**
 * Whether the hand-off is over. While the row is still an enabled, focused control the change has
 * not rendered yet and the hand-off waits. Once focus is elsewhere in the list, the person moved it
 * and nothing is touched; once the row is gone or disabled, focus moves to the control in its place.
 */
function settleFocus(root: HTMLElement, from: HTMLElement, index: number): boolean {
  const controls = enabledControls(root);
  const active = document.activeElement;
  if (active === from && controls.includes(from)) return false;
  if (active !== from && controls.includes(active as HTMLElement)) return true;
  controls[Math.min(index, controls.length - 1)]?.focus();
  return true;
}

function enabledControls(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("button:not(:disabled)")];
}
