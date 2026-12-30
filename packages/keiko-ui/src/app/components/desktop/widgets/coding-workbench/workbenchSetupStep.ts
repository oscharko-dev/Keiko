import { createContext, useContext, type RefObject } from "react";

import type { ModelSetupStep } from "@/lib/setup-condition";

// #4848: the model setup step this Workbench window is waiting for, or null. The status line and
// the composer's model chip read it so a first start says what to do next instead of
// "unavailable"; the setup hint itself is rendered by the window body.
export const WorkbenchModelSetupStepContext = createContext<ModelSetupStep | null>(null);

export function useWorkbenchModelSetupStep(): ModelSetupStep | null {
  return useContext(WorkbenchModelSetupStepContext);
}

export const WorkbenchPickers = createContext<{
  readonly repository: RefObject<(() => void) | null>;
  readonly model: RefObject<(() => void) | null>;
} | null>(null);
