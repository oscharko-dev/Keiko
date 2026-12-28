import { useEffect, useState, type RefObject } from "react";
import type { ComposerHandle } from "./CodingWorkbenchSections";

/**
 * Whether the person is in the composer: the message field or a control of its form. A press on such
 * a control may take the focus nowhere (Safari never focuses a button), and another browser window
 * leaves it where it is; neither is leaving the composer.
 */
export function useInComposer(
  composer: RefObject<Pick<ComposerHandle, "contains"> | null>,
): boolean {
  const [inside, setInside] = useState(false);
  useEffect(() => {
    let pressedInside = false;
    const within = (target: EventTarget | null): boolean =>
      target instanceof Node && composer.current?.contains(target) === true;
    const leaveUnlessFocused = (): void => {
      if (!pressedInside && !within(document.activeElement)) setInside(false);
    };
    const focused = (event: FocusEvent): void => setInside(within(event.target));
    // Focus that goes to another element is told by that element's own `focusin`.
    const blurred = (event: FocusEvent): void => {
      if (event.relatedTarget === null) leaveUnlessFocused();
    };
    const pressed = (event: PointerEvent): void => {
      pressedInside = within(event.target);
      if (pressedInside) setInside(true);
      else leaveUnlessFocused();
    };
    document.addEventListener("focusin", focused);
    document.addEventListener("focusout", blurred);

    document.addEventListener("pointerdown", pressed, true);
    return (): void => {
      document.removeEventListener("focusin", focused);
      document.removeEventListener("focusout", blurred);
      document.removeEventListener("pointerdown", pressed, true);
    };
  }, [composer]);
  return inside;
}
