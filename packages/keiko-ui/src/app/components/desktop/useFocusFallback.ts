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
 *
 * `handTo` names the place instead, where the neighbour would be the wrong one to go on with (a
 * notice's heading, not "Stop" beside it). It then covers text fields too, and holds when the whole
 * section leaves; the root needs no `tabIndex`.
 */
export function useFocusFallback<T extends HTMLElement>(
  handTo?: (root: T | null) => HTMLElement | null | undefined,
): {
  readonly ref: RefObject<T | null>;
  readonly onFocus: (event: FocusEvent<T>) => void;
  readonly onBlur: (event: FocusEvent<T>) => void;
} {
  const ref = useRef<T>(null);
  const held = useRef<HeldFocus | undefined>(undefined);
  const watched = handTo === undefined ? ENABLED_CONTROL : ENABLED_CONTROL_OR_FIELD;
  useLayoutEffect(() => {
    const root = ref.current;
    if (held.current === undefined || (root === null && handTo === undefined)) return;
    const { control, order } = held.current;
    const controls = enabledControls(root, watched);
    if (controls.includes(control)) {
      // Rows around it may have come or gone; the place that counts is the one it had last.
      held.current = { control, order: controls };
      return;
    }
    held.current = undefined;
    if (!focusWasLost(control)) return;
    const target =
      handTo === undefined ? (successor(control, order, controls) ?? root) : handTo(root);
    target?.focus();
  });
  return {
    ref,
    onFocus: ({ target, currentTarget }): void => {
      const order = enabledControls(currentTarget, watched);
      held.current = order.includes(target) ? { control: target, order } : undefined;
    },
    onBlur: ({ target }): void => {
      // Leaving the browser window blurs the control too, but it stays the active element.
      if (document.activeElement !== target && target.matches(watched)) held.current = undefined;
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
const ENABLED_CONTROL_OR_FIELD = `${ENABLED_CONTROL}, input:not(:disabled), textarea:not(:disabled)`;

/** Focus fell to the page with the control, or it is still on a control that is now disabled. */
function focusWasLost(control: HTMLElement): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === control;
}

function enabledControls(root: HTMLElement | null, watched: string): HTMLElement[] {
  return root === null ? [] : [...root.querySelectorAll<HTMLElement>(watched)];
}
