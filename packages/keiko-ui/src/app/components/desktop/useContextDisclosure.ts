"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { viewportOverlayPosition, windowBounds, type OverlayBounds } from "./viewport-overlay";

interface ContextDisclosure {
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly panel: RefObject<HTMLElement | null>;
  readonly open: boolean;
  readonly toggle: () => void;
  readonly position: CSSProperties;
}

function useOverlayPosition(
  open: boolean,
  trigger: ContextDisclosure["trigger"],
  panel: ContextDisclosure["panel"],
  boundsOf: (element: Element) => OverlayBounds | undefined,
): CSSProperties {
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    let previous = "";
    const update = (): void => {
      if (trigger.current !== null && panel.current !== null) {
        const measured = viewportOverlayPosition({
          anchor: trigger.current.getBoundingClientRect(),
          width: 320,
          height: panel.current.scrollHeight + 2,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          gap: 8,
          preferUp: true,
          bounds: boundsOf(trigger.current),
        });
        const key = JSON.stringify(measured);
        if (key !== previous) {
          previous = key;
          setPosition({
            left: measured.left,
            top: measured.top,
            width: measured.width,
            maxHeight: measured.maxHeight,
          });
        }
      }
      frame = requestAnimationFrame(update);
    };
    update();
    return (): void => cancelAnimationFrame(frame);
  }, [open, trigger, panel, boundsOf]);
  return position;
}

function insideDisclosure(
  target: EventTarget | null,
  ...parts: readonly (RefObject<HTMLElement | null> | undefined)[]
): boolean {
  return target instanceof Node && parts.some((part) => part?.current?.contains(target) === true);
}

// A select's list that a panel holds is drawn on the page's body, not inside the panel.
function insideSelectList(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".ksel-menu") !== null;
}

function routePanelTab(
  event: KeyboardEvent,
  trigger: ContextDisclosure["trigger"],
  panel: ContextDisclosure["panel"],
): boolean {
  const element = panel.current;
  if (element === null) return true;
  const actions = Array.from(element.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  const first = actions[0];
  if (event.target === trigger.current && !event.shiftKey && first !== undefined) {
    event.preventDefault();
    first.focus();
    return false;
  }
  return routeActionTab(event, trigger, actions, element);
}

function routeActionTab(
  event: KeyboardEvent,
  trigger: ContextDisclosure["trigger"],
  actions: HTMLButtonElement[],
  panel: HTMLElement,
): boolean {
  const { target, shiftKey } = event;
  if (!(target instanceof Node && panel.contains(target))) return true;
  const next = shiftKey ? actions[0] : actions.at(-1);
  if (next !== undefined && next !== target && hasActionAhead(target, next, shiftKey)) return false;
  if (shiftKey) event.preventDefault();
  trigger.current?.focus();
  return !shiftKey;
}

/** Whether `end`, the panel's first or last action, still lies ahead in the direction of the Tab. */
function hasActionAhead(target: Node, end: Node, backwards: boolean): boolean {
  const follows = (target.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return backwards ? !follows : follows;
}

/**
 * A panel beside its trigger. `anchor` stands in for the trigger: the composer's plus, whose menu
 * opened the panel. The plus opens its own menu, so a press on it closes this panel (`borrowed`).
 * `trigger` is always the caller's own button: handing it the anchor's ref would let a hidden button
 * take the plus's place there, and clear it when the control moves back into the row.
 * `boundsOf` names the sides the panel stays between; by default those of its workspace window.
 */
export function useContextDisclosure(
  anchor?: RefObject<HTMLButtonElement | null>,
  borrowed = false,
  boundsOf: (element: Element) => OverlayBounds | undefined = windowBounds,
): ContextDisclosure {
  const own = useRef<HTMLButtonElement>(null);
  const beside = anchor ?? own;
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const position = useOverlayPosition(open, beside, panel, boundsOf);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (insideSelectList(event.target)) return;
      if (event.key === "Tab") {
        if (routePanelTab(event, beside, panel)) setOpen(false);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        beside.current?.focus();
        setOpen(false);
      }
    };
    const dismissOutside = (event: Event): void => {
      const onTrigger = borrowed && event.type === "pointerdown" ? undefined : beside;
      if (insideSelectList(event.target)) return;
      if (!insideDisclosure(event.target, onTrigger, panel)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [beside, borrowed, open]);
  const toggle = useCallback((): void => setOpen((current) => !current), []);
  return {
    trigger: own,
    panel,
    open,
    position,
    toggle,
  };
}
