import type { HelpTargetId } from "./helpStepControls";

/** The attribute a control carries so a guide step can point at it (#4710). */
export const HELP_TARGET_ATTRIBUTE = "data-help-target";

/**
 * Marks the element it is spread on as the control a guide names. The id is the message key of the
 * control's label, taken from the guides' own list, so a control no guide names fails to compile.
 * This module is all a window loads for it: the list itself stays in the lazily loaded help module.
 */
export function helpTarget(target: HelpTargetId): {
  readonly [HELP_TARGET_ATTRIBUTE]: HelpTargetId;
} {
  return { [HELP_TARGET_ATTRIBUTE]: target };
}
