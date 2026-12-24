"use client";

import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { isPrimaryActivationPointer } from "@/app/components/desktop/interactionGuards";
import {
  dispatchConnectorDrop,
  isWorkspaceDropTarget,
  LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
  serializeLocalKnowledgeConnectorDrag,
  type LocalKnowledgeConnectorDragPayload,
} from "./connector-drag";
import { markPodDropTarget } from "./pod-dock";
import { PodIcon } from "./pod-icon";
import styles from "./pod-row.module.css";

type Position = { readonly clientX: number; readonly clientY: number };
interface HandleProps {
  readonly payload: LocalKnowledgeConnectorDragPayload;
  readonly name: string;
  readonly label: string;
  readonly title?: string;
  readonly disabled?: boolean;
  /** One line under the name in plain words (the overview row's meta). */
  readonly meta?: ReactNode;
  /** A processing pod's share of documents done, as a thin bar under the meta; the meta says it. */
  readonly progress?: number | undefined;
  /**
   * Opens the pod: a click on the name that did not drag, Enter or Space. With it the handle is a
   * tab stop named by `label`; without it, the row's other buttons give keyboard access.
   */
  readonly onOpen?: () => void;
}

function markClass(base: string, kind: LocalKnowledgeConnectorDragPayload["kind"]): string {
  return kind === "github-live" ? `${base} ${styles.cmpMarkNeutral}` : base;
}

// Buffer high-frequency pointer moves: one ghost render per frame, last position wins.
function trackGhost(
  kind: LocalKnowledgeConnectorDragPayload["kind"],
  start: Position,
  setGhost: (point: Position | null) => void,
): {
  move: (event: Position) => void;
  clear: () => void;
  dragged: () => boolean;
} {
  let dragging = false;
  let frame: number | undefined;
  let latest = start;
  const previousCursor = document.body.style.cursor;
  return {
    move: (event): void => {
      if (!dragging && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6)
        return;
      dragging = true;
      document.body.style.cursor = "grabbing";
      latest = { clientX: event.clientX, clientY: event.clientY };
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        setGhost(latest);
        markPodDropTarget(kind, latest);
      });
    },
    clear: (): void => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      document.body.style.cursor = previousCursor;
      setGhost(null);
      markPodDropTarget(kind, null);
    },
    dragged: (): boolean => dragging,
  };
}

function listenForDrag(
  kind: LocalKnowledgeConnectorDragPayload["kind"],
  start: Position,
  setGhost: (point: Position | null) => void,
  onDrop: (point: Position) => void,
  onEnd: (dragged: boolean) => void,
): () => void {
  const tracker = trackGhost(kind, start, setGhost);
  const pointer = "PointerEvent" in window;
  const move = tracker.move;
  const cleanup = (): void => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cleanup);
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    window.removeEventListener("blur", cleanup);
    tracker.clear();
    onEnd(tracker.dragged());
  };
  const up = (event: PointerEvent | MouseEvent): void => {
    const dragged = tracker.dragged();
    cleanup();
    if (dragged && isWorkspaceDropTarget(event.clientX, event.clientY)) onDrop(event);
  };
  if (pointer) {
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cleanup);
  } else {
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }
  window.addEventListener("blur", cleanup);
  return cleanup;
}

function nativeDragHandlers(
  { payload, name, disabled }: HandleProps,
  emit: (point: Position) => void,
): {
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: (event: DragEvent<HTMLElement>) => void;
} {
  return {
    onDragStart: (event): void => {
      if (disabled) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData(
        LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
        serializeLocalKnowledgeConnectorDrag(payload),
      );
      event.dataTransfer.setData("text/plain", name);
    },
    onDragEnd: (event): void => {
      if (!disabled && isWorkspaceDropTarget(event.clientX, event.clientY)) emit(event);
    },
  };
}

function usePodDrag(props: HandleProps): {
  ghost: Position | null;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onMouseDown: (event: ReactMouseEvent<HTMLElement>) => void;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: (event: DragEvent<HTMLElement>) => void;
  onClick: () => void;
} {
  const [ghost, setGhost] = useState<Position | null>(null);
  const teardown = useRef<(() => void) | undefined>(undefined);
  const lastDrop = useRef(Number.NEGATIVE_INFINITY);
  // A drag ends with a click on the handle; that click places the pod, it does not open it.
  const justDragged = useRef(false);
  useEffect(() => (): void => teardown.current?.(), []);
  const emit = (point: Position): void => {
    const now = performance.now();
    if (now - lastDrop.current < 250) return;
    lastDrop.current = now;
    dispatchConnectorDrop(props.payload, point, { dragged: true });
  };
  const start = (event: ReactPointerEvent<HTMLElement> | ReactMouseEvent<HTMLElement>): void => {
    if (props.disabled || teardown.current !== undefined || !isPrimaryActivationPointer(event))
      return;
    event.preventDefault();
    event.stopPropagation();
    teardown.current = listenForDrag(props.payload.kind, event, setGhost, emit, (dragged) => {
      teardown.current = undefined;
      justDragged.current = dragged;
    });
  };
  return {
    ghost,
    onPointerDown: start,
    onMouseDown: (event): void => {
      if (!("PointerEvent" in window)) start(event);
    },
    ...nativeDragHandlers(props, emit),
    onClick: (): void => {
      if (justDragged.current) {
        justDragged.current = false;
        return;
      }
      if (!props.disabled) props.onOpen?.();
    },
  };
}

function handleClass(opens: boolean): string {
  return opens ? `lk-capsule-drag-handle ${styles.cmpOpenHandle}` : "lk-capsule-drag-handle";
}

/**
 * Shared identity and drag gesture. With `onOpen` the name opens the pod (also by keyboard);
 * without it, the row's other buttons provide keyboard access.
 */
export function PodDragHandle(props: HandleProps): ReactNode {
  const { ghost, ...handlers } = usePodDrag(props);
  return (
    <>
      <button
        type="button"
        className={handleClass(props.onOpen !== undefined)}
        tabIndex={props.onOpen === undefined ? -1 : 0}
        aria-label={props.label}
        title={props.title}
        disabled={props.disabled}
        {...handlers}
        draggable={!props.disabled}
      >
        <span className={markClass("lk-capsule-icon", props.payload.kind)}>
          <PodIcon kind={props.payload.kind} />
        </span>
        <span className="lk-capsule-info">
          <span className={`lk-capsule-name ${styles.cmpName}`} title={props.name}>
            {props.name}
          </span>
          {props.meta === undefined ? null : <span className={styles.cmpMeta}>{props.meta}</span>}
          {props.progress === undefined ? null : (
            <span className={`${styles.cmpBar} ${styles.cmpRowBar}`} aria-hidden="true">
              <span style={{ width: `${String(Math.floor(props.progress * 100))}%` }} />
            </span>
          )}
        </span>
      </button>
      {ghost === null
        ? null
        : createPortal(
            <div
              className="lk-connector-drag-ghost"
              style={{ left: ghost.clientX + 14, top: ghost.clientY + 14 }}
              aria-hidden="true"
            >
              <span className={markClass("lk-connector-drag-ghost-icon", props.payload.kind)}>
                <PodIcon kind={props.payload.kind} />
              </span>
              <span className="lk-connector-drag-ghost-copy">{props.name}</span>
            </div>,
            document.body,
          )}
    </>
  );
}
