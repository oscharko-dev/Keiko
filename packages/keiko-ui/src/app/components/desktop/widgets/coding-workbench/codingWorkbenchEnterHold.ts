import type { KeyboardEvent } from "react";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { composerEnterSubmits } from "../../composer/ComposerShell";

/**
 * Composers in which Enter does nothing yet, each with what to call once it works again. The focus
 * came to them from a question that left while its answer was being typed, so the Enter that ends
 * that answer must not send, queue, start or pause anything (FU-1222-04.14).
 */
const heldComposers = new WeakMap<EventTarget, { onReleased: (() => void) | undefined }>();

/** Holds Enter until the person clicks into the composer or leaves it. */
export function holdEnter(composer: HTMLElement): void {
  heldComposers.set(composer, { onReleased: undefined });
  composer.addEventListener("click", releaseEnter);
  composer.addEventListener("blur", releaseEnter);
}

function releaseEnter({ currentTarget, type }: Event): void {
  // Another program in front blurs the composer too, but it stays the active element.
  if (currentTarget === null || (type === "blur" && document.activeElement === currentTarget))
    return;
  const held = heldComposers.get(currentTarget);
  heldComposers.delete(currentTarget);
  currentTarget.removeEventListener("click", releaseEnter);
  currentTarget.removeEventListener("blur", releaseEnter);
  held?.onReleased?.();
}

/**
 * Whether this key is an Enter, with or without Ctrl or Cmd, that the composer must ignore; its
 * default is then prevented. Shift+Enter and the Enter of an IME composition stay the field's own.
 */
export function ignoresHeldEnter(
  event: KeyboardEvent<HTMLTextAreaElement>,
  onReleased: () => void,
): boolean {
  const held = heldComposers.get(event.currentTarget);
  if (held === undefined || !composerEnterSubmits(event)) return false;
  // Once per hold: a key held down repeats.
  if (held.onReleased === undefined)
    reportCodingWorkbenchInteraction({ interaction: "question-enter-ignored" });
  held.onReleased = onReleased;
  return true;
}
