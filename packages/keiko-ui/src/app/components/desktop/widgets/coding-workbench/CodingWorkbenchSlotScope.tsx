"use client";

// Parallel Coding Workbenches (owner decision 2026-12-12): a Coding Workbench window renders inside
// its own server slot. The first Workbench (slot 0) follows the shell's active workspace exactly as
// before; every further one holds its own, so binding a repository there never moves the shell's
// or another Workbench's, and every request below names the window's slot.
import { useEffect, type ReactNode } from "react";
import {
  PRIMARY_WORKBENCH_SLOT,
  WorkbenchSlotProvider,
  type WorkbenchSlot,
} from "@/lib/workbench-slot";
import { ActiveWorkspaceProvider } from "../../context/ActiveWorkspaceContext";
import { useActiveWorkspaceState } from "../../hooks/useActiveWorkspaceState";

interface SlotScopeProps {
  readonly slot: WorkbenchSlot;
  readonly children: ReactNode;
}

function FurtherWorkbenchScope({ slot, children }: SlotScopeProps): ReactNode {
  const workspace = useActiveWorkspaceState(slot);
  const { refresh } = workspace;
  // The shell loads slot 0 at boot; a further Workbench reads its own binding when it opens.
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return (
    <WorkbenchSlotProvider slot={slot}>
      <ActiveWorkspaceProvider value={workspace}>{children}</ActiveWorkspaceProvider>
    </WorkbenchSlotProvider>
  );
}

export function CodingWorkbenchSlotScope({ slot, children }: SlotScopeProps): ReactNode {
  if (slot === PRIMARY_WORKBENCH_SLOT) {
    return <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>;
  }
  return <FurtherWorkbenchScope slot={slot}>{children}</FurtherWorkbenchScope>;
}
