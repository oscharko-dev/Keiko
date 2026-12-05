import { useCallback, useEffect, useRef, type RefObject } from "react";

export interface MemoryRowFocus {
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly requestFocus: (targetId: string | null) => void;
  readonly clearRequest: () => void;
}

type MemoryFocusTarget = (
  node: HTMLElement | undefined,
  fallback: HTMLElement | null,
  targetId: string | null,
) => HTMLElement | null | undefined;

export function useMemoryRowFocus(
  rows: readonly unknown[],
  fallbackRef: RefObject<HTMLElement | null>,
  focusTarget: MemoryFocusTarget,
): MemoryRowFocus {
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const pendingTarget = useRef<string | null | undefined>(undefined);
  const registerRow = useCallback((id: string, node: HTMLElement | null): void => {
    if (node === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, node);
  }, []);
  const requestFocus = useCallback((targetId: string | null): void => {
    pendingTarget.current = targetId;
  }, []);
  const clearRequest = useCallback((): void => {
    pendingTarget.current = undefined;
  }, []);
  useEffect(() => {
    const target = pendingTarget.current;
    if (target === undefined) return;
    pendingTarget.current = undefined;
    const row = target === null ? undefined : rowRefs.current.get(target);
    focusTarget(row, fallbackRef.current, target)?.focus();
  }, [fallbackRef, focusTarget, rows]);
  return { registerRow, requestFocus, clearRequest };
}
