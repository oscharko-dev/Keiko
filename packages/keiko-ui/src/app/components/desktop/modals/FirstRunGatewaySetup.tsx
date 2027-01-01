import { useState, type ComponentType, type ReactNode } from "react";

// A catalog refresh can remove the setup requirement before the person reads the saved result.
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
