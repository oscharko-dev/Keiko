"use client";

import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { CLIENT_STAGE_DURATION_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

const modalLockListeners = new Set<() => void>();

interface ModalInteractionLockOptions {
  readonly active?: boolean;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  readonly modalFocusScopeRef?: RefObject<HTMLElement | null> | undefined;
  readonly returnFocusFallback?: (() => HTMLElement | null) | undefined;
  /**
   * Read when the modal closes. An element it returns takes the focus instead of the trigger, for a
   * confirmed step whose trigger cannot take it back. It waits, like the trigger, until the
   * background is no longer inert.
   */
  readonly returnFocusOverride?: (() => HTMLElement | null) | undefined;
}

function emitModalLockChange(): void {
  for (const listener of modalLockListeners) listener();
}

type FocusOutcome = "applied" | "unavailable" | "cancelled";

/**
 * How long focus stays held on a restored trigger. A refresh that disables the trigger for a moment
 * right after the dialog closed makes the browser drop focus to the page body; within this window
 * the trigger gets it back once it is enabled again.
 */
const FOCUS_HOLD_MS = 5000;

/** One attempt of the restoration, reported under the restoration's correlation id. */
function startFocusRestoration(
  correlationId: string = newClientCorrelationId(),
  ordinal = 1,
): (outcome: FocusOutcome) => void {
  const started = performance.now();
  reportClientDiagnostic("Modal focus restoration started.", {
    correlationId,
    stageReport: { stage: "modal focus restoration", phase: "started", ordinal },
  });
  return (navigationOutcome): void => {
    reportClientDiagnostic("Modal focus restoration settled.", {
      correlationId,
      stageReport: {
        stage: "modal focus restoration",
        phase: "settled",
        ordinal,
        durationMs: Math.min(
          CLIENT_STAGE_DURATION_MS_MAX,
          Math.max(0, Math.round(performance.now() - started)),
        ),
        navigationOutcome,
      },
    });
  };
}

function focusMovedAway(initialFocus: Element | null, trigger: HTMLElement): boolean {
  const focused = document.activeElement;
  return (
    focused !== initialFocus &&
    focused !== trigger &&
    focused !== document.body &&
    focused?.isConnected === true
  );
}

function triggerBlocked(trigger: HTMLElement): boolean {
  return trigger.closest("[inert]") !== null || trigger.matches(":disabled");
}

function focusOnPage(): boolean {
  return document.activeElement === null || document.activeElement === document.body;
}

/**
 * Keeps a just-restored focus on its trigger through a short disable (#4601 walk: New branch lost
 * focus when the branch list refreshed after the dialog closed). It watches `disabled` and `inert`
 * on the trigger and its ancestors instead of polling frames. It lets go for good as soon as the
 * person focuses or presses on anything else (a click on empty page moves no focus), the trigger
 * leaves the page, focus is back, or the hold window ends.
 */
function holdRestoredFocus(trigger: HTMLElement, correlationId: string): void {
  let settle: ((outcome: FocusOutcome) => void) | undefined;
  const finish = (outcome: FocusOutcome): void => {
    observer.disconnect();
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    window.clearTimeout(timer);
    settle?.(outcome);
  };
  const onFocusIn = (event: FocusEvent): void => {
    if (event.target !== trigger) finish("cancelled");
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (!(event.target instanceof Node && trigger.contains(event.target))) finish("cancelled");
  };
  const observer = new MutationObserver((): void => {
    if (!trigger.isConnected) return finish("unavailable");
    if (triggerBlocked(trigger)) {
      settle ??= startFocusRestoration(correlationId, 2);
      return undefined;
    }
    if (settle === undefined) return undefined;
    if (focusOnPage()) trigger.focus();
    return finish(document.activeElement === trigger ? "applied" : "unavailable");
  });
  const timer = window.setTimeout((): void => {
    finish("unavailable");
  }, FOCUS_HOLD_MS);
  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  // A disabled fieldset or an inert ancestor blocks the trigger without touching it.
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["disabled", "inert"],
    subtree: true,
  });
}

interface FocusRestorationOptions {
  readonly reopened?: () => boolean;
  readonly modalScope?: HTMLElement | null;
  readonly fallback?: (() => HTMLElement | null) | undefined;
}

function returnFocusTarget(
  trigger: HTMLElement | null,
  fallback: FocusRestorationOptions["fallback"],
): HTMLElement | null {
  if (trigger?.isConnected !== true) return fallback?.() ?? null;
  if (fallback !== undefined && (trigger === document.body || trigger === document.documentElement))
    return fallback();
  return trigger;
}

function focusWasOutsideClosingScope(
  scope: HTMLElement | null | undefined,
  focused: Element | null,
  trigger: HTMLElement | null,
): boolean {
  return (
    scope != null &&
    focused?.isConnected === true &&
    focused !== document.body &&
    focused !== trigger &&
    !scope.contains(focused)
  );
}

export function restoreModalTriggerFocus(
  trigger: HTMLElement | null,
  remainingFrames = 60,
  options: FocusRestorationOptions = {},
): void {
  const correlationId = newClientCorrelationId();
  const settle = startFocusRestoration(correlationId);
  const initialFocus = document.activeElement;
  const initiallyOutside = focusWasOutsideClosingScope(options.modalScope, initialFocus, trigger);
  const cancelled = (): boolean => initiallyOutside || options.reopened?.() === true;
  const restore = (frames: number): void => {
    window.requestAnimationFrame(() => {
      if (cancelled()) return settle("cancelled");
      const target = returnFocusTarget(trigger, options.fallback);
      if (target?.isConnected !== true) return settle("unavailable");
      if (focusMovedAway(initialFocus, target)) return settle("cancelled");
      if (!triggerBlocked(target)) {
        target.focus();
        const applied = document.activeElement === target;
        settle(applied ? "applied" : "unavailable");
        if (applied) holdRestoredFocus(target, correlationId);
        return undefined;
      }
      if (frames > 1) restore(frames - 1);
      else settle("unavailable");
    });
  };
  restore(remainingFrames);
}

export function useModalInteractionLockState(): boolean {
  return useSyncExternalStore(
    (onStoreChange): (() => void) => {
      modalLockListeners.add(onStoreChange);
      return () => {
        modalLockListeners.delete(onStoreChange);
      };
    },
    () => document.documentElement.dataset.keikoModalOpen === "true",
    () => false,
  );
}

export function useModalInteractionLock({
  active = true,
  initialFocusRef,
  modalFocusScopeRef,
  returnFocusFallback,
  returnFocusOverride,
}: ModalInteractionLockOptions = {}): void {
  const latestLock = useRef<symbol | null>(null);
  const fallbackRef = useRef(returnFocusFallback);
  fallbackRef.current = returnFocusFallback;
  const overrideRef = useRef(returnFocusOverride);
  overrideRef.current = returnFocusOverride;
  useEffect(() => {
    if (!active) return undefined;
    const lock = Symbol();
    latestLock.current = lock;
    const root = document.documentElement;
    const trigger = document.activeElement as HTMLElement | null;
    const fallback = fallbackRef.current;
    const modalScope = modalFocusScopeRef?.current ?? null;
    const previousCount = Number(root.dataset.keikoModalOpenCount ?? "0");
    root.dataset.keikoModalOpenCount = String(previousCount + 1);
    root.dataset.keikoModalOpen = "true";
    emitModalLockChange();
    const initialFocusFrame =
      initialFocusRef === undefined
        ? null
        : window.requestAnimationFrame(() => {
            // A person who already moved the focus into the modal keeps it there.
            const target = initialFocusRef.current;
            const scope = modalFocusScopeRef?.current ?? target;
            if (scope?.contains(document.activeElement) !== true) target?.focus();
          });

    return () => {
      if (initialFocusFrame !== null) window.cancelAnimationFrame(initialFocusFrame);
      const nextCount = Math.max(0, Number(root.dataset.keikoModalOpenCount ?? "1") - 1);
      if (nextCount === 0) {
        delete root.dataset.keikoModalOpenCount;
        delete root.dataset.keikoModalOpen;
      } else {
        root.dataset.keikoModalOpenCount = String(nextCount);
      }
      emitModalLockChange();
      restoreModalTriggerFocus(overrideRef.current?.() ?? trigger, undefined, {
        // Strict Mode can set up the same lock again before its cleanup frame runs.
        reopened: () => latestLock.current !== lock,
        modalScope,
        fallback,
      });
    };
  }, [active, initialFocusRef, modalFocusScopeRef]);
}
