import type { ReactNode } from "react";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";

import { RetryMessage } from "./CodingWorkbenchChanges";
import styles from "./CodingWorkbenchWindow.module.css";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type {
  LocationFailureReason,
  WorkbenchExecutionLocationState,
} from "./useWorkbenchExecutionLocation";

// A server code with one plain cause gets that cause and its way out; the generic sentence stays
// for every other failure (#4404: a Windows checkout said "choose a branch" when Git was the cause).
const LOCATION_FAILURE_KEYS = {
  unregistered: "codingWorkbench.repository.locationUnregistered",
  "git-unreadable": "codingWorkbench.repository.locationGitUnreadable",
  unbound: "codingWorkbench.repository.locationUnbound",
  "run-active": "codingWorkbench.repository.locationRunActive",
} as const satisfies Record<LocationFailureReason, Parameters<CodingWorkbenchTranslate>[0]>;

// The checkout notice beside the repository selector. A failed binding shows its error and Retry
// alone, as the start blocker does: a reload that runs meanwhile adds no second "Preparing" line,
// which would contradict the error and move the selector when the reload ends.
/**
 * The one sentence that says why the checkout cannot start. A refused folder is named as that (the
 * server's closed reason) with its one way out; only an unspecified failure keeps the generic
 * sentence, and no failure carries a second sentence that guesses another cause (#4371).
 */
export function locationBlockerKey(
  state: Pick<WorkbenchExecutionLocationState, "error" | "denied" | "reason">,
): Parameters<CodingWorkbenchTranslate>[0] {
  if (state.denied) return "codingWorkbench.repository.deniedBlocker";
  if (!state.error) return "codingWorkbench.repository.locationBinding";
  return state.reason === undefined
    ? "codingWorkbench.repository.locationError"
    : LOCATION_FAILURE_KEYS[state.reason];
}

export function LocationBindingNotices({
  locationState,
  runHold,
}: {
  readonly locationState: WorkbenchExecutionLocationState;
  readonly runHold?: RestoredWorkspaceRunHold | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // A refused folder is explained once, with its way out, by the repository selector's own help.
  if (locationState.denied) return null;
  if (locationState.error) {
    return (
      <RetryMessage
        text={t(locationBlockerKey(locationState))}
        className={styles.cmpRepositorySelectorNotice}
        role="alert"
        retry={{
          label: t("codingWorkbench.repository.retryLoad"),
          onRetry: locationState.retrySelection,
        }}
      />
    );
  }
  if (runHold !== undefined || !locationState.pending) return null;
  return (
    <output className={styles.cmpRepositorySelectorNotice}>
      {t("codingWorkbench.repository.locationBinding")}
    </output>
  );
}

const WORKSPACE_HOLD_KEYS = {
  "run-starting": "codingWorkbench.repository.holdStarting",
  "retained-undo": "codingWorkbench.repository.holdUndo",
  "runtime-slot-held": "codingWorkbench.repository.holdOther",
  "recovery-unacknowledged": "codingWorkbench.repository.holdRecovery",
} as const satisfies Record<RestoredWorkspaceRunHold, Parameters<CodingWorkbenchTranslate>[0]>;

export function workspaceHoldNoticeKey(
  hold: RestoredWorkspaceRunHold,
): (typeof WORKSPACE_HOLD_KEYS)[RestoredWorkspaceRunHold] {
  return WORKSPACE_HOLD_KEYS[hold];
}

interface WorkspaceHoldNoticeProps {
  readonly hold: RestoredWorkspaceRunHold | undefined;
  readonly refresh: () => Promise<boolean>;
  readonly refreshing: boolean;
  readonly recoveryVisible: boolean;
  readonly openHistory: () => void;
}

export function WorkspaceHoldNotice({
  hold,
  refresh,
  refreshing,
  recoveryVisible,
  openHistory,
}: WorkspaceHoldNoticeProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (hold === undefined) return null;
  const recovery = hold === "recovery-unacknowledged";
  return (
    <div className={styles.cmpStreamNotice}>
      <output>{t(workspaceHoldNoticeKey(hold))}</output>
      {recovery && recoveryVisible ? null : (
        <button
          type="button"
          className={styles.button}
          disabled={!recovery && refreshing}
          onClick={recovery ? openHistory : (): void => void refresh()}
        >
          {t(recovery ? "codingWorkbench.history.title" : "codingWorkbench.repository.holdRecheck")}
        </button>
      )}
    </div>
  );
}
