import { useRef, type MouseEvent, type PointerEvent } from "react";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

interface MenuPress {
  readonly trigger: HTMLButtonElement;
  readonly pointerId: number;
  readonly bounds: DOMRectReadOnly;
  readonly release?: { readonly x: number; readonly y: number };
}

function available(trigger: HTMLButtonElement): boolean {
  return (
    trigger.isConnected && !trigger.disabled && trigger.getAttribute("aria-disabled") !== "true"
  );
}

function containsPoint(bounds: DOMRectReadOnly, x: number, y: number): boolean {
  return x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
}

function hitsTrigger(trigger: HTMLButtonElement, x: number, y: number): boolean {
  return trigger.contains(trigger.ownerDocument.elementFromPoint(x, y));
}

type MenuRelease = "native" | "kept" | "cancelled";

function menuRelease({ trigger, bounds }: MenuPress, x: number, y: number): MenuRelease {
  if (!available(trigger)) return "cancelled";
  if (hitsTrigger(trigger, x, y)) return "native";
  const current = trigger.getBoundingClientRect();
  // Preserve a release in the original button's footprint only when the button moved, and
  // only while the same control is still visible and can receive input at its new position.
  if (!containsPoint(bounds, x, y) || containsPoint(current, x, y)) return "cancelled";
  return hitsTrigger(trigger, current.x + current.width / 2, current.y + current.height / 2)
    ? "kept"
    : "cancelled";
}

interface ComposerMenuPressHandlers {
  readonly onPointerDownCapture: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerUpCapture: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onLostPointerCaptureCapture: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerCancelCapture: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onClickCapture: (event: MouseEvent<HTMLDivElement>) => void;
}

function isSameMouseClick(event: MouseEvent<HTMLDivElement>, press: MenuPress): boolean {
  if (event.detail === 0 || press.release === undefined) return false;
  const click = event.nativeEvent;
  if ("pointerId" in click) return click.pointerId === press.pointerId;
  // Older browser builds expose click as a MouseEvent without a pointer id.
  return event.clientX === press.release.x && event.clientY === press.release.y;
}

function captureMenuPress(event: PointerEvent<HTMLDivElement>): MenuPress | null {
  const trigger =
    event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>("button[aria-expanded]")
      : null;
  // A button that is only unavailable for a moment (aria-disabled during a background read) is
  // captured as well: whether the press counts is decided at release.
  if (trigger === null || !event.currentTarget.contains(trigger) || trigger.disabled) return null;
  if (typeof trigger.setPointerCapture !== "function") return null;
  trigger.setPointerCapture(event.pointerId);
  return {
    trigger,
    pointerId: event.pointerId,
    bounds: trigger.getBoundingClientRect(),
  };
}

// Repository and model reads can resize or wrap this row between mouse down and up. Capture the
// native gesture on the menu's own button, then apply the ordinary release and drag-out rules.
export function useComposerMenuPress(): ComposerMenuPressHandlers {
  const press = useRef<MenuPress | null>(null);

  function onPointerDownCapture(event: PointerEvent<HTMLDivElement>): void {
    if (event.pointerType !== "mouse" || !event.isPrimary || event.button !== 0) return;
    press.current = captureMenuPress(event);
  }

  function onPointerUpCapture(event: PointerEvent<HTMLDivElement>): void {
    const captured = press.current;
    if (captured?.pointerId !== event.pointerId) return;
    press.current =
      event.target instanceof Node && captured.trigger.contains(event.target)
        ? { ...captured, release: { x: event.clientX, y: event.clientY } }
        : null;
  }

  function onClickCapture(event: MouseEvent<HTMLDivElement>): void {
    const captured = press.current;
    if (captured?.release === undefined || !isSameMouseClick(event, captured)) return;
    press.current = null;
    if (!(event.target instanceof Node) || !captured.trigger.contains(event.target)) return;
    const release = menuRelease(captured, captured.release.x, captured.release.y);
    if (release === "cancelled") {
      event.preventDefault();
      event.stopPropagation();
    }
    if (release === "kept")
      reportCodingWorkbenchInteraction({ interaction: "composer-menu-press-kept" });
  }

  return {
    onPointerDownCapture,
    onPointerUpCapture,
    onLostPointerCaptureCapture: (event): void => {
      // The browser normally releases capture between pointerup and click.
      if (press.current?.pointerId === event.pointerId && press.current.release === undefined) {
        press.current = null;
      }
    },
    onPointerCancelCapture: (event): void => {
      if (press.current?.pointerId === event.pointerId) press.current = null;
    },
    onClickCapture,
  };
}
