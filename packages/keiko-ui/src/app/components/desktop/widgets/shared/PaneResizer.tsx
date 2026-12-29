"use client";

import {
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import styles from "./PaneResizer.module.css";

/** How a resize was made; the closed value the Activity Log records for a finished resize. */
export type PaneResizeInput = "pointer" | "keyboard";

/** A pointer position during a drag, with the box of the element whose panes the divider splits. */
export interface PaneResizerDragPoint {
  readonly clientX: number;
  readonly clientY: number;
  readonly container: HTMLElement;
}

export interface PaneResizerProps {
  /**
   * The separator's own orientation (WAI-ARIA window splitter): `vertical` divides panes that sit
   * side by side and moves with ArrowLeft/ArrowRight, `horizontal` divides stacked panes and moves
   * with ArrowUp/ArrowDown.
   */
  readonly orientation: "vertical" | "horizontal";
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  /** The step with Shift held. */
  readonly largeStep: number;
  readonly className: string | undefined;
  readonly controls?: string | undefined;
  readonly testId?: string | undefined;
  /** True while another gesture owns the pointer (the Editor's tab drag); the divider then stays. */
  readonly isBlocked?: (() => boolean) | undefined;
  readonly onDragStart?: (() => void) | undefined;
  /** A live preview while the pointer moves; the caller writes it to the DOM, not to state. */
  readonly onDragMove: (point: PaneResizerDragPoint) => void;
  /** The drag ended: commit what the last preview showed. Called once per drag. */
  readonly onDragEnd: () => void;
  /** A keyboard step, signed; Home and End step to `min` and `max`. The caller clamps. */
  readonly onStep: (delta: number) => void;
}

/** The percentage of `container` before the pointer, along the axis the divider moves on. */
export function paneResizerRatio(
  orientation: PaneResizerProps["orientation"],
  point: PaneResizerDragPoint,
): number {
  const rect = point.container.getBoundingClientRect();
  if (orientation === "vertical") {
    return rect.width > 0 ? ((point.clientX - rect.left) / rect.width) * 100 : 0;
  }
  return rect.height > 0 ? ((point.clientY - rect.top) / rect.height) * 100 : 0;
}

function keyboardDelta(props: PaneResizerProps, event: KeyboardEvent<HTMLElement>): number | null {
  const step = event.shiftKey ? props.largeStep : props.step;
  const decrement = props.orientation === "vertical" ? "ArrowLeft" : "ArrowUp";
  const increment = props.orientation === "vertical" ? "ArrowRight" : "ArrowDown";
  if (event.key === decrement) return -step;
  if (event.key === increment) return step;
  if (event.key === "Home") return props.min - props.value;
  if (event.key === "End") return props.max - props.value;
  return null;
}

function capturePointer(event: PointerEvent<HTMLElement>): void {
  if (typeof event.currentTarget.setPointerCapture === "function") {
    event.currentTarget.setPointerCapture(event.pointerId);
  }
}

function releasePointer(event: PointerEvent<HTMLElement>): void {
  const target = event.currentTarget;
  if (typeof target.hasPointerCapture === "function" && target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
}

interface PaneResizerHandlers {
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  readonly onMouseDown: (event: MouseEvent<HTMLElement>) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

// The mouse fallback of a drag: follows the mouse over the whole window until the button is up.
function followMouse(
  target: HTMLElement,
  move: (clientX: number, clientY: number, target: HTMLElement) => void,
  end: () => void,
): void {
  const onMove = (moveEvent: globalThis.MouseEvent): void =>
    move(moveEvent.clientX, moveEvent.clientY, target);
  const onUp = (): void => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    end();
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp, { once: true });
}

// One drag at a time: the pointer events and the mouse fallback both report it, `end` runs once.
function usePaneResizerHandlers(props: PaneResizerProps): PaneResizerHandlers {
  const draggingRef = useRef(false);
  const blocked = (): boolean => props.isBlocked?.() === true;
  const begin = (): void => {
    if (draggingRef.current) return;
    draggingRef.current = true;
    props.onDragStart?.();
  };
  const end = (): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    props.onDragEnd();
  };
  const move = (clientX: number, clientY: number, target: HTMLElement): void => {
    const container = target.parentElement;
    if (container === null) return;
    begin();
    props.onDragMove({ clientX, clientY, container });
  };
  const finishPointer = (event: PointerEvent<HTMLElement>): void => {
    releasePointer(event);
    end();
  };
  return {
    onPointerDown: (event): void => {
      if (blocked()) return;
      capturePointer(event);
      begin();
    },
    onPointerMove: (event): void => {
      if (event.buttons !== 1 || blocked()) return;
      move(event.clientX, event.clientY, event.currentTarget);
    },
    onPointerUp: finishPointer,
    onPointerCancel: finishPointer,
    onMouseDown: (event): void => {
      if (blocked()) return;
      event.preventDefault();
      begin();
      followMouse(event.currentTarget, move, end);
    },
    onKeyDown: (event): void => {
      const delta = keyboardDelta(props, event);
      if (delta === null) return;
      event.preventDefault();
      props.onStep(delta);
    },
  };
}

/**
 * The one pane divider of the desktop widgets (#4869): the Editor's sidebar and split resizers and
 * the Coding Workbench's changed-files divider render it. A focusable `role="separator"` (an `<hr>`)
 * with the WAI-ARIA window-splitter values, a pointer drag with pointer capture plus a mouse
 * fallback, and arrow-key steps (Home and End jump to the bounds). A drag is a pure preview until
 * it ends, so the caller renders once per drag instead of once per frame.
 */
export function PaneResizer(props: PaneResizerProps): ReactNode {
  const handlers = usePaneResizerHandlers(props);
  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA window-splitter pattern: a focusable role=separator exposes keyboard resizing through aria-valuenow. */
  return (
    <hr
      tabIndex={0}
      className={[styles.cmpPaneResizer, props.className].filter(Boolean).join(" ")}
      aria-label={props.label}
      aria-orientation={props.orientation}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={Math.round(props.value)}
      aria-controls={props.controls}
      data-testid={props.testId}
      {...handlers}
    />
  );
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
}
