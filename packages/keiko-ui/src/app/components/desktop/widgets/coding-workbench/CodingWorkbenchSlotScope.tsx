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
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchWindow.module.css";

/** The server's answer for a slot it has not opened, e.g. after the configured limit was lowered. */
export const WORKBENCH_SLOT_UNAVAILABLE = "WORKBENCH_SLOT_UNAVAILABLE";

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
  if (workspace.errorCode === WORKBENCH_SLOT_UNAVAILABLE) return <SlotUnavailable slot={slot} />;
  return (
    <WorkbenchSlotProvider slot={slot}>
      <ActiveWorkspaceProvider value={workspace}>{children}</ActiveWorkspaceProvider>
    </WorkbenchSlotProvider>
  );
}

// A Workbench restored above the limit the server serves explains itself once, in place, instead of
// failing every request: the person closes it and works on in another Workbench.
function SlotUnavailable({ slot }: { readonly slot: WorkbenchSlot }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={styles.emptySession}>
      <section
        className={styles.card}
        role="status"
        aria-labelledby={`workbench-slot-${String(slot)}`}
      >
        <h2 id={`workbench-slot-${String(slot)}`}>
          {t("codingWorkbench.slotUnavailable.title", { number: slot + 1 })}
        </h2>
        <p>{t("codingWorkbench.slotUnavailable.body")}</p>
      </section>
    </div>
  );
}

export function CodingWorkbenchSlotScope({ slot, children }: SlotScopeProps): ReactNode {
  if (slot === PRIMARY_WORKBENCH_SLOT) {
    return <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>;
  }
  return <FurtherWorkbenchScope slot={slot}>{children}</FurtherWorkbenchScope>;
}
