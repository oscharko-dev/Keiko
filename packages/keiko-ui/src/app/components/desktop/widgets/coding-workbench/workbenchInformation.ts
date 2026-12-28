import { createContext, useContext, useState, type RefObject } from "react";

// A notice in the dock can lead to a control in the information panel of the header. The two share
// no parent that draws either, so the Workbench holds this small link between them.

interface WorkbenchInformation {
  /** Opens the panel for the control on Windows protection; the panel sets it while it is there. */
  readonly openForChoice: RefObject<(() => void) | null>;
  /** The panel was opened for that control, which takes the focus once it shows. */
  readonly choiceWanted: RefObject<boolean>;
  /** Moves the focus to the marked option while the control shows. */
  readonly focusChoice: RefObject<(() => void) | null>;
}

export const WorkbenchInformationContext = createContext<WorkbenchInformation | null>(null);

export function useWorkbenchInformationLink(): WorkbenchInformation {
  const [link] = useState<WorkbenchInformation>(() => ({
    openForChoice: { current: null },
    choiceWanted: { current: false },
    focusChoice: { current: null },
  }));
  return link;
}

/** The way from a run's notice to the control, or nothing where the Workbench has no such panel. */
export function useOpenProtectionChoice(): (() => void) | undefined {
  const link = useContext(WorkbenchInformationContext);
  if (link === null) return undefined;
  return () => {
    if (link.focusChoice.current === null) link.openForChoice.current?.();
    else link.focusChoice.current();
  };
}
