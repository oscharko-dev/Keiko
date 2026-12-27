"use client";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useDialogTabTrap } from "../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../hooks/useModalInteractionLock";
import { Icons } from "../Icons";
import { useWindowContentZoom } from "../windows/windowContentZoom";
import shell from "./modalShell.module.css";
import styles from "./viewerDialog.module.css";

const CloseIcon = Icons.close;

export interface ViewerDialogProps {
  /** The name of what is shown; it is the window's accessible name. */
  readonly title: string;
  /** A small mark in front of the name, such as the file's icon. */
  readonly icon?: ReactNode;
  /** One quiet line beneath the name: the kind, size or source of what is shown. */
  readonly meta?: ReactNode;
  /** The header's actions, before the close button that always ends the row. */
  readonly actions?: ReactNode;
  readonly closeLabel: string;
  readonly onClose: () => void;
  /** A live return target if the element that opened this viewer disappears. */
  readonly returnFocusFallback?: (() => HTMLElement | null) | undefined;
  readonly children: ReactNode;
  /** Optional bottom bar, for a notice or a final action such as Done. */
  readonly footer?: ReactNode;
  readonly testId?: string;
  /** For a short text or a question: only as large as its content, instead of a reading window. */
  readonly compact?: boolean;
}

// Dismissal works from the moment the window opens: the modal lock moves the focus into it one
// frame later, so the key is heard on the document, not only inside the window.
function useCloseOnEscape(onClose: () => void): void {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      latest.current();
    };
    document.addEventListener("keydown", close, true);
    return (): void => {
      document.removeEventListener("keydown", close, true);
    };
  }, []);
}

/** Marks the content's scroll region: it takes the focus on open, so the keys scroll at once. */
export const VIEWER_SCROLL_REGION = { "data-viewer-scroll": "" } as const;

// The scroll region when the content already shows one, otherwise the window itself.
function useInitialFocus(
  dialog: RefObject<HTMLDialogElement | null>,
): RefObject<HTMLElement | null> {
  return useMemo(
    () => ({
      get current(): HTMLElement | null {
        return dialog.current?.querySelector<HTMLElement>(VIEWER_SCROLL_SELECTOR) ?? dialog.current;
      },
    }),
    [dialog],
  );
}

const VIEWER_SCROLL_SELECTOR = "[data-viewer-scroll]";

/**
 * A viewer whose content loads after it opened (a file preview, a Files Git diff) mounts its scroll
 * region only then, after the modal lock already focused the frame. When the region appears and the
 * focus is still on the frame, it moves into the region, so the arrow and page keys scroll at once;
 * a focus the person already moved elsewhere stays where it is.
 */
function useFocusLateScrollRegion(dialog: RefObject<HTMLDialogElement | null>): void {
  useEffect(() => {
    const frame = dialog.current;
    if (frame?.querySelector(VIEWER_SCROLL_SELECTOR) !== null) return;
    // Watches only until the region arrives, or until the person moves focus themselves: a later
    // mutation never pulls focus back into the region.
    const stop = (): void => {
      observer.disconnect();
      frame.removeEventListener("focusin", onFocusIn);
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (event.target !== frame) stop();
    };
    const observer = new MutationObserver(() => {
      const region = frame.querySelector<HTMLElement>(VIEWER_SCROLL_SELECTOR);
      if (region === null) return;
      stop();
      if (frame.ownerDocument.activeElement === frame) region.focus({ preventScroll: true });
    });
    observer.observe(frame, { childList: true, subtree: true });
    frame.addEventListener("focusin", onFocusIn);
    return stop;
  }, [dialog]);
}

/** The header every viewer shares: icon, name and meta on the left, actions and close on the right. */
function ViewerHeader({
  titleId,
  title,
  icon,
  meta,
  actions,
  closeLabel,
  onClose,
}: Omit<ViewerDialogProps, "children" | "footer" | "testId" | "returnFocusFallback" | "compact"> & {
  readonly titleId: string;
}): ReactNode {
  return (
    <header className={styles.cmpViewerHeader}>
      {icon === undefined ? null : <span className={styles.cmpViewerIcon}>{icon}</span>}
      <div className={styles.cmpViewerTitle}>
        <h2 id={titleId} title={title}>
          {title}
        </h2>
        {meta === undefined ? null : <div className={styles.cmpViewerMeta}>{meta}</div>}
      </div>
      <div className={styles.cmpViewerActions}>
        {actions}
        <button
          type="button"
          className={styles.cmpViewerAction}
          onClick={onClose}
          title={closeLabel}
          aria-label={closeLabel}
        >
          <CloseIcon size={18} />
        </button>
      </div>
    </header>
  );
}

/**
 * The standard viewer: one centred window above the whole workspace for reading one file or
 * diff. The focus stays inside it, Escape and a click beside it close it, and the focus returns
 * to what opened it.
 */
export function ViewerDialog({
  children,
  footer,
  testId,
  returnFocusFallback,
  compact = false,
  ...header
}: ViewerDialogProps): ReactNode {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useCloseOnEscape(header.onClose);
  useDialogTabTrap(dialog);
  const initialFocusRef = useInitialFocus(dialog);
  useModalInteractionLock({
    initialFocusRef,
    returnFocusFallback,
    modalFocusScopeRef: dialog,
  });
  useFocusLateScrollRegion(dialog);
  return createPortal(
    // A click beside the window closes it, as every other modal of the product does.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className={shell.cmpShellBackdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) header.onClose();
      }}
    >
      <dialog
        open
        ref={dialog}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`${shell.cmpShellDialog ?? ""} ${styles.cmpViewer ?? ""} ${compact ? (styles.cmpViewerCompact ?? "") : ""}`}
        data-testid={testId}
      >
        <ViewerHeader titleId={titleId} {...header} />
        <ViewerBody>{children}</ViewerBody>
        {footer}
      </dialog>
    </div>,
    document.body,
  );
}

/**
 * The viewer's content, at the reading scale of the window that opened it: a person who enlarged a
 * window's text reads its file or diff at that size too, in a viewer still fitted to the screen.
 */
function ViewerBody({ children }: { readonly children: ReactNode }): ReactNode {
  const zoom = useWindowContentZoom();
  if (zoom === 1) return <div className={styles.cmpViewerBody}>{children}</div>;
  return (
    <div className={styles.cmpViewerBody}>
      <div
        className={styles.cmpViewerReadingScale}
        data-testid="viewer-reading-scale"
        style={{ "--viewer-reading-zoom": String(zoom) } as CSSProperties}
      >
        {children}
      </div>
    </div>
  );
}

/** A quiet square header action of a viewer. */
export const viewerActionClassName = styles.cmpViewerAction ?? "";
