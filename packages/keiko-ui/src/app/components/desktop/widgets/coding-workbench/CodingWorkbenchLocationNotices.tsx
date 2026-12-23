import { useEffect, useRef, useState, type ReactNode } from "react";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { newClientCorrelationId } from "@/lib/http";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";

import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { RetryMessage } from "./CodingWorkbenchChanges";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";
import styles from "./CodingWorkbenchWindow.module.css";
import { workspaceHoldNoticeKey } from "./codingWorkbenchLabels";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type {
  LocationFailureReason,
  WorkbenchExecutionLocationState,
} from "./useWorkbenchExecutionLocation";

const WarningIcon = Icons.warning;

// A server code with one plain cause gets that cause and its way out; the generic sentence stays
// for every other failure (#4404: a Windows checkout said "choose a branch" when Git was the cause).
const LOCATION_FAILURE_KEYS = {
  unregistered: "codingWorkbench.repository.locationUnregistered",
  "git-unreadable": "codingWorkbench.repository.locationGitUnreadable",
  unbound: "codingWorkbench.repository.locationUnbound",
  "run-active": "codingWorkbench.repository.locationRunActive",
} as const satisfies Record<LocationFailureReason, Parameters<CodingWorkbenchTranslate>[0]>;

/**
 * The one sentence that says why the checkout cannot start. A refused folder is named as that (the
 * server's closed reason) with its one way out; only an unspecified failure keeps the generic
 * sentence, and no failure carries a second sentence that guesses another cause (#4371).
 */
export function locationBlockerKey(
  state: Pick<WorkbenchExecutionLocationState, "error" | "denied" | "reason" | "worktreeLost">,
): Parameters<CodingWorkbenchTranslate>[0] {
  if (state.denied) return "codingWorkbench.repository.deniedBlocker";
  if (state.worktreeLost) return "codingWorkbench.repository.worktreeLostBody";
  if (!state.error) return "codingWorkbench.repository.locationBinding";
  return state.reason === undefined
    ? "codingWorkbench.repository.locationError"
    : LOCATION_FAILURE_KEYS[state.reason];
}

export interface LocationChoiceProps {
  readonly locationState: WorkbenchExecutionLocationState;
  readonly repositoryRoot: string | null;
  readonly offeredLocations: readonly WorkbenchExecutionLocation[] | undefined;
  readonly onSelectLocation: (location: WorkbenchExecutionLocation) => void;
}

type WorktreeChoice = "worktree-choice-new" | "worktree-choice-local";

// The question and its answer are one operation in the Activity Log: which one, never a path.
function useWorktreeChoiceReport(): (choice: WorktreeChoice) => void {
  const [correlationId] = useState(newClientCorrelationId);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    reportCodingWorkbenchInteraction({ interaction: "worktree-choice-asked" }, correlationId);
  }, [correlationId]);
  return (interaction): void => {
    reportCodingWorkbenchInteraction({ interaction }, correlationId);
  };
}

/**
 * The worktree this window worked in is gone or damaged. The person decides where the next run
 * works; until then nothing starts, so it waits on them (design-system/messages.html#mapping).
 */
function WorktreeLostNotice({
  locationState,
  repositoryRoot,
  offeredLocations,
  onSelectLocation,
}: LocationChoiceProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const reportChoice = useWorktreeChoiceReport();
  const localOffered = offeredLocations === undefined || offeredLocations.includes("local");
  return (
    <InlineMessage
      tone="warn"
      compact
      announce
      data-testid="coding-worktree-lost"
      icon={<WarningIcon size={18} />}
      title={t("codingWorkbench.repository.worktreeLostTitle")}
      body={t("codingWorkbench.repository.worktreeLostBody")}
      actions={
        <>
          <Button
            onClick={() => {
              reportChoice("worktree-choice-new");
              locationState.requestFreshWorktree();
            }}
          >
            {t("codingWorkbench.repository.worktreeLostNew")}
          </Button>
          {localOffered ? (
            <Button
              variant="ghost"
              onClick={() => {
                reportChoice("worktree-choice-local");
                locationState.requestSelection({
                  kind: "location",
                  root: repositoryRoot,
                  location: "local",
                });
                onSelectLocation("local");
              }}
            >
              {t("codingWorkbench.repository.worktreeLostLocal")}
            </Button>
          ) : null}
        </>
      }
    />
  );
}

export function LocationBindingNotices(props: LocationChoiceProps): ReactNode {
  const { locationState } = props;
  const t = useCodingWorkbenchTranslate();
  // The selector explains a refused folder. While the checkout is being read the start control
  // keeps its readiness explanation, and the dock stays steady.
  if (locationState.worktreeLost) return <WorktreeLostNotice {...props} />;
  if (locationState.denied || !locationState.error) return null;
  return (
    <RetryMessage
      text={t(locationBlockerKey(locationState))}
      className={styles.cmpRepositorySelectorNotice}
      role="alert"
      tone={locationState.reason === undefined ? "danger" : "info"}
      retry={{
        label: t("codingWorkbench.repository.retryLoad"),
        onRetry: locationState.retrySelection,
      }}
    />
  );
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
