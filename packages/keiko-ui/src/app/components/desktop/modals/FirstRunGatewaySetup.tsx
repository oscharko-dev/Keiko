import { useState, type ComponentType, type ReactNode } from "react";

/**
 * The first-run dialog leaves as soon as the model catalog answers, which is right after a clean
 * setup. A result with findings must be read first, so the dialog then stays until Keiko reloads.
 */
export function FirstRunGatewaySetup({
  needed,
  Dialog,
}: {
  readonly needed: boolean;
  readonly Dialog: ComponentType<{ readonly onAwaitingContinue?: (() => void) | undefined }>;
}): ReactNode {
  const [held, setHeld] = useState(false);
  return needed || held ? <Dialog onAwaitingContinue={(): void => setHeld(true)} /> : null;
}
