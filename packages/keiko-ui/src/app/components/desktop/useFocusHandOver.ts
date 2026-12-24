"use client";
import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * A button that leaves once its work is done must not take the keyboard focus with it. When it goes
 * while it holds the focus, `handOver` puts that focus somewhere that stays; a focus the person moved
 * elsewhere is left alone.
 */
export function useFocusHandOver(
  handOver: (leaving: HTMLButtonElement) => void,
): RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  const leave = useEffectEvent((leaving: HTMLButtonElement | null) => {
    if (leaving !== null && document.activeElement === leaving) handOver(leaving);
  });
  useLayoutEffect(() => {
    const leaving = button.current;
    return (): void => leave(leaving);
  }, []);
  return button;
}
