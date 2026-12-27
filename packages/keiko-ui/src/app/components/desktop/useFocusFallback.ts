"use client";
import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from "react";

/**
 * Keeps keyboard focus in a section whose controls come and go (#4698 review). Spread the result on
 * the section's root (with `tabIndex={-1}`): whenever the control that holds focus leaves the page
 * or becomes disabled, focus moves to the control that now takes its place, or the one before, and
 * to the root itself when no control is left.
 *
 * The section watches its own focus, so a control never has to announce that it may leave: Retry, a
 * cleared row and a row that a failed read disables all follow this one rule. The hand-off happens
 * on the render that takes the control away, however late that render comes. Focus the person moved
 * or dropped themselves is never pulled back.
 */
export function useFocusFallback<T extends HTMLElement>(): {
  readonly ref: RefObject<T | null>;
  readonly onFocus: (event: FocusEvent<T>) => void;
  readonly onBlur: (event: FocusEvent<T>) => void;
} {
  const ref = useRef<T>(null);
  const held = useRef<HeldFocus | undefined>(undefined);
  useLayoutEffect(() => {
    const root = ref.current;
    if (root === null || held.current === undefined) return;
    const { control, order } = held.current;
    const controls = enabledControls(root);
    if (controls.includes(control)) {
      // Rows around it may have come or gone; the place that counts is the one it had last.
      held.current = { control, order: controls };
      return;
    }
    held.current = undefined;
    if (!focusWasLost(control)) return;
    (successor(control, order, controls) ?? root).focus();
  });
  return {
    ref,
    onFocus: ({ target, currentTarget }): void => {
      const order = enabledControls(currentTarget);
      held.current = order.includes(target) ? { control: target, order } : undefined;
    },
    onBlur: ({ target }): void => {
      // Leaving the browser window blurs the control too, but it stays the active element.
      if (document.activeElement !== target && target.matches(ENABLED_CONTROL))
        held.current = undefined;
    },
  };
}

function follows(other: HTMLElement, control: HTMLElement): boolean {
  return (control.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

interface HeldFocus {
  readonly control: HTMLElement;
  /** The section's controls in their order while this one still worked. */
  readonly order: readonly HTMLElement[];
}

/**
 * The control to go on with: the next one after a control that only stopped working, or the one that
 * took the place of a control that left; else the one before. Several may have changed at once.
 */
function successor(
  control: HTMLElement,
  order: readonly HTMLElement[],
  controls: readonly HTMLElement[],
): HTMLElement | undefined {
  if (control.isConnected)
    return controls.find((other) => follows(other, control)) ?? controls.at(-1);
  const place = order.indexOf(control);
  const before = order.slice(0, place).filter((other) => controls.includes(other));
  const previous = before.at(-1);
  const next = previous === undefined ? 0 : controls.indexOf(previous) + 1;
  return controls[next] ?? previous;
}

const ENABLED_CONTROL = "button:not(:disabled)";

/** Focus fell to the page with the control, or it is still on a control that is now disabled. */
function focusWasLost(control: HTMLElement): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === control;
}

function enabledControls(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(ENABLED_CONTROL)];
}
