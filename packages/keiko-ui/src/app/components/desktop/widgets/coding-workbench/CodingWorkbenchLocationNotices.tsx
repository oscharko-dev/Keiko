import { notifyGitRepositoryStateInvalidated } from "../cards/git-repository-state-events";
import type { ReactNode } from "react";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";

import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { useHeldNotice } from "./codingWorkbenchPairingHold";
import { InlineMessage } from "../shared/InlineMessage";
import { RetryMessage } from "./CodingWorkbenchChanges";
import {
  folderUnsupportedKey,
  type WorkbenchExecutionLocation,
} from "./CodingWorkbenchRepositorySelector";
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
import type { UnreadyTaskPlace } from "./useNewTaskPlace";
import { asksForPlace, type StartPlaceQuestion } from "./workbenchWorkPlace";

const WarningIcon = Icons.warning;

// A server code with one plain cause gets that cause and its way out; the generic sentence stays
// for every other failure (#4404: a Windows checkout said "choose a branch" when Git was the cause).
const LOCATION_FAILURE_KEYS = {
  unregistered: "codingWorkbench.repository.locationUnregistered",
  "git-error": "codingWorkbench.repository.gitCommandFailed",
  "git-unreadable": "codingWorkbench.repository.locationGitUnreadable",
  "unsafe-repository": "codingWorkbench.repository.locationUnsafe",
  unbound: "codingWorkbench.repository.locationUnbound",
  "run-active": "codingWorkbench.repository.locationRunActive",
} as const satisfies Record<LocationFailureReason, Parameters<CodingWorkbenchTranslate>[0]>;

type AnsweredQuestion = Exclude<StartPlaceQuestion, "unsupported">;

const QUESTION_KEYS = {
  lost: {
    title: "codingWorkbench.repository.worktreeLostTitle",
    body: "codingWorkbench.repository.worktreeLostBody",
  },
  "lost-worktree-only": {
    title: "codingWorkbench.repository.worktreeLostTitle",
    body: "codingWorkbench.repository.worktreeLostBodyWorktreeOnly",
  },
  unknown: {
    title: "codingWorkbench.repository.startPlaceTitle",
    body: "codingWorkbench.repository.startPlaceBody",
  },
  "unknown-worktree-only": {
    title: "codingWorkbench.repository.startPlaceTitle",
    body: "codingWorkbench.repository.startPlaceWorktreeOnly",
  },
  folder: {
    title: "codingWorkbench.repository.startFolderTitle",
    body: "codingWorkbench.repository.startFolderBody",
  },
} as const satisfies Record<
  AnsweredQuestion,
  Record<"title" | "body", Parameters<CodingWorkbenchTranslate>[0]>
>;

// Without Git nobody can say that this folder is no repository.
function questionBodyKey(
  question: AnsweredQuestion,
  gitMissing: boolean,
): Parameters<CodingWorkbenchTranslate>[0] {
  return question === "folder" && gitMissing
    ? "codingWorkbench.repository.startFolderBodyNoGit"
    : QUESTION_KEYS[question].body;
}

/**
 * The one sentence that says why the checkout cannot start. A refused folder is named as that (the
 * server's closed reason) with its one way out; only an unspecified failure keeps the generic
 * sentence, and no failure carries a second sentence that guesses another cause (#4371).
 */
export function locationBlockerKey(
  state: Pick<
    WorkbenchExecutionLocationState,
    "error" | "denied" | "reason" | "question" | "gitMissing"
  >,
): Parameters<CodingWorkbenchTranslate>[0] {
  if (state.denied) return "codingWorkbench.repository.deniedBlocker";
  if (state.question === "unsupported") return folderUnsupportedKey(state.gitMissing);
  if (state.question !== undefined) return questionBodyKey(state.question, state.gitMissing);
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

/**
 * The worktree this window worked in is gone, or nothing says where the window works. The person
 * decides; until then nothing starts, so it waits on them (design-system/messages.html#mapping).
 */
function StartPlaceNotice({
  question,
  locationState,
  repositoryRoot,
  offeredLocations,
  onSelectLocation,
}: LocationChoiceProps & { readonly question: AnsweredQuestion }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // An ordinary folder has no worktree to offer, so its one answer is the folder itself.
  const inFolder = question === "folder";
  const localOffered = offeredLocations === undefined || offeredLocations.includes("local");
  // The folder question has one answer, so it is the main one there.
  const localEmphasis = inFolder ? {} : { variant: "ghost" as const };
  return (
    <InlineMessage
      tone="warn"
      compact
      announce
      data-testid="coding-worktree-lost"
      icon={<WarningIcon size={18} />}
      title={t(QUESTION_KEYS[question].title)}
      body={t(questionBodyKey(question, locationState.gitMissing))}
      actions={
        <>
          {inFolder ? null : (
            <Button onClick={locationState.requestFreshWorktree}>
              {t("codingWorkbench.repository.worktreeLostNew")}
            </Button>
          )}
          {localOffered ? (
            <Button
              {...localEmphasis}
              onClick={() => {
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
  const { locationState, repositoryRoot } = props;
  const t = useCodingWorkbenchTranslate();
  // Without a connection the checkout cannot be read; the one connection notice says what to do.
  const held = useHeldNotice("checkout", locationState.error);
  // The selector explains a folder that Keiko or Git refuses, or in which no run can work. While the checkout is being read the start control
  // keeps its readiness explanation, and the dock stays steady.
  if (asksForPlace(locationState.question))
    return <StartPlaceNotice {...props} question={locationState.question} />;
  if (locationState.denied || locationState.reason === "unsafe-repository") return null;
  if (held || !locationState.error) return null;
  return (
    <RetryMessage
      text={t(locationBlockerKey(locationState))}
      className={styles.cmpRepositorySelectorNotice}
      role="alert"
      tone={
        locationState.reason === undefined || locationState.reason === "git-error"
          ? "danger"
          : "info"
      }
      retry={{
        label: t("codingWorkbench.repository.retryLoad"),
        onRetry: () => {
          // Restore the checkout too when its read failed alongside the branch read.
          locationState.retrySelection();
          if (locationState.reason === "git-error" && repositoryRoot !== null)
            notifyGitRepositoryStateInvalidated(repositoryRoot);
        },
      }}
    />
  );
}

/**
 * A new task's worktree is not bound, so the window still stands in the previous task's. The person
 * decides, and nothing starts until then (design-system/messages.html#mapping).
 */
export function NewTaskPlaceNotice({
  place,
}: {
  readonly place: UnreadyTaskPlace | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // While the new task's own bind is still running there is nothing to answer yet.
  if (place === undefined || place.busy === "first") return null;
  const retrying = place.busy === "retry";
  return (
    <InlineMessage
      tone="warn"
      compact
      announce
      data-testid="coding-new-place-unready"
      icon={<WarningIcon size={18} />}
      title={t("codingWorkbench.repository.newPlaceTitle")}
      body={t("codingWorkbench.repository.newPlaceBody")}
      actions={
        <>
          {place.retry === undefined ? null : (
            <Button onClick={place.retry} disabled={retrying} aria-busy={retrying}>
              {t("codingWorkbench.repository.retryLoad")}
            </Button>
          )}
          <Button variant="ghost" onClick={place.keepPrevious} disabled={retrying}>
            {t("codingWorkbench.repository.newPlaceKeepPrevious")}
          </Button>
        </>
      }
    />
  );
}

interface WorkspaceHoldNoticeProps {
  readonly hold: RestoredWorkspaceRunHold | undefined;
  readonly refresh: () => Promise<boolean>;
  readonly refreshing: boolean;
}

export function WorkspaceHoldNotice({
  hold,
  refresh,
  refreshing,
}: WorkspaceHoldNoticeProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (hold === undefined) return null;
  return (
    <div className={styles.cmpStreamNotice}>
      <output>{t(workspaceHoldNoticeKey(hold))}</output>
      <button
        type="button"
        className={styles.button}
        disabled={refreshing}
        onClick={() => void refresh()}
      >
        {t("codingWorkbench.repository.holdRecheck")}
      </button>
    </div>
  );
}
