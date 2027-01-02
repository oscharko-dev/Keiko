"use client";

// Git client window (Issue #1574 shell + Issue #1575 Changes/Diff/Staging/Commit, Epic #1571). The
// single coherent Git window from the frozen layout contract (§5): header toolbar (repository +
// branch selectors + sync status + open actions), a left sidebar (repository search + Changes/History
// tabs with explicit staging and a pinned commit composer), and a right diff pane with staged/worktree
// scope controls and PR/Merge entry points. Reads use the #1574 read surface; staging and commit run
// through the existing governed mutation routes via the injected seam (stage/unstage/commit*).
//
// Visible product text says "Git" only — never "Governed Git", "Governance", or "Delivery path"
// (contract §7). git-client-styles.ts holds the shell, GitClient.module.css what stands inside it, both
// on the existing tokens (#4967).
// See ADR-0098 for the git-client window conventions (layout contract, vocabulary, seam boundaries).

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CSSProperties,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";
import {
  ApiError,
  isGitPersonSendRefused,
  type GitBranchListEntry,
  type GitBranchListResponse,
} from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { isFailedGitRead, isGitReadTimeout, newClientCorrelationId } from "@/lib/http";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import type { GitPersonPushReview } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import type { ClientGitRetryOperation } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type {
  GitSyncExecuteResponse,
  GitSyncPreview,
} from "@oscharko-dev/keiko-contracts/runtime/git-sync";

import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import type {
  GitChangedFile,
  GitDiffScope,
  GitHistoryEntry,
  GitHistoryResponse,
  GitRemotesResponse,
  GitRemoteSummary,
  GitRepositorySummary,
  GitRepositoryStatusResponse,
  ProjectWithAvailability,
} from "@/lib/types";
import type { WindowCfgValue } from "../../../windows/types";
import { listedRegistration } from "../../../windows/listedRegistration";
import type { OpenEditorFileRequest } from "../../../hooks/useWorkspace.types";
import { DEFAULT_GIT_CLIENT, formatGitError, useGitActions } from "./git-client-seam";
import {
  configuredRepositoryPath,
  decideRepositorySelection,
  handedOffRepositoryPath,
  supersededByNewerHandOff,
  type RepositoryRefusalReason,
} from "./repositorySelection";
import {
  useCommittedValueRef,
  useHandedOffRepositoryConnection,
  useMountedRef,
} from "./useHandedOffRepositoryConnection";
import {
  type AmbientRefresh,
  statusFingerprintDiffers,
  useRepositoryStatusRefresh,
} from "./useRepositoryStatusRefresh";
import type { GitClientSeam, GitMutationOutcome } from "./git-client-seam";
import { isFailedHistory } from "./HistoryPane";
import { scrollToStacked, useNarrowWindow, useShowRequested } from "./useNarrowWindow";
import {
  type BranchReadFailure,
  GitReadNotice,
  hasRepositoryConflicts,
  MutationOutcome,
} from "./git-client-ui";
import {
  beginGitReadRetry,
  reportAutomaticReadFailure,
  settleGitReadRetry,
  type GitReadRetryReport,
} from "./git-client-operation-diagnostics";
import { GovernedMergeCard } from "../GovernedMergeCard";
import { GovernedPullRequestCard } from "../GovernedPullRequestCard";
import { Icons } from "../../../Icons";
import { RepositoryToolbar } from "./RepositoryToolbar";
import { ConnectPanel, RepositoryErrorNotice } from "./ConnectPanel";
import { ConnectToChatDialog } from "./ConnectToChatDialog";
import { AddRepositoryDialog } from "./AddRepositoryDialog";
import {
  CLOSED_REPOSITORY_CFG,
  requestStartPageFocus,
  takeStartPageFocus,
} from "./closed-repository";
import type { RepositoryRemoval } from "../../coding-workbench/CodingWorkbenchRepositoryRemove";
import { useRepositoryMessages } from "./git-repository-i18n";
import { GitRepositoryRemoveDialog, useGitRepositoryRemoval } from "./GitRepositoryRemoval";
import { ChangesPane } from "./ChangesPane";
import type { ChangesTab } from "./ChangesPane";
import { InitializeRepositoryAction } from "./InitializeRepositoryAction";
import { CommitComposer, useCommitDraftController } from "./CommitComposer";
import { DiffPane } from "./DiffPane";
import { DETACHED_HEAD_START, NewBranchDialog } from "./NewBranchDialog";
import {
  WorktreeMutationConfirmDialog,
  type PullConfirmation,
  type WorktreeMutationConfirmation,
} from "./WorktreeMutationConfirmDialog";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { UnansweredSendError } from "@/lib/unanswered-send";
import { PersonPushConfirmDialog, pushReviewCountText } from "./PersonSendConfirmDialog";
import {
  knownRefusal,
  PersonSendNotice,
  pushRejectionReason,
  type PersonSendReason,
  type PersonSendSteps,
} from "./person-send-notice";
import { deriveSyncView, type GitSyncView } from "./SyncControl";
import {
  pushOutcomePresentation,
  syncOutcomePresentation,
  type SyncOutcomeView,
} from "./sync-outcome";
import { notifyGitRepositoryStateInvalidated } from "../git-repository-state-events";
import { requestEditorBufferReconciliation } from "../editor-buffer-reconciliation-events";
import { restoreModalTriggerFocus } from "../../../hooks/useModalInteractionLock";
import { subscribeProjectRemoved } from "../../../hooks/useChatSession";
import { RepositoryCommitDraftNotice } from "./RepositoryCommitDraftNotice";
import { useRepositoryCommitDraft } from "./useRepositoryCommitDraft";
import { useCommitDraftRevision } from "./commitDraftRevision";
import {
  BODY_STYLE,
  STACKED_BODY_STYLE,
  STACKED_RIGHT_STYLE,
  STACKED_SIDEBAR_STYLE,
  PANE_STYLE,
  SIDEBAR_RESIZER_STYLE,
  sidebarStyle,
  WORKSPACE_STYLE,
} from "./git-client-styles";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";

const EMPTY_BRANCHES: readonly GitBranchListEntry[] = [];
const HISTORY_PAGE_SIZE = 50;
const SIDEBAR_DEFAULT_WIDTH = 330;
const SIDEBAR_MIN_WIDTH = 280;
const SIDEBAR_MAX_WIDTH = 620;
const RIGHT_PANE_MIN_WIDTH = 360;
const SIDEBAR_RESIZE_STEP = 24;
const ChevronRightIcon = Icons.chevronR;
const HIDDEN_STYLE = { display: "none" } as const;
const WIDE_RIGHT_STYLE = { display: "contents" } as const;

type PaneStyles = Readonly<Record<"body" | "sidebar" | "resizer" | "right", CSSProperties>>;

// A narrow window stacks its panes, a wide one sets them side by side.
const STACKED_PANE_STYLES: PaneStyles = {
  body: STACKED_BODY_STYLE,
  sidebar: STACKED_SIDEBAR_STYLE,
  resizer: HIDDEN_STYLE,
  right: STACKED_RIGHT_STYLE,
};

function widePaneStyles(sidebarWidth: number): PaneStyles {
  return {
    body: BODY_STYLE,
    sidebar: sidebarStyle(sidebarWidth),
    resizer: SIDEBAR_RESIZER_STYLE,
    right: WIDE_RIGHT_STYLE,
  };
}

export interface GitClientWindowProps {
  readonly windowId?: string | undefined;
  /** Repository path to preselect when opened from Files, Editor, or Runtime (resolveBoundRoot). */
  readonly projectId?: string | undefined;
  /** The desktop locked this window to the active task workspace: `projectId` is that managed
   * worktree, registered server-side and deliberately absent from the user-facing repository list,
   * so it is bound as-is instead of being judged against that list (#3390). */
  readonly lockedToActiveRoot?: boolean | undefined;
  readonly initialPath?: string | undefined;
  readonly initialCommit?: string | undefined;
  readonly initialRepositoryDialog?: "clone" | "open" | undefined;
  /** `projectId` was handed off explicitly (the Files window's Git button): a folder that is not yet
   * a connected repository is connected instead of discarded (#4103 F2). */
  readonly connectHandedOffRepository?: boolean | undefined;
  readonly onRepositoryConnected?: (root: string) => void;
  readonly onOpenFiles?: (root: string) => void;
  readonly onOpenEditor?: (root: string) => void;
  readonly onOpenEditorFile?: (request: OpenEditorFileRequest) => void;
  /** Display-only repository name for a server-bound active task workspace that the normal recent
   * repository list intentionally omits. It does not grant authority; `lockedToActiveRoot` does. */
  readonly lockedRepositoryLabel?: string | undefined;
  /** Persists the selected repository into cfg.projectPath so resolveBoundRoot re-targets. */
  readonly updateCfg?: (patch: Record<string, WindowCfgValue>) => void;
  /** DI seam; defaults to the real BFF client. */
  readonly client?: GitClientSeam;
  /** Reconciles open editor buffers after a successful working-tree mutation. */
  readonly reconcileEditorBuffers?: (root: string) => Promise<void>;
}

type RightPaneMode = "diff" | "pull-request" | "merge";
type SyncView = ReturnType<typeof deriveSyncView>;

function preferredDiffScopeForChange(change: GitChangedFile): GitDiffScope {
  return change.staged && !change.unstaged && !change.untracked ? "staged" : "worktree";
}

function normalizeDiffScopeForChange(current: GitDiffScope, change: GitChangedFile): GitDiffScope {
  if (change.staged && !change.unstaged && !change.untracked && current === "worktree") {
    return "staged";
  }
  if (
    !change.staged &&
    (change.unstaged || change.untracked || change.conflicted) &&
    current === "staged"
  ) {
    return "worktree";
  }
  return current;
}

const INTEGRATION_BRANCH_PREFERENCE = ["dev", "develop", "main", "master"] as const;

function gitChangeConnectorCfg(
  currentBranch: string | undefined,
  baseBranch: string | undefined,
): Record<string, WindowCfgValue> {
  return {
    gitChangeHeadRef: currentBranch ?? "",
    gitChangeBaseRef: baseBranch ?? "",
  };
}

function distinctUpstreamBranch(
  currentBranch: string | undefined,
  upstreamBranch: string | undefined,
): string | undefined {
  if (upstreamBranch === undefined) return undefined;
  return upstreamBranch === currentBranch ? undefined : upstreamBranch;
}

function preferredIntegrationBranch(
  currentBranch: string | undefined,
  branches: readonly GitBranchListEntry[],
): string | undefined {
  const availableBranches = new Set(branches.map((branch) => branch.name));
  return INTEGRATION_BRANCH_PREFERENCE.find(
    (branch) => branch !== currentBranch && availableBranches.has(branch),
  );
}

function inferBaseBranch(
  currentBranch: string | undefined,
  summary: GitRepositorySummary | null,
  branches: readonly GitBranchListEntry[],
): string | undefined {
  const upstreamBranch = summary?.upstream?.branch;
  return (
    distinctUpstreamBranch(currentBranch, upstreamBranch) ??
    preferredIntegrationBranch(currentBranch, branches)
  );
}

/**
 * Where a new branch starts: a local branch's tip, or a detached HEAD's own commit, which names no
 * local branch and so travels as a revision start.
 */
function branchStartOf(
  baseBranchName: string,
  branches: readonly GitBranchListEntry[],
  status: GitRepositoryStatusResponse | null,
): { readonly startPointRefHash: string; readonly startPointKind?: "revision" } | undefined {
  if (baseBranchName === DETACHED_HEAD_START) {
    const commit = status?.detached === true ? status.headCommit : undefined;
    return commit === undefined
      ? undefined
      : { startPointRefHash: commit, startPointKind: "revision" };
  }
  const base = branches.find((branch) => branch.name === baseBranchName);
  return base === undefined ? undefined : { startPointRefHash: base.headRefHash };
}

function useRightPaneFocus(
  rightPaneMode: RightPaneMode,
  rightPaneRef: RefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    if (rightPaneMode === "diff") return;
    const frame = window.requestAnimationFrame(() => {
      const heading = rightPaneRef.current?.querySelector("h2");
      if (heading instanceof HTMLElement) {
        heading.tabIndex = -1;
        heading.focus();
      }
    });
    return (): void => window.cancelAnimationFrame(frame);
  }, [rightPaneMode, rightPaneRef]);
}

interface InitialChangeLandingOptions {
  readonly selectedPath: string | null;
  readonly initialPath: string | undefined;
  readonly activeStatus: GitRepositoryStatusResponse | null;
  readonly landedPathRef: RefObject<string | null>;
  readonly setTab: Dispatch<SetStateAction<ChangesTab>>;
  readonly setSelectedCommitSha: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedChangePath: Dispatch<SetStateAction<string | null>>;
  readonly setDiffScope: Dispatch<SetStateAction<GitDiffScope>>;
}

function useInitialChangeLanding(options: InitialChangeLandingOptions): void {
  const {
    selectedPath,
    initialPath,
    activeStatus,
    landedPathRef,
    setTab,
    setSelectedCommitSha,
    setSelectedChangePath,
    setDiffScope,
  } = options;
  useEffect(() => {
    if (selectedPath === null || initialPath === undefined || activeStatus === null) return;
    const landingKey = `${selectedPath}\u0000${initialPath}`;
    if (landedPathRef.current === landingKey) return;
    const change = activeStatus.changes.find((entry) => entry.path === initialPath);
    if (change === undefined) return;
    landedPathRef.current = landingKey;
    setTab("changes");
    setSelectedCommitSha(null);
    setSelectedChangePath(change.path);
    setDiffScope(preferredDiffScopeForChange(change));
  }, [
    activeStatus,
    initialPath,
    landedPathRef,
    selectedPath,
    setDiffScope,
    setSelectedChangePath,
    setSelectedCommitSha,
    setTab,
  ]);
}

interface InitialCommitLandingOptions {
  readonly selectedPath: string | null;
  readonly initialCommit: string | undefined;
  readonly landedCommitRef: RefObject<string | null>;
  readonly setTab: Dispatch<SetStateAction<ChangesTab>>;
  readonly setSelectedCommitSha: Dispatch<SetStateAction<string | null>>;
}

function useInitialCommitLanding(options: InitialCommitLandingOptions): void {
  const { selectedPath, initialCommit, landedCommitRef, setTab, setSelectedCommitSha } = options;
  useEffect(() => {
    if (selectedPath === null || initialCommit === undefined) return;
    const landingKey = `${selectedPath}\u0000${initialCommit}`;
    if (landedCommitRef.current === landingKey) return;
    landedCommitRef.current = landingKey;
    setTab("history");
    setSelectedCommitSha(initialCommit);
  }, [initialCommit, landedCommitRef, selectedPath, setSelectedCommitSha, setTab]);
}

function selectedHistoryCommitResolver(
  entries: readonly GitHistoryEntry[],
  requestedCommit: string | undefined,
  hasRequestedCommit: boolean,
): (current: string | null) => string | null {
  return (current: string | null): string | null => {
    if (entries.length === 0) return null;
    if (requestedCommit !== undefined) return hasRequestedCommit ? requestedCommit : null;
    if (current !== null && entries.some((entry) => entry.sha === current)) return current;
    return entries[0]?.sha ?? null;
  };
}

function appendHistoryPage(
  current: GitHistoryResponse,
  page: GitHistoryResponse,
): GitHistoryResponse {
  const seen = new Set(current.entries.map((entry) => entry.sha));
  const appended = page.entries.filter((entry) => {
    if (seen.has(entry.sha)) return false;
    seen.add(entry.sha);
    return true;
  });
  return {
    ...current,
    entries: [...current.entries, ...appended],
    truncated: page.entries.length > 0 && page.truncated,
  };
}

function diffScopeNormalizer(change: GitChangedFile): (current: GitDiffScope) => GitDiffScope {
  return (current: GitDiffScope): GitDiffScope => normalizeDiffScopeForChange(current, change);
}

function isConflictedChange(
  status: GitRepositoryStatusResponse | null,
  path: string | null,
): boolean {
  return status?.changes.find((change) => change.path === path)?.conflicted === true;
}

function selectedChangeResolver(
  changes: readonly GitChangedFile[],
  setDiffScope: Dispatch<SetStateAction<GitDiffScope>>,
): (previous: string | null) => string | null {
  return (previous: string | null): string | null => {
    if (previous === null) return null;
    const selectedChange = changes.find((change) => change.path === previous);
    if (selectedChange === undefined) return null;
    setDiffScope(diffScopeNormalizer(selectedChange));
    return previous;
  };
}

interface SyncExecutionContext {
  readonly sequence: number;
  readonly startedAt: number;
  readonly projectId: string;
  readonly repositoryRoot: string | undefined;
  readonly sequenceRef: RefObject<number>;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly setOutcome: Dispatch<SetStateAction<SyncOutcomeView | null>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setPushStage: Dispatch<SetStateAction<PushStage | null>>;
  readonly reconcileEditorBuffers: (root: string) => Promise<void>;
}

/** What the person's own push waits on: their answer, or the next step after a refusal. */
type PushStage =
  | { readonly kind: "ask"; readonly input: PushInput; readonly review: GitPersonPushReview }
  | {
      readonly kind: "notice";
      readonly reason: PersonSendReason;
      /** The branch on the server, as the push names it. */
      readonly branch: string;
      readonly sourceBranch: string;
      readonly projectId: string;
    };

function beginSyncExecution(
  input: Omit<SyncExecutionContext, "sequence" | "startedAt">,
): SyncExecutionContext {
  const sequence = input.sequenceRef.current + 1;
  input.sequenceRef.current = sequence;
  input.setBusy(true);
  input.setOutcome(null);
  input.setError(null);
  input.setPushStage(null);
  return { ...input, sequence, startedAt: performance.now() };
}

interface SyncPostCounts {
  readonly ahead?: number | undefined;
  readonly behind?: number | undefined;
}

function syncPostCountSuffix(counts: SyncPostCounts | undefined, t: I18nTranslate): string {
  const suffixes: string[] = [];
  for (const [key, count] of [
    ["gitClientWindow.sync.aheadSuffix", counts?.ahead],
    ["gitClientWindow.sync.behindSuffix", counts?.behind],
  ] as const) {
    if (count !== undefined && Number.isSafeInteger(count) && count >= 0)
      suffixes.push(t(key, { count }));
  }
  return suffixes.join("");
}

function syncOutcomeWithMetrics(
  context: SyncExecutionContext,
  outcome: SyncOutcomeView,
  t: I18nTranslate,
  counts?: SyncPostCounts,
): SyncOutcomeView {
  const elapsedSeconds = Math.round((performance.now() - context.startedAt) / 100) / 10;
  return {
    message: t("gitClientWindow.sync.outcome", {
      label: outcome.message,
      seconds: elapsedSeconds,
      delta: syncPostCountSuffix(counts, t),
    }),
    failed: outcome.failed,
  };
}

// A preview block is already worded as a refusal ("Blocked: …"), so it keeps the neutral pill; what
// must never be neutral is a settled EXECUTION that failed, which is what pushOutcomePresentation /
// syncOutcomePresentation decide.
function blockedOutcome(message: string): SyncOutcomeView {
  return { message, failed: false };
}

function recordGitPresentation(
  stageName: "git sync outcome" | "git conflict controls blocked" | "git repository closed",
): void {
  const correlationId = newClientCorrelationId();
  const stage = { stage: stageName, ordinal: 1 } as const;
  reportClientDiagnostic("Git presentation started.", {
    correlationId,
    stageReport: { ...stage, phase: "started" },
  });
  reportClientDiagnostic("Git presentation settled.", {
    correlationId,
    stageReport: { ...stage, phase: "settled", durationMs: 0 },
  });
}

function completeSync(
  context: SyncExecutionContext,
  outcome: SyncOutcomeView,
  repositoryMayHaveChanged: boolean,
): void {
  if (repositoryMayHaveChanged) {
    notifyGitRepositoryStateInvalidated(context.projectId, context.repositoryRoot);
  }
  if (context.sequenceRef.current !== context.sequence) return;
  context.setBusy(false);
  context.setOutcome(outcome);
  recordGitPresentation("git sync outcome");
}

function failSync(context: SyncExecutionContext, error: unknown): void {
  if (context.sequenceRef.current !== context.sequence) return;
  context.setBusy(false);
  context.setError(formatGitError(error));
}

function fetchOrPullOutcome(
  context: SyncExecutionContext,
  operation: "fetch" | "pull",
  result: GitSyncExecuteResponse,
  t: I18nTranslate,
): SyncOutcomeView {
  const label = t(
    operation === "fetch" ? "gitClientWindow.sync.fetch" : "gitClientWindow.sync.pull",
  );
  const presentation = syncOutcomePresentation(label, result.status, t);
  const upstream = result.upstream;
  if (operation === "fetch" && result.status === "succeeded" && upstream?.gone === true) {
    return {
      ...syncOutcomeWithMetrics(context, presentation, t),
      deletedUpstream: { ref: upstream.ref, sourceBranch: result.branch },
    };
  }
  return syncOutcomeWithMetrics(context, presentation, t, result);
}

function settleFetchOrPullSync(
  context: SyncExecutionContext,
  operation: "fetch" | "pull",
  result: GitSyncExecuteResponse | undefined,
  t: I18nTranslate,
  optionalT: OptionalWidgetTranslate,
): Promise<void> | undefined {
  if (result === undefined) return undefined;
  const outcome = fetchOrPullOutcome(context, operation, result, t);
  if (operation !== "pull" || result.status !== "succeeded") {
    completeSync(context, outcome, true);
    return undefined;
  }
  return context.reconcileEditorBuffers(context.projectId).then(
    () => completeSync(context, outcome, true),
    () =>
      completeSync(
        context,
        { message: optionalT("gitClientWindow.sync.editorReconciliationFailed"), failed: true },
        true,
      ),
  );
}

type FetchOrPullRequest =
  { readonly kind: "fetch"; readonly remoteAlias: string | undefined } | PullConfirmation;

function previewMatchesConfirmation(request: FetchOrPullRequest, preview: GitSyncPreview): boolean {
  return (
    request.kind === "fetch" ||
    (preview.branch === request.branchName &&
      preview.upstream?.ref === request.upstreamRef &&
      preview.remote === request.remoteAlias)
  );
}

function runFetchOrPullSync(
  client: GitClientSeam,
  request: FetchOrPullRequest,
  context: SyncExecutionContext,
  t: I18nTranslate,
  optionalT: OptionalWidgetTranslate,
): void {
  const operation = request.kind;
  const input = { operation, projectId: context.projectId, remote: request.remoteAlias };
  void client
    .syncPreview(input)
    .then((preview) => {
      if (context.sequenceRef.current !== context.sequence) return undefined;
      const { pullTarget } = preview;
      if (!preview.executable || (operation === "pull" && pullTarget === undefined)) {
        completeSync(
          context,
          blockedOutcome(
            t("gitClientWindow.sync.blocked", {
              reason: preview.blockReason ?? t("gitClientWindow.sync.unavailableLower"),
            }),
          ),
          false,
        );
        return undefined;
      }
      if (!previewMatchesConfirmation(request, preview)) {
        const outcome = syncOutcomePresentation(t("gitClientWindow.sync.pull"), "checkout-busy", t);
        completeSync(context, syncOutcomeWithMetrics(context, outcome, t), true);
        return undefined;
      }
      return client.syncExecute(pullTarget === undefined ? input : { ...input, pullTarget });
    })
    .then(
      (result) => settleFetchOrPullSync(context, operation, result, t, optionalT),
      (error: unknown) => failSync(context, error),
    );
}

type PushInput = Parameters<GitClientSeam["pushPreview"]>[0];

function sendsCommits(syncView: SyncView): boolean {
  return syncView.action === "push" || syncView.action === "publish-upstream";
}

function pushInput(projectId: string, syncView: SyncView): PushInput | null {
  if (!sendsCommits(syncView)) return null;
  if (
    syncView.remoteAlias === undefined ||
    syncView.remoteBranchName === undefined ||
    syncView.sourceBranchName === undefined
  )
    return null;
  return {
    projectId,
    remoteAlias: syncView.remoteAlias,
    remoteBranchName: syncView.remoteBranchName,
    sourceBranchName: syncView.sourceBranchName,
    forcePush: false,
    setUpstreamTracking: syncView.setUpstreamTracking ?? false,
  };
}

/** The push stopped with a reason the window has words and a next step for. */
function settlePushNotice(
  context: SyncExecutionContext,
  input: PushInput,
  reason: PersonSendReason,
  repositoryMayHaveChanged: boolean,
): void {
  if (repositoryMayHaveChanged)
    notifyGitRepositoryStateInvalidated(context.projectId, context.repositoryRoot);
  if (context.sequenceRef.current !== context.sequence) return;
  context.setBusy(false);
  const { projectId, remoteBranchName: branch, sourceBranchName: sourceBranch } = input;
  context.setPushStage({ kind: "notice", reason, branch, sourceBranch, projectId });
  recordGitPresentation("git sync outcome");
}

/** The server's word for a repository that is there but could not be read just now. */
const REPOSITORY_READ_FAILED = "GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED";

function failPush(context: SyncExecutionContext, input: PushInput, error: unknown): void {
  if (isBrowserSessionWait(error)) settlePushNotice(context, input, "session-ended", false);
  // Without an answer the commits may have arrived: the person looks, nothing is sent again.
  else if (error instanceof UnansweredSendError)
    settlePushNotice(context, input, "no-answer", true);
  else if (error instanceof ApiError && error.code === REPOSITORY_READ_FAILED)
    settlePushNotice(context, input, "repository-unread", false);
  else if (error instanceof ApiError && error.code === "GIT_DELIVERY_BUSY")
    settlePushNotice(context, input, "keiko-busy", false);
  else failSync(context, error);
}

/** Reads what would leave the computer and asks the person, or says why it can't go out. */
function reviewPush(
  client: GitClientSeam,
  input: PushInput | null,
  context: SyncExecutionContext,
): void {
  if (input === null) {
    context.setBusy(false);
    return;
  }
  void client.pushPreview({ ...input, userInitiated: true }).then(
    ({ review, headCommitSha }) => {
      if (context.sequenceRef.current !== context.sequence) return;
      const refusal = review?.refusal;
      if (review === undefined || refusal !== undefined || headCommitSha === undefined) {
        settlePushNotice(context, input, knownRefusal(refusal ?? "no-branch"), false);
        return;
      }
      context.setBusy(false);
      // #3394: the commit is the one this review names, never read again when the person confirms.
      const reviewed = { ...input, verifiedCommitSha: headCommitSha, reviewDigest: review.digest };
      context.setPushStage({ kind: "ask", input: reviewed, review });
    },
    (error: unknown) => failPush(context, input, error),
  );
}

function sendPush(
  client: GitClientSeam,
  input: PushInput,
  context: SyncExecutionContext,
  t: I18nTranslate,
): void {
  void client.pushPropose(input).then(
    (result) => {
      if (isGitPersonSendRefused(result)) {
        settlePushNotice(context, input, knownRefusal(result.refusal), false);
        return;
      }
      const reason = pushRejectionReason(result.publishRejectionReason);
      if (reason !== undefined) {
        settlePushNotice(context, input, reason, true);
        return;
      }
      const label = t(
        input.setUpstreamTracking === true
          ? "gitClientWindow.sync.publishUpstream"
          : "gitClientWindow.sync.push",
      );
      const outcome = pushOutcomePresentation(label, result, t);
      completeSync(context, syncOutcomeWithMetrics(context, outcome, t), true);
    },
    (error: unknown) => failPush(context, input, error),
  );
}

interface GitSyncActionOptions {
  readonly client: GitClientSeam;
  readonly repositoryRoot: string | undefined;
  readonly selectedPath: string | null;
  readonly syncView: SyncView;
  readonly sequenceRef: RefObject<number>;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly setOutcome: Dispatch<SetStateAction<SyncOutcomeView | null>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setPushStage: Dispatch<SetStateAction<PushStage | null>>;
  readonly reconcileEditorBuffers: (root: string) => Promise<void>;
  readonly t: I18nTranslate;
  readonly optionalT: OptionalWidgetTranslate;
}

/** `review` reads what a push would send and asks; `push` sends what the person then confirmed. */
type SyncRequest =
  | FetchOrPullRequest
  | { readonly kind: "review"; readonly input?: PushInput }
  | { readonly kind: "push"; readonly input: PushInput };

function requestedProject(request: SyncRequest): string | undefined {
  if (request.kind === "pull") return request.projectId;
  return request.kind === "push" || request.kind === "review"
    ? request.input?.projectId
    : undefined;
}

/** What the sync button does now; a pull only comes with its own confirmation. */
function buttonRequest({ action, remoteAlias }: SyncView): SyncRequest | undefined {
  if (action === "fetch") return { kind: "fetch", remoteAlias };
  return action === "pull" ? undefined : { kind: "review" };
}

function runSyncRequest(
  { client, syncView, t, optionalT }: GitSyncActionOptions,
  request: SyncRequest,
  context: SyncExecutionContext,
): void {
  if (request.kind === "review")
    reviewPush(client, request.input ?? pushInput(context.projectId, syncView), context);
  else if (request.kind === "push") sendPush(client, request.input, context, t);
  else runFetchOrPullSync(client, request, context, t, optionalT);
}

function canRunSync({ disabled, action }: SyncView): boolean {
  return !disabled && action !== "blocked";
}

function useGitSyncAction(options: GitSyncActionOptions): (request?: SyncRequest) => void {
  const latest = useCommittedValueRef(options);
  return useCallback(
    (requested?: SyncRequest): void => {
      const { selectedPath: projectId, syncView } = latest.current;
      // What the person confirmed is sent whatever a refresh shows meanwhile: the server checks it.
      const confirmed = requested?.kind === "push";
      if (projectId === null || (!confirmed && !canRunSync(syncView))) return;
      const request = requested ?? buttonRequest(syncView);
      // A confirmation only counts in the repository it was given for.
      if (request === undefined || (requestedProject(request) ?? projectId) !== projectId) return;
      runSyncRequest(latest.current, request, beginSyncExecution({ ...latest.current, projectId }));
    },
    [latest],
  );
}

interface ActiveGitClientState {
  readonly status: GitRepositoryStatusResponse | null;
  readonly branches: readonly GitBranchListEntry[];
  readonly summary: GitRepositorySummary | null;
  readonly remotes: readonly GitRemoteSummary[];
  readonly history: GitHistoryResponse | null;
}

interface ActiveGitClientStateInput {
  readonly selectedPath: string | null;
  readonly statusProjectKey: string | null;
  readonly status: GitRepositoryStatusResponse | null;
  readonly branchesProjectKey: string | null;
  readonly branches: readonly GitBranchListEntry[];
  readonly summaryProjectKey: string | null;
  readonly summary: GitRepositorySummary | null;
  readonly remotesProjectKey: string | null;
  readonly remotes: readonly GitRemoteSummary[];
  readonly historyProjectKey: string | null;
  readonly history: GitHistoryResponse | null;
}

// A project key survives an external checkout. Only a summary for the displayed HEAD
// may supply the branch, tracking reference and action for a sync or a push preview.
function checkoutChanged(
  status: GitRepositoryStatusResponse | null,
  summary: GitRepositorySummary | null,
): boolean {
  if (!status?.available || !summary?.available) return false;
  return (
    status.branch !== summary.branch ||
    status.detached !== summary.detached ||
    status.headCommit !== summary.headCommit
  );
}

function summaryForCheckout(
  status: GitRepositoryStatusResponse | null,
  summary: GitRepositorySummary | null,
  error: string | null,
  t: OptionalWidgetTranslate,
): {
  readonly activeSummary: GitRepositorySummary | null;
  readonly staleSummary: boolean;
  readonly visibleSummaryError: string | null;
} {
  const staleSummary = checkoutChanged(status, summary);
  return {
    activeSummary: staleSummary ? null : summary,
    staleSummary,
    visibleSummaryError: staleSummary
      ? t("gitClientWindow.sync.branchChanged")
      : readErrorForDisplay(error, status),
  };
}

function activeGitClientState(input: ActiveGitClientStateInput): ActiveGitClientState {
  const path = input.selectedPath;
  return {
    status: path !== null && input.statusProjectKey === path ? input.status : null,
    branches: path !== null && input.branchesProjectKey === path ? input.branches : EMPTY_BRANCHES,
    summary: path !== null && input.summaryProjectKey === path ? input.summary : null,
    remotes: path !== null && input.remotesProjectKey === path ? input.remotes : [],
    history: path !== null && input.historyProjectKey === path ? input.history : null,
  };
}

function selectedHistoryEntry(
  history: GitHistoryResponse | null,
  selectedCommitSha: string | null,
): GitHistoryEntry | null {
  return history?.entries.find((entry) => entry.sha === selectedCommitSha) ?? null;
}

function syncViewForDisplay(
  syncView: SyncView,
  summaryError: string | null,
  t: I18nTranslate,
  hasActiveConflicts: boolean,
): SyncView {
  if (summaryError === null || hasActiveConflicts) return syncView;
  if (syncView.readFailed === true) return syncView;
  return {
    action: "blocked",
    label: t("gitClientWindow.sync.unavailable"),
    description: summaryError,
    disabled: true,
  };
}

function readFailureKey(
  response: { readonly available: boolean; readonly reason?: string | undefined },
  fallback: OptionalWidgetMessageKey,
): OptionalWidgetMessageKey | null {
  if (response.available) return null;
  return isGitReadTimeout(response) ? "chat.git.reason.timedOut" : fallback;
}

// A failed branch or summary read shows its own Retry, except while the repository itself is
// unavailable for a STRUCTURAL reason: the changes pane already says why, and a Retry there would
// misstate a folder that is not a Git repository as a failed read. A genuinely FAILED status read
// (STATUS_READ.failureKey below) must not hide the branch/summary Retry the same way — it has its
// own Retry now, so it no longer needs branches/summary to defer to it (PR #3625 review).
function readErrorForDisplay(
  error: string | null,
  status: GitRepositoryStatusResponse | null,
): string | null {
  if (status === null || status.available) return error;
  return isFailedGitRead(status.reason) ? error : null;
}

function readFailureForDisplay(
  read: GitReadState<unknown>,
  status: GitRepositoryStatusResponse | null,
): BranchReadFailure | null {
  const message = readErrorForDisplay(read.error, status);
  return message === null ? null : { message, timedOut: read.timedOut, busy: read.loading };
}

function sidebarMaxWidth(bodyWidth: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, bodyWidth - RIGHT_PANE_MIN_WIDTH));
}

function clampSidebarWidth(width: number, bodyWidth: number): number {
  return Math.min(Math.max(width, SIDEBAR_MIN_WIDTH), sidebarMaxWidth(bodyWidth));
}

function bodyWidthForResize(bodyRef: RefObject<HTMLDivElement | null>): number {
  const width = bodyRef.current?.getBoundingClientRect().width ?? 0;
  return width > 0 ? width : SIDEBAR_MAX_WIDTH + RIGHT_PANE_MIN_WIDTH;
}

function CommitWorkspacePane({
  children,
  label,
}: {
  readonly children: ReactNode;
  readonly label: string;
}): ReactNode {
  return (
    <section
      className={styles.cmpWorkspacePane}
      aria-label={label}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The right pane remains a named keyboard-scrollable region while it hosts the commit workspace.
      tabIndex={0}
    >
      {children}
    </section>
  );
}

interface GitRightPaneContentProps {
  readonly mode: RightPaneMode;
  readonly diffPane: ReactNode;
  readonly pullRequestPane: ReactNode;
  readonly mergePane: ReactNode;
  readonly rightPaneRef: RefObject<HTMLDivElement | null>;
  readonly returnToDiff: () => void;
  readonly t: I18nTranslate;
}

function GitRightPaneContent(props: GitRightPaneContentProps): ReactNode {
  if (props.mode === "diff") return props.diffPane;
  const label =
    props.mode === "pull-request"
      ? props.t("gitClientWindow.panel.pullRequest")
      : props.t("gitClientWindow.panel.merge");
  const content = props.mode === "pull-request" ? props.pullRequestPane : props.mergePane;
  return (
    <section ref={props.rightPaneRef} style={PANE_STYLE} aria-label={label}>
      <div className={styles.cmpDiffHeader}>
        <Button onClick={props.returnToDiff}>
          <span aria-hidden="true" className={styles.cmpBackIcon}>
            <ChevronRightIcon size={12} />
          </span>
          {props.t("gitClientWindow.action.backToDiff")}
        </Button>
      </div>
      {content}
    </section>
  );
}

interface OptionalContentProps {
  readonly visible: boolean;
  readonly children: ReactNode;
}

function OptionalContent({ visible, children }: OptionalContentProps): ReactNode {
  return visible ? children : null;
}

function commitComposerLayout(
  mode: RightPaneMode,
  tab: ChangesTab,
  selectedChangePath: string | null,
): "workspace" | "sidebar" {
  return mode === "diff" && tab === "changes" && selectedChangePath === null
    ? "workspace"
    : "sidebar";
}

function shouldShowBranchOutcome(
  dialogOpen: boolean,
  error: string | null,
  outcome: GitMutationOutcome | null,
): boolean {
  return !dialogOpen && (error !== null || (outcome !== null && outcome.status !== "succeeded"));
}

function repositoryRootForMutation(
  status: GitRepositoryStatusResponse | null,
  statusProjectKey: string | null,
  selectedPath: string | null,
): string | undefined {
  return statusProjectKey === selectedPath ? availableRepositoryRoot(status) : undefined;
}

function availableRepositoryRoot(status: GitRepositoryStatusResponse | null): string | undefined {
  if (status?.available !== true) return undefined;
  return status.repositoryRoot ?? status.root;
}

function lastPathSegment(path: string): string {
  let segment = "";
  for (const part of path.split(/[\\/]/u)) {
    if (part.length > 0) segment = part;
  }
  return segment.length > 0 ? segment : path;
}

function displayLabel(value: string | undefined): string | undefined {
  const label = value?.trim();
  return label === undefined || label.length === 0 ? undefined : label;
}

function lockedRepositoryName(path: string, label: string | undefined): string {
  return displayLabel(label) ?? lastPathSegment(path);
}

function lockedRepositoryProjection(
  selectedPath: string | null,
  lockedToActiveRoot: boolean,
  lockedRepositoryLabel: string | undefined,
): ProjectWithAvailability | null {
  if (!lockedToActiveRoot || selectedPath === null) return null;
  return {
    path: selectedPath,
    name: lockedRepositoryName(selectedPath, lockedRepositoryLabel),
    favorite: false,
    createdAt: 0,
    lastOpenedAt: 0,
    available: true,
    workspaceAvailable: true,
  };
}

function repositoryToolbarList(
  repositories: readonly ProjectWithAvailability[],
  selectedPath: string | null,
  lockedToActiveRoot: boolean,
  lockedRepositoryLabel: string | undefined,
): readonly ProjectWithAvailability[] {
  const locked = lockedRepositoryProjection(
    selectedPath,
    lockedToActiveRoot,
    lockedRepositoryLabel,
  );
  if (locked === null || repositories.some((repo) => repo.path === locked.path))
    return repositories;
  return [locked, ...repositories];
}

// Exactly `ClientGitRetryOperation` (keiko-contracts): the three reads a manual Retry control ever
// attempts. Aliased under this file's own name since every read-spec/retry symbol here already reads
// "GitRead…", but kept as one type so the wire vocabulary and this file's own can never drift apart.
type GitReadOperation = ClientGitRetryOperation;

// A manual retry's read carries its minted id; every read carries the signal that ends it when a
// newer read of the same window supersedes it, so the BFF stops the Git work nobody waits for.
interface GitReadFetchOptions {
  readonly correlationId?: string | undefined;
  readonly signal: AbortSignal;
}

// One repository read of the window: how it is fetched, when an answer that resolved is still a
// failed read, and — only then — the closed reason it gave. `for-each-ref` or a transient
// `git status` failing answers HTTP 200 with `available: false`, and that gets the same message and
// Retry as a rejection (PR #3625 review).
interface GitReadSpec<T> {
  // Set where an empty answer is one a later refresh may replace.
  readonly isEmpty?: (response: T) => boolean;
  readonly operation: GitReadOperation;
  // `correlationId` is a manual retry's minted id, sent with its request so the server's lines for
  // that read join the retry's attempt and settlement lines; an automatic read carries its own request id.
  readonly fetch: (client: GitClientSeam, path: string, options: GitReadFetchOptions) => Promise<T>;
  readonly failureKey: (response: T) => OptionalWidgetMessageKey | null;
  readonly reason: (response: T) => string | undefined;
}

// A status read used to treat every RESOLVED response as success — `for-each-ref`/`git status`
// erroring or timing out answers HTTP 200 with `available: false`, and that failed read had no
// reachable Retry at all (PR #3625 review). Only process failures need a Retry. Every
// other unavailable reason is still explained by the changes pane itself, never as a failure.
const STATUS_READ: GitReadSpec<GitRepositoryStatusResponse> = {
  operation: "status-read",
  fetch: (client, path, options) => client.getStatus(path, { ...options, hideKeikoFiles: true }),
  failureKey: (response) =>
    isFailedGitRead(response.reason)
      ? readFailureKey(response, "gitClientWindow.status.loadFailed")
      : null,
  reason: (response) => response.reason,
};

const UNFILTERED_STATUS_READ: GitReadSpec<GitRepositoryStatusResponse> = {
  ...STATUS_READ,
  fetch: (client, path, options) => client.getStatus(path, { ...options, hideKeikoFiles: false }),
};

// Only where neither read names a remote: a single one is enough to leave the way open.
function hasNoRemote(
  summary: GitRepositorySummary | null | undefined,
  remotes: readonly unknown[],
): boolean {
  return summary?.available === true && summary.remotes.length === 0 && remotes.length === 0;
}

// Adding a remote changes no `git status`, so nothing else re-reads it: while none is known, the
// return to the window does, and so does the timed check (FU-1220-11.14).
function useRemoteRecheck(): {
  readonly revision: number;
  readonly missingRef: RefObject<boolean>;
  readonly onReturn: () => void;
} {
  const [revision, setRevision] = useState(0);
  const missingRef = useRef(false);
  const onReturn = useCallback((): void => {
    if (missingRef.current) setRevision((value): number => value + 1);
  }, []);
  return { revision, missingRef, onReturn };
}

/** Keiko's own files stay out of the changes until the person asks, per repository and per visit. */
function useKeikoFileReveal(selectedPath: string | null): {
  readonly hideKeikoFiles: boolean;
  readonly statusSpec: GitReadSpec<GitRepositoryStatusResponse>;
  readonly toggleKeikoFiles: () => void;
} {
  const [revealedRoot, setRevealedRoot] = useState<string | null>(null);
  const hideKeikoFiles = revealedRoot === null || revealedRoot !== selectedPath;
  useLayoutEffect((): void => {
    setRevealedRoot(null);
  }, [selectedPath]);
  return {
    hideKeikoFiles,
    statusSpec: hideKeikoFiles ? STATUS_READ : UNFILTERED_STATUS_READ,
    toggleKeikoFiles: () => setRevealedRoot(hideKeikoFiles ? selectedPath : null),
  };
}

const BRANCHES_READ: GitReadSpec<GitBranchListResponse> = {
  operation: "branches-read",
  fetch: (client, path, options) => client.listBranches(path, options),
  failureKey: (response) => readFailureKey(response, "gitClientWindow.branch.loadFailed"),
  reason: (response) => response.reason,
};

const SUMMARY_READ: GitReadSpec<GitRepositorySummary> = {
  operation: "summary-read",
  fetch: (client, path, options) => client.getSummary(path, options),
  failureKey: (response) => readFailureKey(response, "gitClientWindow.sync.summaryUnavailable"),
  reason: (response) => response.reason,
};

// Structural refusals stay with the changes pane, like the status read; an unavailable answer that
// is a failed read must never look like a repository without remotes.
const REMOTES_READ: GitReadSpec<GitRemotesResponse> = {
  operation: "remotes-read",
  // A list with nothing in it is not one to keep: the person may have added a remote since.
  isEmpty: (response) => response.remotes.length === 0,
  fetch: (client, path, options) => client.getRemotes(path, options),
  failureKey: (response) =>
    isFailedGitRead(response.reason)
      ? readFailureKey(response, "gitClientWindow.remotes.loadFailed")
      : null,
  reason: (response) => response.reason,
};

const NO_REMOTES: readonly GitRemoteSummary[] = [];

function remotesOf(response: GitRemotesResponse | null): readonly GitRemoteSummary[] {
  return response?.available === true ? response.remotes : NO_REMOTES;
}

// The redirect of the very remote, and direction, the sync button uses.
function redirectOf(remotes: readonly GitRemoteSummary[], view: GitSyncView): string | undefined {
  const remote = remotes.find(({ name }) => name === view.remoteAlias);
  return view.action === "push" || view.action === "publish-upstream"
    ? remote?.pushRedirectedTo
    : remote?.redirectedTo;
}

interface GitReadState<T> {
  readonly response: T | null;
  readonly projectKey: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  // The failure was a deadline, reported by the server or reached in the browser.
  readonly timedOut: boolean;
}

interface GitRead<T> extends GitReadState<T> {
  // The operator's Retry: the same load, recorded with how it settled.
  readonly retry: () => void;
}

interface GitReadInput<T> {
  readonly client: GitClientSeam;
  readonly selectedPath: string | null;
  readonly spec: GitReadSpec<T>;
  readonly optionalT: OptionalWidgetTranslate;
  // A session redemption or a mutation's revision bump re-reads.
  readonly redemptions: number;
  readonly statusRevision: number;
  readonly onLoaded?: ((response: T) => void) | undefined;
  // PERF-5: a response this load may adopt instead of reading again (the ambient probe's fresh
  // status). Never used for a manual Retry, which always reads.
  readonly takePrefetched?: ((path: string) => T | null) | undefined;
}

const IDLE_READ: GitReadState<never> = {
  response: null,
  projectKey: null,
  loading: false,
  error: null,
  timedOut: false,
};

// Removes and returns this sequence's retry, if `manualRetry` requested the load. Consuming it
// means a duplicate settle of the same sequence can never report twice.
function takeRetry(
  retryAttempts: Map<number, GitReadRetryReport>,
  sequence: number,
): GitReadRetryReport | undefined {
  const retried = retryAttempts.get(sequence);
  retryAttempts.delete(sequence);
  return retried;
}

// Everything one load's settlement needs, carried as one value so the resolve/reject handlers below
// stay small extracted functions rather than closures re-capturing `useGitRead`'s own locals — kept
// under the repo's max-lines-per-function ceiling as its own concern, not a behavioral seam.
interface GitReadSettleArgs<T> {
  readonly correlationId: string | undefined;
  readonly spec: GitReadSpec<T>;
  readonly selectedPath: string;
  readonly sequence: number;
  readonly sequenceRef: RefObject<number>;
  readonly retryAttempts: Map<number, GitReadRetryReport>;
  readonly optionalT: OptionalWidgetTranslate;
  readonly setState: Dispatch<SetStateAction<GitReadState<T>>>;
  readonly onLoaded: ((response: T) => void) | undefined;
}

function settleGitReadResponse<T>(args: GitReadSettleArgs<T>, response: T): void {
  const retried = takeRetry(args.retryAttempts, args.sequence);
  if (args.sequenceRef.current !== args.sequence) {
    retried?.superseded();
    return;
  }
  const failureKey = args.spec.failureKey(response);
  const error = failureKey === null ? null : args.optionalT(failureKey);
  const timedOut = isGitReadTimeout(response);
  args.setState({ response, projectKey: args.selectedPath, loading: false, error, timedOut });
  args.onLoaded?.(response);
  if (error === null) retried?.recovered();
  else if (retried !== undefined) retried.failed(undefined, args.spec.reason(response));
  else reportAutomaticReadFailure(args.spec.operation, args.correlationId);
}

// A newer read of the window aborts the older read's request; the rejection that follows is that
// supersession itself, never a failure of the read.
function isCancelledRead(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

function settleGitReadFailure<T>(args: GitReadSettleArgs<T>, error: unknown): void {
  const retried = takeRetry(args.retryAttempts, args.sequence);
  if (retried === undefined && !isCancelledRead(error)) {
    reportAutomaticReadFailure(args.spec.operation, args.correlationId, error);
  }
  if (args.sequenceRef.current !== args.sequence) {
    if (isCancelledRead(error)) {
      retried?.superseded();
      return;
    }
    // The newer read keeps owning the window, but a superseded retry whose request itself rejected
    // is still a failed request: one that failed in the browser reached no server line that could
    // recover its kind, frames or cause, so it reports as a failed retry (PR #3625 review).
    retried?.failed(error);
    return;
  }
  const timedOut = isGitReadTimeout(error);
  args.setState({
    response: null,
    projectKey: args.selectedPath,
    loading: false,
    error: timedOut ? args.optionalT("chat.git.reason.timedOut") : formatGitError(error),
    timedOut,
  });
  retried?.failed(error);
}

// A probed status waits at most this long for the refresh it triggered; a later one reads again.
const PROBED_STATUS_TTL_MS = 2_000;

interface ProbedStatus {
  readonly path: string;
  readonly response: GitRepositoryStatusResponse;
  readonly hideKeikoFiles: boolean;
  readonly at: number;
}

// The older read's answer is ignored by its sequence; ending its request also stops its Git work.
function supersedeGitRead(ref: RefObject<AbortController | null>): AbortSignal {
  ref.current?.abort();
  const controller = new AbortController();
  ref.current = controller;
  return controller.signal;
}

// A refresh keeps the last good answer on screen, never a failed one: that would read as a settled
// "unavailable" while Keiko is reading again. The failure itself stays, with its Retry busy, until
// the new read settled; only a read of another repository starts without it.
function readAgain<T>(selectedPath: string) {
  return (current: GitReadState<T>): GitReadState<T> => {
    const failed = current.error !== null && current.projectKey === selectedPath;
    const response = current.error === null ? current.response : null;
    return {
      ...current,
      response,
      loading: true,
      error: failed ? current.error : null,
      timedOut: failed && current.timedOut,
    };
  };
}

function useGitReadRefresh<T>(
  { spec, redemptions, statusRevision }: GitReadInput<T>,
  state: GitReadState<T>,
  load: (manualRetry: boolean) => void,
): void {
  // A working-tree refresh can recover a failed remotes read. Reuse a good list and
  // leave an in-flight attempt alone. A new repository or session always reads.
  const refresh = useEffectEvent((): void => {
    const wanted =
      spec.operation !== "remotes-read" ||
      state.error !== null ||
      (state.response !== null && spec.isEmpty?.(state.response) === true);
    if (wanted && !(spec.operation === "remotes-read" && state.loading)) load(false);
  });
  const previous = useRef({ load, redemptions, statusRevision });
  useEffect(() => {
    const last = previous.current;
    previous.current = { load, redemptions, statusRevision };
    if (
      last.load === load &&
      last.redemptions === redemptions &&
      last.statusRevision !== statusRevision
    ) {
      refresh();
    } else {
      load(false);
    }
  }, [load, redemptions, statusRevision]);
}

// A prefetched status already has its probe's request. Assign an id only for a new read.
function gitReadCorrelationId(
  prefetched: unknown,
  retry: GitReadRetryReport | undefined,
): string | undefined {
  return prefetched === null ? (retry?.correlationId ?? newClientCorrelationId()) : undefined;
}

function useGitRead<T>(input: GitReadInput<T>): GitRead<T> {
  const { client, selectedPath, spec, optionalT, onLoaded } = input;
  const { takePrefetched } = input;
  const [state, setState] = useState<GitReadState<T>>(IDLE_READ);
  const sequenceRef = useRef(0);
  const retryAttemptsRef = useRef(new Map<number, GitReadRetryReport>());
  const inFlightRef = useRef<AbortController | null>(null);
  const load = useCallback(
    (manualRetry: boolean): void => {
      sequenceRef.current += 1;
      const sequence = sequenceRef.current;
      const signal = supersedeGitRead(inFlightRef);
      if (selectedPath === null) {
        setState(IDLE_READ);
        return;
      }
      // The attempt is recorded before the request goes out, and the request carries its id.
      const retried = manualRetry ? beginGitReadRetry(spec.operation) : undefined;
      if (retried !== undefined) retryAttemptsRef.current.set(sequence, retried);
      setState(readAgain<T>(selectedPath));
      const prefetched = manualRetry ? null : (takePrefetched?.(selectedPath) ?? null);
      const correlationId = gitReadCorrelationId(prefetched, retried);
      const args: GitReadSettleArgs<T> = {
        correlationId,
        spec,
        selectedPath,
        sequence,
        sequenceRef,
        retryAttempts: retryAttemptsRef.current,
        optionalT,
        setState,
        onLoaded,
      };
      const read =
        prefetched === null
          ? spec.fetch(client, selectedPath, { correlationId, signal })
          : Promise.resolve(prefetched);
      void read.then(
        (response) => settleGitReadResponse(args, response),
        (error: unknown) => settleGitReadFailure(args, error),
      );
    },
    [client, onLoaded, optionalT, selectedPath, spec, takePrefetched],
  );
  useGitReadRefresh(input, state, load);
  const retry = useCallback((): void => {
    load(true);
  }, [load]);
  // Until the effect above runs, the state still belongs to the repository shown before.
  return { ...state, error: state.projectKey === selectedPath ? state.error : null, retry };
}

// Remotes have no pane of their own, so a failed read says so here, in Keiko's own words.
function RemotesReadNotice({
  failure,
  onRetry,
}: {
  readonly failure: BranchReadFailure | null;
  readonly onRetry: () => void;
}): ReactNode {
  const optionalT = useOptionalWidgetTranslate();
  const repository = useRepositoryMessages();
  if (failure === null) return null;
  return (
    <div className={styles.cmpNotice}>
      <GitReadNotice
        read="gitRemotes"
        message={optionalT("gitClientWindow.remotes.loadFailed")}
        note={repository["gitClientWindow.remotes.impact"]}
        timedOut={failure.timedOut}
        busy={failure.busy}
        onRetry={onRetry}
      />
    </div>
  );
}

// A branch action's outcome, and the branch a failed follow-up switch left created (#3645).
function BranchOutcomeBanner({
  outcome,
  error,
  optionalT,
}: {
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
  readonly optionalT: OptionalWidgetTranslate;
}): ReactNode {
  const createdBranchName = outcome?.createdBranchName;
  return (
    <div className={styles.cmpNotice}>
      {createdBranchName === undefined ? null : (
        <output data-testid="git-branch-created-notice" className={styles.cmpCreatedBranch}>
          {optionalT("gitClientWindow.branch.createdPendingSwitch", { branch: createdBranchName })}
        </output>
      )}
      <MutationOutcome outcome={outcome} error={error} testid="git-branch-outcome" />
    </div>
  );
}

/**
 * Why the last push did not go out. A step can take the notice away, so its place keeps the focus.
 */
function PushNotice({
  stage,
  projectId,
  branch,
  steps,
}: {
  readonly stage: PushStage | null;
  readonly projectId: string | null;
  /** The branch in use; the steps would act on it. */
  readonly branch: string | undefined;
  readonly steps: PersonSendSteps;
}): ReactNode {
  const place = useRef<HTMLDivElement>(null);
  const shown = stage?.kind === "notice" && stage.projectId === projectId ? stage : null;
  const stepsFromHere = Object.fromEntries(
    Object.entries(shown?.sourceBranch === branch ? steps : {}).map(([step, run]) => [
      step,
      (trigger: HTMLButtonElement): void => {
        place.current?.focus();
        run(trigger);
      },
    ]),
  );
  return (
    <div ref={place} tabIndex={-1} className={shown === null ? undefined : styles.cmpPushNotice}>
      {shown === null ? null : (
        <PersonSendNotice
          reason={shown.reason}
          operation="push"
          branch={shown.branch}
          steps={stepsFromHere}
        />
      )}
    </div>
  );
}

/**
 * The push button is disabled while a push runs, which can take longer than the dialog waits to give
 * the focus back. Once it is over the button gets it, unless the person went elsewhere.
 */
function useFocusAfterPush(busy: boolean): (target: HTMLElement | null) => void {
  const waiting = useRef<HTMLElement | null>(null);
  // Finish the preview commit before a person can answer. A late passive effect
  // from that preview could consume the trigger saved for the actual push.
  useLayoutEffect(() => {
    if (busy) return;
    const target = waiting.current;
    waiting.current = null;
    if (target?.isConnected === true && document.activeElement === document.body) target.focus();
  }, [busy]);
  return useCallback((target): void => {
    waiting.current = target;
  }, []);
}

/** The notice belongs to the branch it was shown on: switching away answers it. */
function useNoticeOfBranch(
  branch: string | undefined,
  setPushStage: Dispatch<SetStateAction<PushStage | null>>,
): void {
  const shownBranch = useRef(branch);
  useEffect(() => {
    if (branch === undefined || branch === shownBranch.current) return;
    shownBranch.current = branch;
    setPushStage((stage) => (stage?.kind === "notice" ? null : stage));
  }, [branch, setPushStage]);
}

/**
 * A repository failure while a repository is shown: picking another repository from the toolbar
 * that cannot connect, or a repository list that fails to reload. The connect panel shows the same
 * failure when no repository is shown (#4103 F2). A window locked to the active task workspace
 * never switches repository and never depends on the list, so it shows neither (#3390).
 */
function ConnectedRepositoryError({
  lockedToActiveRoot,
  selectedPath,
  error,
  busy,
  onRetry,
}: {
  readonly lockedToActiveRoot: boolean;
  readonly selectedPath: string | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  if (lockedToActiveRoot || selectedPath === null || error === null) return null;
  return (
    <div className={styles.cmpNotice}>
      <RepositoryErrorNotice error={error} busy={busy} onRetry={onRetry} />
    </div>
  );
}

/** What Retry does about a repository failure. */
type RepositoryRetry =
  | { readonly kind: "reload-list" }
  | { readonly kind: "switch"; readonly path: string }
  | { readonly kind: "hand-off"; readonly path: string };

/**
 * The window's repository error with its retry target: a failed switch keeps the repository it
 * tried, a failed or refused hand-off keeps the handed-off folder. Both live in one state, so the
 * target can never outlive the error it caused.
 */
interface RepositoryFailure {
  readonly message: string;
  readonly retry: RepositoryRetry;
  /** The list is or was loaded again. The notice stays until the selection is decided on it. */
  readonly reread?: true;
}

const RELOAD_LIST: RepositoryRetry = { kind: "reload-list" };

function repositoryFailure(
  message: string,
  retry: RepositoryRetry = RELOAD_LIST,
): RepositoryFailure {
  return { message, retry };
}

interface RepositoryRetryActions {
  readonly reconnect: (path: string) => void;
  readonly handOffAgain: (path: string) => void;
  readonly reloadList: () => void;
}

function repositoryFailureMessage(failure: RepositoryFailure | null): string | null {
  return failure === null ? null : failure.message;
}

// While its reloaded list is being decided, a notice does not hold that decision back.
function undecidedFailureMessage(failure: RepositoryFailure | null): string | null {
  return failure?.reread === true ? null : repositoryFailureMessage(failure);
}

// A repeated refusal replaces the notice in place, so its Retry keeps the focus. A hand-off that now
// connects takes the notice over until it settles. Any other decision on the reloaded list ends it.
function failureAfterDecision(
  failure: RepositoryFailure | null,
  decision: ReturnType<typeof decideRepositorySelection>,
  listLoading: boolean,
): RepositoryFailure | null {
  if (failure?.reread !== true || decision.kind === "refuse" || listLoading) return failure;
  return decision.kind === "connect-hand-off"
    ? repositoryFailure(failure.message, { kind: "hand-off", path: decision.path })
    : null;
}

function retriesRepository(failure: RepositoryFailure | null, path: string | null): boolean {
  const retry = failure?.retry;
  return retry !== undefined && retry.kind !== "reload-list" && retry.path === path;
}

// While Retry owns the notice, a background read of the list cannot drop it. An unrelated removal
// preserves a switch or hand-off failure even when its Retry has not started yet (#4667).
function keepsFailureAcrossListRefresh(
  failure: RepositoryFailure,
  listRetry: RepositoryFailure | undefined,
  connectingPath: string | null,
  removedPath: string | undefined,
): boolean {
  return (
    failure === listRetry ||
    retriesRepository(failure, connectingPath) ||
    (removedPath !== undefined && failure.retry.kind !== "reload-list")
  );
}

/**
 * The notice while the list is read again. Removing its own target ends it at once. Any other notice
 * stays in place, so a focused Retry keeps the focus: one that outlives the read unchanged, one that
 * does not until the reloaded list has decided (`failureAfterDecision`).
 */
function failureDuringListRefresh(
  failure: RepositoryFailure | null,
  listRetry: RepositoryFailure | undefined,
  connectingPath: string | null,
  removedPath: string | undefined,
): RepositoryFailure | null {
  if (failure === null || retriesRepository(failure, removedPath ?? null)) return null;
  return keepsFailureAcrossListRefresh(failure, listRetry, connectingPath, removedPath)
    ? failure
    : { ...failure, reread: true };
}

/**
 * Retry after a repository failure: a failed switch connects its repository again, and a failed or
 * refused hand-off runs that hand-off again on a freshly loaded repository list. Any other failure
 * reloads the list. While the list itself has failed nothing can be decided, so Retry reloads it
 * first, even after a later failed switch.
 */
function retryRepositoryFailure(
  failure: RepositoryFailure | null,
  listFailed: boolean,
  actions: RepositoryRetryActions,
): void {
  const retry = failure === null ? RELOAD_LIST : failure.retry;
  if (retry.kind === "switch" && !listFailed) {
    actions.reconnect(retry.path);
    return;
  }
  // The list starts loading first, so an armed hand-off is never decided on the list that refused it.
  actions.reloadList();
  if (retry.kind === "hand-off") actions.handOffAgain(retry.path);
}

const INDEX_MAY_HAVE_CHANGED: ReadonlySet<GitMutationOutcome["status"]> = new Set([
  "succeeded",
  "failed",
  "recovery-required",
]);

function failedHistoryPath(history: GitHistoryResponse, path: string): string | null {
  return isFailedHistory(history) ? path : null;
}

// A manual retry's id goes with its request, so the server's lines join its attempt.
function readHistoryPage(
  client: GitClientSeam,
  input: Parameters<GitClientSeam["getHistory"]>[0],
  retried: GitReadRetryReport | null,
): ReturnType<GitClientSeam["getHistory"]> {
  if (retried === null) return client.getHistory(input);
  return client.getHistory(input, { correlationId: retried.correlationId });
}

// A deadline reached in the browser reads the same as one the server reported.
function timedOutHistory(root: string): GitHistoryResponse {
  return {
    schemaVersion: "1",
    root,
    available: false,
    state: "unavailable",
    reason: "timeout",
    entries: [],
    limit: HISTORY_PAGE_SIZE,
    skip: 0,
    truncated: false,
  };
}

function branchListOf(response: GitBranchListResponse | null): readonly GitBranchListEntry[] {
  return response?.available === true ? response.branches : EMPTY_BRANCHES;
}

type WindowStatus = GitRepositoryStatusResponse | null | undefined;

// Git cannot commit onto a new branch, switch or create one during an unfinished merge, rebase,
// cherry-pick or revert: the window offers none of them until the operation is done.
function unlessOperationIn<T>(status: WindowStatus, value: T): T | undefined {
  return status?.operationInProgress === undefined ? value : undefined;
}

function detachedStartOf(status: WindowStatus): string | undefined {
  return status?.detached === true ? unlessOperationIn(status, status.headCommit) : undefined;
}

function operationBlockedReason(
  status: WindowStatus,
  t: OptionalWidgetTranslate,
): string | undefined {
  const operation = status?.operationInProgress;
  return operation === undefined ? undefined : t(`gitClientWindow.ui.operation.${operation}`);
}

interface SendSteps {
  readonly createBranch: (trigger: HTMLButtonElement) => void;
  readonly sync: () => void;
  readonly fetch: () => void;
}

/** What the window can do after a push stopped. */
function pushSteps(syncView: SyncView, { createBranch, sync, fetch }: SendSteps): PersonSendSteps {
  return {
    createBranch,
    fetch,
    ...(sendsCommits(syncView) ? { checkAgain: sync, tryAgain: sync } : {}),
  };
}

/** What the window can do after a pull request stopped: nothing it could not start right now. */
function pullRequestSteps(
  syncView: SyncView,
  syncBusy: boolean,
  origin: boolean,
  steps: Pick<SendSteps, "createBranch"> & Pick<PersonSendSteps, "fetch" | "push">,
): PersonSendSteps {
  return syncBusy || !canRunSync(syncView) || !origin
    ? { createBranch: steps.createBranch }
    : steps;
}

function reviewPushStep(
  projectId: string | null,
  branch: string | undefined,
  returnFocus: RefObject<HTMLElement | null>,
  runSync: (request: SyncRequest) => void,
): Pick<PersonSendSteps, "push"> {
  if (projectId === null || branch === undefined) return {};
  return {
    push: (): void => {
      returnFocus.current = document.activeElement as HTMLElement | null;
      runSync(reviewOriginPush(projectId, branch));
    },
  };
}

function reviewOriginPush(projectId: string, branch: string): SyncRequest {
  return {
    kind: "review",
    input: {
      projectId,
      sourceBranchName: branch,
      remoteAlias: "origin",
      remoteBranchName: branch,
      forcePush: false,
      setUpstreamTracking: false,
    },
  };
}

type PendingPushReview = Extract<PushStage, { readonly kind: "ask" }>;

function pushQuestionFor(
  stage: PushStage | null,
  projectId: string | null,
): PendingPushReview | null {
  return stage?.kind === "ask" && stage.input.projectId === projectId ? stage : null;
}

function syncViewWithPushReview(
  view: SyncView,
  stage: PendingPushReview | null,
  t: OptionalWidgetTranslate,
): SyncView {
  if (stage === null || !sendsCommits(view)) return view;
  const { remoteAlias, sourceBranchName, remoteBranchName } = stage.input;
  if (
    view.remoteAlias !== remoteAlias ||
    view.sourceBranchName !== sourceBranchName ||
    view.remoteBranchName !== remoteBranchName
  )
    return view;
  return { ...view, description: pushReviewCountText(stage.review.commitCount, t) };
}

function PushQuestion({
  stage,
  onAnswer,
}: {
  readonly stage: PendingPushReview | null;
  readonly onAnswer: (confirmed: boolean) => void;
}): ReactNode {
  if (stage === null) return null;
  return (
    <PersonPushConfirmDialog
      review={stage.review}
      headCommit={stage.input.verifiedCommitSha}
      onCancel={() => onAnswer(false)}
      onConfirm={() => onAnswer(true)}
    />
  );
}

function usePushAnswer({
  stage,
  setStage,
  busy,
  returnFocusRef,
  runSync,
}: {
  readonly stage: PushStage | null;
  readonly setStage: (stage: PushStage | null) => void;
  readonly busy: boolean;
  readonly returnFocusRef: { current: HTMLElement | null };
  readonly runSync: (request: SyncRequest) => void;
}): (confirmed: boolean) => void {
  const focusAfterPush = useFocusAfterPush(busy);
  return useCallback(
    (confirmed: boolean): void => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (confirmed && stage?.kind === "ask") {
        focusAfterPush(target);
        runSync({ kind: "push", input: stage.input });
      } else setStage(null);
      restoreModalTriggerFocus(target);
    },
    [focusAfterPush, returnFocusRef, runSync, setStage, stage],
  );
}

// Only a status read for this selection may authorize writes or restore a private commit draft.
function useCheckoutDraft(
  selectedPath: string | null,
  statusRead: GitReadState<GitRepositoryStatusResponse>,
  windowId: string | undefined,
): {
  readonly mutationRepositoryRoot: string | undefined;
  readonly draft: ReturnType<typeof useRepositoryCommitDraft>;
  readonly composerProjectId: string | null;
  readonly notice: ReactNode;
} {
  const mutationRepositoryRoot = repositoryRootForMutation(
    statusRead.response,
    statusRead.projectKey,
    selectedPath,
  );
  const draft = useRepositoryCommitDraft(
    selectedPath,
    mutationRepositoryRoot === undefined ? undefined : statusRead.response?.commitDraftOwner,
    windowId,
  );
  return {
    mutationRepositoryRoot,
    draft,
    composerProjectId: draft.persistence === undefined ? null : selectedPath,
    notice: (
      <RepositoryCommitDraftNotice
        persistence={draft.persistence}
        recovery={draft.recovery}
        unverified={selectedPath !== null && !statusRead.loading}
      />
    ),
  };
}

interface RepositoryClosing {
  /** Missing where the window is bound to one repository or keeps no configuration to say so in. */
  readonly closeRepository: (() => void) | undefined;
  readonly removal: RepositoryRemoval;
  readonly startPageHeadingRef: RefObject<HTMLHeadingElement | null>;
}

// Both closing and confirming removal can unmount the checkout. Reuse the same save barrier
// as repository switching, and discard a delayed answer after cancellation or a newer selection.
function useGuardedDeparture(
  leaveCheckout: () => Promise<boolean>,
  sequence: { current: number },
  selectedPath: string | null,
  removal: RepositoryRemoval,
): (action: () => void) => void {
  const mounted = useMountedRef();
  const latest = useCommittedValueRef({ selectedPath, state: removal.state });
  const pending = useRef(false);
  return (action): void => {
    if (pending.current) return;
    pending.current = true;
    const request = sequence.current;
    void leaveCheckout().then((ready) => {
      pending.current = false;
      if (!mounted.current || sequence.current !== request) return;
      if (latest.current.selectedPath !== selectedPath || latest.current.state !== removal.state)
        return;
      if (ready) action();
      else removal.cancel();
    });
  };
}

// The window's configuration owns which repository it shows, so closing one only changes that: the
// desktop then mounts this window anew on its start page and nothing of the closed one is left.
function useRepositoryClosing({
  leaveCheckout,
  sequence,
  configuredPath,
  lockedToActiveRoot,
  repositories,
  selectedPath,
  updateCfg,
}: {
  readonly leaveCheckout: () => Promise<boolean>;
  readonly sequence: { current: number };
  readonly configuredPath: string | null | undefined;
  readonly lockedToActiveRoot: boolean;
  readonly repositories: readonly ProjectWithAvailability[];
  readonly selectedPath: string | null;
  readonly updateCfg: GitClientWindowProps["updateCfg"];
}): RepositoryClosing {
  const startPageHeadingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect((): void => {
    if (takeStartPageFocus()) startPageHeadingRef.current?.focus();
  }, []);
  const close = useCallback((): void => {
    if (updateCfg === undefined) return;
    requestStartPageFocus();
    updateCfg(CLOSED_REPOSITORY_CFG);
    recordGitPresentation("git repository closed");
  }, [updateCfg]);
  const removal = useGitRepositoryRemoval(repositories, (removed): void => {
    if (removed === selectedPath || removed === configuredPath) close();
    // The row that asked is gone with its repository; the start page keeps the focus.
    else if (selectedPath === null) restoreModalTriggerFocus(startPageHeadingRef.current);
  });
  const depart = useGuardedDeparture(leaveCheckout, sequence, selectedPath, removal);
  const confirm = (): void => {
    const target = removal.state?.target;
    if (target === selectedPath || target === configuredPath) depart(removal.confirm);
    else removal.confirm();
  };
  return {
    closeRepository:
      lockedToActiveRoot || updateCfg === undefined ? undefined : (): void => depart(close),
    removal: { ...removal, confirm },
    startPageHeadingRef,
  };
}

export function GitClientWindow({
  windowId,
  projectId,
  lockedToActiveRoot = false,
  initialPath,
  initialCommit,
  initialRepositoryDialog,
  connectHandedOffRepository = false,
  onRepositoryConnected,
  onOpenFiles,
  onOpenEditor,
  onOpenEditorFile,
  lockedRepositoryLabel,
  updateCfg,
  client = DEFAULT_GIT_CLIENT,
  reconcileEditorBuffers = requestEditorBufferReconciliation,
}: GitClientWindowProps): ReactNode {
  const t = useTranslate();
  const optionalT = useOptionalWidgetTranslate();
  const [repositories, setRepositories] = useState<readonly ProjectWithAvailability[]>([]);
  const [reposListLoading, setReposListLoading] = useState(true);
  const [reposConnectionLoading, setReposConnectionLoading] = useState(false);
  const reposLoading = reposListLoading || reposConnectionLoading;
  const [reposFailure, setReposFailure] = useState<RepositoryFailure | null>(null);
  const reposError = repositoryFailureMessage(reposFailure);
  const [reposListFailed, setReposListFailed] = useState(false);
  const configuredPath = configuredRepositoryPath(projectId);
  const handOffPath = handedOffRepositoryPath({
    handOffPending: connectHandedOffRepository,
    lockedToActiveRoot,
    configuredPath,
  });
  const pendingHandOffRef = useCommittedValueRef(handOffPath);
  const mountedRef = useMountedRef();
  // A persisted project path is only a reconnect candidate. Do not dispatch Git operations until
  // the current project projection proves that it still has live workspace-manifest membership.
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [history, setHistory] = useState<GitHistoryResponse | null>(null);
  const [historyProjectKey, setHistoryProjectKey] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyFailedPathRef = useRef<string | null>(null);
  const historyRetryRef = useRef<GitReadRetryReport | null>(null);
  const retryHistory = useCallback((): void => {
    historyRetryRef.current?.superseded();
    historyRetryRef.current = beginGitReadRetry("history-read");
    setHistoryRevision((value) => value + 1);
  }, []);
  const [historyNextSkip, setHistoryNextSkip] = useState(0);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyLoadMoreError, setHistoryLoadMoreError] = useState<"timeout" | "failed" | null>(
    null,
  );
  // #3650: set once a Load-more request comes back clamped to the server's bounded skip ceiling
  // (gitRepositoryReads.ts HISTORY_SKIP_MAX) — the same final page would otherwise repeat forever
  // with `truncated` legitimately still `true` (a full page always is, further down or not).
  const [historyLimitReached, setHistoryLimitReached] = useState(false);
  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(null);
  const [statusRevision, setStatusRevision] = useState(0);
  const [commitStatusRevision, setCommitStatusRevision] = useState(0);
  const [diffRevision, setDiffRevision] = useState(0);
  const [tab, setTab] = useState<ChangesTab>("changes");
  const [selectedChangePath, setSelectedChangePath] = useState<string | null>(null);
  const [revealRequestId, setRevealRequestId] = useState(0);
  const [diffScope, setDiffScope] = useState<GitDiffScope>("worktree");
  const [commitNonce, setCommitNonce] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<"clone" | "open">("clone");
  const openRepositoryDialog = useCallback((mode: "clone" | "open"): void => {
    setDialogMode(mode);
    setDialogOpen(true);
  }, []);
  useEffect(() => {
    if (initialRepositoryDialog === undefined) return;
    openRepositoryDialog(initialRepositoryDialog);
    updateCfg?.({ repositoryDialog: "" });
    reportClientDiagnostic(`[keiko] git repository dialog handoff: ${initialRepositoryDialog}`);
  }, [initialRepositoryDialog, openRepositoryDialog, updateCfg]);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  // Issue #3400 — "Connect to Chat" dialog for the active repository comparison.
  const [connectToChatOpen, setConnectToChatOpen] = useState(false);
  const [worktreeConfirmation, setWorktreeConfirmation] =
    useState<WorktreeMutationConfirmation | null>(null);
  const [pushStage, setPushStage] = useState<PushStage | null>(null);
  const pushReturnFocusRef = useRef<HTMLElement | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncOutcome, setSyncOutcome] = useState<SyncOutcomeView | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [rightPaneMode, setRightPaneMode] = useState<RightPaneMode>("diff");
  const [rightPaneAnnouncement, setRightPaneAnnouncement] = useState("");
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const syncSeqRef = useRef(0);
  const historyRequestSequenceRef = useRef(0);
  // The re-pair effect reloads the repository list (F65), so two listings can be in flight at once;
  // the SAME sequence guard the history and sync reads use keeps the older answer from landing.
  const reposRequestSequenceRef = useRef(0);
  const repositoryConnectSeqRef = useRef(0);
  const pendingRepositoryListRetryRef = useRef<RepositoryFailure | undefined>(undefined);
  const pendingRepositoryConnectionRef = useRef<string | null>(null);
  const newBranchReturnFocusRef = useRef<HTMLElement | null>(null);
  const worktreeConfirmationReturnFocusRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const diffPaneRef = useRef<HTMLDivElement | null>(null);
  const stackedRightRef = useRef<HTMLDivElement | null>(null);
  const landedPathRef = useRef<string | null>(null);
  const landedCommitRef = useRef<string | null>(null);
  const completedCommitLandingRef = useRef<string | null>(null);

  // Two independent governed-mutation flows: one for staging, one for the commit composer. Each
  // carries its own stale-guard so concurrent stage clicks and a later commit do not cross results.
  const redemptions = useCodingAppSessionRedemptions();
  const commitPreviewRevision = statusRevision + redemptions + commitStatusRevision;
  // Stage and unstage clicks: the same path staged again with other content keeps its signature.
  const [stagingEpoch, setStagingEpoch] = useState(0);
  // A settled status read also invalidates commit evidence. Manual retry or browser re-pair can
  // bring in or clear a conflict without a local Git mutation.
  const onStatusLoaded = useCallback((response: GitRepositoryStatusResponse): void => {
    setCommitStatusRevision((revision): number => revision + 1);
    setSelectedChangePath(selectedChangeResolver(response.changes, setDiffScope));
  }, []);
  const readInput = { client, selectedPath, optionalT, redemptions, statusRevision };
  // PERF-5: the ambient probe already holds a fresh status when it finds a difference; the refresh
  // it triggers adopts that response instead of reading the same status a second time.
  const { hideKeikoFiles, statusSpec, toggleKeikoFiles } = useKeikoFileReveal(selectedPath);
  const probedStatusRef = useRef<ProbedStatus | null>(null);
  const takeProbedStatus = useCallback(
    (path: string): GitRepositoryStatusResponse | null => {
      const probed = probedStatusRef.current;
      probedStatusRef.current = null;
      return probed !== null &&
        probed.path === path &&
        probed.hideKeikoFiles === hideKeikoFiles &&
        Date.now() - probed.at <= PROBED_STATUS_TTL_MS
        ? probed.response
        : null;
    },
    [hideKeikoFiles],
  );
  const statusRead = useGitRead({
    ...readInput,
    spec: statusSpec,
    onLoaded: onStatusLoaded,
    takePrefetched: takeProbedStatus,
  });
  // #3651: a failed branch read must not be silently mapped to "no branches" — that disabled both
  // switching and New branch with no explanation and no retry.
  const branchesRead = useGitRead({ ...readInput, spec: BRANCHES_READ });
  // The repository summary carries upstream/ahead/behind/remotes for the #1576 sync control.
  const remoteRecheck = useRemoteRecheck();
  const remoteReadInput = {
    ...readInput,
    statusRevision: readInput.statusRevision + remoteRecheck.revision,
  };
  const summaryRead = useGitRead({ ...remoteReadInput, spec: SUMMARY_READ });
  // Dedicated remotes data may contain provider URLs for safe owner/repo inference. The compact
  // summary remains alias-only so sync state never needs URL metadata.
  const remotesRead = useGitRead({ ...remoteReadInput, spec: REMOTES_READ });
  const projectKey = selectedPath ?? "";
  const {
    mutationRepositoryRoot,
    composerProjectId,
    notice: commitDraftNotice,
    draft: {
      summary: commitSummary,
      body: commitBody,
      setSummary: setCommitSummary,
      setBody: setCommitBody,
      commitMessage,
      leaveCheckout,
      canSuggest,
      messageVersion,
      applySuggestion,
    },
  } = useCheckoutDraft(selectedPath, statusRead, windowId);
  const branchActions = useGitActions(client, projectKey, mutationRepositoryRoot);
  const staging = useGitActions(client, projectKey, mutationRepositoryRoot);
  const runStaging = staging.runMutation;
  // The repository the user is looking at now, read when a staging call settles so a call that
  // outlives a repository switch never moves the newly selected repository's draft revision.
  const currentRepositoryRef = useRef(selectedPath);
  useLayoutEffect((): void => {
    currentRepositoryRef.current = selectedPath;
  }, [selectedPath]);
  const runStagingMutation = useCallback(
    (op: Parameters<typeof runStaging>[0]): ReturnType<typeof runStaging> => {
      // Moves the draft revision only when the index may have changed. It moves before the outcome
      // reaches the flow, which is what invalidates the repository state, so the status read that
      // follows already sees the new epoch. A refused click (blocked, approval required) staged
      // nothing and keeps an unedited generated draft.
      const originRepository = selectedPath;
      const moveEpoch = (): void => {
        if (currentRepositoryRef.current === originRepository)
          setStagingEpoch((epoch): number => epoch + 1);
      };
      runStaging(async () => {
        try {
          const outcome = await op();
          if (INDEX_MAY_HAVE_CHANGED.has(outcome.status)) moveEpoch();
          return outcome;
        } catch (error) {
          // A transport failure or timeout may follow a server that already changed the index.
          moveEpoch();
          if (originRepository !== null)
            notifyGitRepositoryStateInvalidated(originRepository, mutationRepositoryRoot);
          throw error;
        }
      });
    },
    [mutationRepositoryRoot, runStaging, selectedPath],
  );
  const commit = useGitActions(client, projectKey, mutationRepositoryRoot);
  const runCommitPreview = commit.runPreview;
  const resetBranchActions = branchActions.reset;
  const resetStaging = staging.reset;
  const resetCommit = commit.reset;

  const openNewBranchDialog = useCallback((trigger: HTMLButtonElement): void => {
    newBranchReturnFocusRef.current = trigger;
    setNewBranchOpen(true);
  }, []);

  const closeNewBranchDialog = useCallback((): void => {
    setNewBranchOpen(false);
    const target = newBranchReturnFocusRef.current;
    newBranchReturnFocusRef.current = null;
    restoreModalTriggerFocus(target);
  }, []);

  // A re-pair without a page load reads every Git view again (F65): the reads of a managed task
  // workspace are answered only for a paired browser (PR #3452 review).

  const readRepositoryList = useCallback(
    (removedPath?: string, retrying = pendingRepositoryListRetryRef.current): void => {
      reposRequestSequenceRef.current += 1;
      const requestSequence = reposRequestSequenceRef.current;
      pendingRepositoryListRetryRef.current = retrying;
      const connectingPath = pendingRepositoryConnectionRef.current;
      setReposListLoading(true);
      setReposFailure((current) =>
        failureDuringListRefresh(current, retrying, connectingPath, removedPath),
      );
      setReposListFailed(false);
      void client.listRepositories().then(
        (res) => {
          if (reposRequestSequenceRef.current !== requestSequence) return;
          pendingRepositoryListRetryRef.current = undefined;
          // A root the read surface refuses as Keiko's own (its program files, ADR-0121 D9) has no Git
          // view. An inaccessible repository stays listed, so it never vanishes without a word: it
          // reads as unavailable and names the Coding Workbench's list it is removed from (#4667).
          setRepositories(res.projects.filter(listedRegistration));
          setReposListLoading(false);
          // A hand-off may still need registration and reconnection after the list returns.
          if (retrying !== undefined && retrying.retry.kind !== "hand-off") {
            setReposFailure((current) =>
              current === retrying ? { ...retrying, reread: true } : current,
            );
          }
        },
        (err: unknown) => {
          if (reposRequestSequenceRef.current !== requestSequence) return;
          pendingRepositoryListRetryRef.current = undefined;
          const connectingPath = pendingRepositoryConnectionRef.current;
          const listFailure = repositoryFailure(formatGitError(err));
          setRepositories([]);
          setReposListLoading(false);
          setReposListFailed(true);
          setReposFailure((current) =>
            connectingPath !== removedPath && retriesRepository(current, connectingPath)
              ? current
              : listFailure,
          );
        },
      );
    },
    [client],
  );
  const loadRepositories = useCallback((): void => {
    readRepositoryList();
  }, [readRepositoryList]);

  useEffect(() => {
    loadRepositories();
  }, [loadRepositories, redemptions]);
  // A repository removed elsewhere (the Coding Workbench) leaves this window's list at once instead
  // of staying offered until the next reload; a window showing it then says it is unavailable.
  useEffect(
    () =>
      subscribeProjectRemoved((removedPath) => {
        setRepositories((current) => current.filter((project) => project.path !== removedPath));
        readRepositoryList(removedPath);
      }),
    [readRepositoryList],
  );

  useRightPaneFocus(rightPaneMode, rightPaneRef);

  // Repository change: reset the per-repo view and invalidate any in-flight mutations so a late
  // response from the previous repository cannot surface under the newly selected one.
  useEffect(() => {
    resetStaging();
    resetCommit();
    resetBranchActions();
    syncSeqRef.current += 1;
    historyRequestSequenceRef.current += 1;
    setSyncOutcome(null);
    setSyncError(null);
    setSyncBusy(false);
    setSelectedChangePath(null);
    setDiffScope("worktree");
    setRightPaneMode("diff");
    setRightPaneAnnouncement("");
    setHistory(null);
    setHistoryProjectKey(null);
    setHistoryLoading(false);
    setHistoryError(null);
    setHistoryNextSkip(0);
    setHistoryLoadingMore(false);
    setHistoryLoadMoreError(null);
    setHistoryLimitReached(false);
    setSelectedCommitSha(null);
    setWorktreeConfirmation(null);
    setPushStage(null);
  }, [selectedPath, resetStaging, resetCommit, resetBranchActions]);

  // History loads independently from status; selecting the first commit gives the detail pane a
  // deterministic populated state while preserving user selection when it still exists.
  useEffect(() => {
    historyRequestSequenceRef.current += 1;
    const requestSequence = historyRequestSequenceRef.current;
    if (selectedPath === null) {
      setHistory(null);
      setHistoryProjectKey(null);
      setHistoryError(null);
      setSelectedCommitSha(null);
      setHistoryNextSkip(0);
      setHistoryLoadingMore(false);
      setHistoryLoadMoreError(null);
      setHistoryLimitReached(false);
      return;
    }
    if (tab !== "history") {
      setHistoryLoading(false);
      setHistoryLoadingMore(false);
      setHistoryLoadMoreError(null);
      return;
    }
    let cancelled = false;
    const isStale = (): boolean =>
      cancelled || historyRequestSequenceRef.current !== requestSequence;
    const retried = historyRetryRef.current;
    historyRetryRef.current = null;
    // A failed read of this repository keeps saying so while it is read again.
    const rereading = historyFailedPathRef.current === selectedPath;
    setHistory((current) => (rereading && isFailedHistory(current) ? current : null));
    if (!rereading) setHistoryProjectKey(null);
    setHistoryLoading(true);
    if (!rereading) setHistoryError(null);
    setHistoryNextSkip(0);
    setHistoryLoadingMore(false);
    setHistoryLoadMoreError(null);
    setHistoryLimitReached(false);
    void readHistoryPage(
      client,
      { root: selectedPath, limit: HISTORY_PAGE_SIZE, skip: 0 },
      retried,
    ).then(
      (res) => {
        if (isStale()) {
          retried?.superseded();
          return;
        }
        settleGitReadRetry(retried, res);
        historyFailedPathRef.current = failedHistoryPath(res, selectedPath);
        setHistoryError(null);
        setHistory(res);
        setHistoryProjectKey(selectedPath);
        setHistoryLoading(false);
        if (!res.available) return;
        setHistoryNextSkip(res.entries.length);
        const commitLandingKey =
          initialCommit === undefined ? null : `${selectedPath}\u0000${initialCommit}`;
        const requestedCommit =
          commitLandingKey !== null && completedCommitLandingRef.current !== commitLandingKey
            ? initialCommit
            : undefined;
        const hasRequestedCommit =
          requestedCommit === undefined ||
          res.entries.some((entry) => entry.sha === requestedCommit);
        if (commitLandingKey !== null) completedCommitLandingRef.current = commitLandingKey;
        setHistoryError(
          hasRequestedCommit ? null : optionalT("gitClientWindow.history.commitUnavailable"),
        );
        setSelectedCommitSha(
          selectedHistoryCommitResolver(res.entries, requestedCommit, hasRequestedCommit),
        );
      },
      (error: unknown) => {
        retried?.failed(error);
        if (isStale()) return;
        setHistoryLoading(false);
        historyFailedPathRef.current = selectedPath;
        if (isGitReadTimeout(error)) {
          setHistoryError(null);
          setHistory(timedOutHistory(selectedPath));
          setHistoryProjectKey(selectedPath);
          return;
        }
        setHistory(null);
        setHistoryProjectKey(null);
        setHistoryError(optionalT("gitClientWindow.history.loadFailed"));
      },
    );
    return (): void => {
      cancelled = true;
      if (historyRequestSequenceRef.current === requestSequence) {
        historyRequestSequenceRef.current += 1;
      }
    };
  }, [
    client,
    historyRevision,
    initialCommit,
    optionalT,
    redemptions,
    selectedPath,
    statusRevision,
    tab,
  ]);

  const loadMoreHistory = useCallback((): void => {
    if (
      selectedPath === null ||
      history === null ||
      !history.truncated ||
      historyLoadingMore ||
      historyLimitReached
    ) {
      return;
    }
    const requestSequence = historyRequestSequenceRef.current;
    const skip = historyNextSkip;
    // Asking again after a failed page is a manual retry; the failure stays until it settled.
    const retried = historyLoadMoreError === null ? null : beginGitReadRetry("history-read");
    setHistoryLoadingMore(true);
    void readHistoryPage(
      client,
      { root: selectedPath, limit: HISTORY_PAGE_SIZE, skip },
      retried,
    ).then(
      (page) => {
        if (historyRequestSequenceRef.current !== requestSequence) {
          retried?.superseded();
          return;
        }
        settleGitReadRetry(retried, page);
        if (!page.available) {
          setHistoryLoadingMore(false);
          setHistoryLoadMoreError(isGitReadTimeout(page) ? "timeout" : "failed");
          return;
        }
        setHistoryLoadMoreError(null);
        // #3650: the server clamps `skip` to its bounded ceiling (gitRepositoryReads.ts
        // HISTORY_SKIP_MAX) and echoes the skip it actually used in `page.skip`. A clamp means
        // this is the same final page as the previous request — appending it is a costly no-op
        // (dedup drops every entry) and `truncated` legitimately stays `true` forever, so stop
        // paging instead of leaving Load more to repeat the identical request indefinitely.
        if (page.skip < skip) {
          setHistoryLoadingMore(false);
          setHistoryLimitReached(true);
          return;
        }
        setHistory((current) => (current === null ? null : appendHistoryPage(current, page)));
        setHistoryNextSkip(skip + page.entries.length);
        setHistoryLoadingMore(false);
      },
      (error: unknown) => {
        retried?.failed(error);
        if (historyRequestSequenceRef.current !== requestSequence) return;
        setHistoryLoadingMore(false);
        setHistoryLoadMoreError(isGitReadTimeout(error) ? "timeout" : "failed");
      },
    );
  }, [
    client,
    history,
    historyLimitReached,
    historyLoadMoreError,
    historyLoadingMore,
    historyNextSkip,
    selectedPath,
  ]);

  const refreshStatus = useCallback((): void => {
    setStatusRevision((revision): number => revision + 1);
  }, []);
  // U-35: what the window shows and whether it is reading, as the ambient probe needs them
  // without re-subscribing on every settled read.
  const shownStatusRef = useRef<GitRepositoryStatusResponse | null>(null);
  const windowBusyRef = useRef(false);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const narrow = useNarrowWindow(workspaceRef);
  const panes = narrow ? STACKED_PANE_STYLES : widePaneStyles(sidebarWidth);
  const windowBusy =
    statusRead.loading ||
    staging.flow.busy ||
    commit.flow.busy ||
    branchActions.flow.busy ||
    syncBusy;
  useLayoutEffect((): void => {
    shownStatusRef.current = statusRead.projectKey === selectedPath ? statusRead.response : null;
    windowBusyRef.current = windowBusy;
  }, [selectedPath, statusRead.projectKey, statusRead.response, windowBusy]);
  const { onReturn: onReturnWithoutRemote, missingRef: remoteMissingRef } = remoteRecheck;
  const ambientRefresh = useMemo(
    (): AmbientRefresh => ({
      // No probe or focus check runs while a read or a mutation is in flight.
      isBusy: (): boolean => windowBusyRef.current,
      discardProbed: (): void => {
        probedStatusRef.current = null;
      },
      // Returning to the window re-reads the shown diff even when the status did not change: a
      // file that was already unstaged and changed again keeps its path, status and counters.
      refreshDiff: (): void => {
        setDiffRevision((revision): number => revision + 1);
        onReturnWithoutRemote();
      },
      // A minimized window stays mounted under a hidden ancestor while the document is visible.
      isPaused: (): boolean => workspaceRef.current?.checkVisibility?.() === false,
      watchRendered: (onRendered: () => void): (() => void) => {
        const root = workspaceRef.current;
        if (root === null || typeof ResizeObserver === "undefined") return (): void => undefined;
        let wasRendered = root.checkVisibility?.() !== false;
        const observer = new ResizeObserver((): void => {
          const rendered = root.checkVisibility?.() !== false;
          if (rendered && !wasRendered) onRendered();
          wasRendered = rendered;
        });
        observer.observe(root);
        return (): void => observer.disconnect();
      },
      probe: async (signal): Promise<boolean> => {
        if (selectedPath === null) return false;
        const fresh = await client.getStatus(selectedPath, { signal, hideKeikoFiles });
        // Read what is shown only now: a refresh or mutation may have settled during the request.
        // A window that shows no status (the read before failed) adopts the first one that works.
        const shown = shownStatusRef.current;
        const changed =
          !windowBusyRef.current && (shown === null || statusFingerprintDiffers(shown, fresh));
        if (changed) {
          probedStatusRef.current = {
            path: selectedPath,
            response: fresh,
            hideKeikoFiles,
            at: Date.now(),
          };
        }
        return changed;
      },
    }),
    [client, selectedPath, hideKeikoFiles, onReturnWithoutRemote],
  );
  useRepositoryStatusRefresh(selectedPath, mutationRepositoryRoot, refreshStatus, ambientRefresh);

  // After a successful commit, refresh status and remount the composer to clear its fields.
  const commitOutcome = commit.flow.outcome;
  useEffect(() => {
    if (commitOutcome?.status === "succeeded") {
      setCommitNonce((n) => n + 1);
    }
  }, [commitOutcome]);

  const branchOutcome = branchActions.flow.outcome;
  useEffect(() => {
    // #3645: the New Branch dialog's job is branch CREATION. Once that succeeded — even if the
    // follow-on switch (or its editor-buffer reconciliation) then failed — close it instead of
    // leaving "Create branch" as the only visible action, which would only fail a second time with
    // an already-exists error. The residual switch problem surfaces through the ordinary
    // branch-outcome banner below, exactly like any other switch failure.
    if (branchOutcome?.status === "succeeded" || branchOutcome?.createdBranchName !== undefined) {
      closeNewBranchDialog();
    }
  }, [branchOutcome, closeNewBranchDialog]);

  const applyRepositorySelection = useCallback(
    (path: string): void => {
      setSelectedPath(path);
      updateCfg?.({ projectPath: path, repositoryClosed: undefined });
    },
    [updateCfg],
  );

  const { closeRepository, removal, startPageHeadingRef } = useRepositoryClosing({
    leaveCheckout,
    sequence: repositoryConnectSeqRef,
    configuredPath,
    lockedToActiveRoot: lockedToActiveRoot || reposConnectionLoading,
    repositories,
    selectedPath,
    updateCfg,
  });

  const applyConnectedRepository = useCallback(
    (project: ProjectWithAvailability, switchPath: string): boolean => {
      if (project.available !== true) {
        setReposFailure(
          repositoryFailure(optionalT("gitClientWindow.repository.unavailable"), {
            kind: "switch",
            path: switchPath,
          }),
        );
        return false;
      }
      if (project.workspaceAvailable !== true) {
        setReposFailure(
          repositoryFailure(optionalT("gitClientWindow.repository.workspaceUnavailable"), {
            kind: "switch",
            path: switchPath,
          }),
        );
        return false;
      }
      setReposFailure(null);
      applyRepositorySelection(project.path);
      onRepositoryConnected?.(project.path);
      return true;
    },
    [applyRepositorySelection, onRepositoryConnected, optionalT],
  );

  const startRepositoryConnection = useCallback((path: string | null): void => {
    pendingRepositoryConnectionRef.current = path;
    setReposConnectionLoading(true);
    setReposFailure((current) => (retriesRepository(current, path) ? current : null));
  }, []);
  const finishRepositoryConnection = useCallback((): void => {
    pendingRepositoryConnectionRef.current = null;
    setReposConnectionLoading(false);
  }, []);

  const reconnectRepository = useCallback(
    (path: string): void => {
      const requestSequence = repositoryConnectSeqRef.current + 1;
      repositoryConnectSeqRef.current = requestSequence;
      const handOffAtStart = pendingHandOffRef.current;
      // A replaced window (keyed remount) or a newer switch owns the outcome instead.
      const isLive = (): boolean =>
        mountedRef.current && requestSequence === repositoryConnectSeqRef.current;
      startRepositoryConnection(path);
      void client.reconnectRepository(path).then(
        async (response): Promise<void> => {
          if (!isLive()) return;
          // A successful selection remounts this window. Include edits made during reconnect.
          const ready = await leaveCheckout();
          if (!isLive()) return;
          finishRepositoryConnection();
          if (supersededByNewerHandOff(handOffAtStart, pendingHandOffRef.current, path)) {
            // The newer hand-off proceeds once the list is read again (#4103 F2).
            loadRepositories();
            return;
          }
          if (ready && applyConnectedRepository(response.project, path)) loadRepositories();
        },
        (error: unknown): void => {
          if (!isLive()) return;
          finishRepositoryConnection();
          setReposFailure(
            repositoryFailure(
              optionalT("gitClientWindow.repository.reconnectFailed", {
                detail: formatGitError(error),
              }),
              { kind: "switch", path },
            ),
          );
        },
      );
    },
    [
      applyConnectedRepository,
      leaveCheckout,
      client,
      finishRepositoryConnection,
      loadRepositories,
      mountedRef,
      optionalT,
      pendingHandOffRef,
      startRepositoryConnection,
    ],
  );

  // Arms the hand-off of `path` again; the decision then connects, selects or refuses it as before.
  const handOffAgain = useCallback(
    (path: string): void => {
      updateCfg?.({ projectPath: path, connectRepository: true });
    },
    [updateCfg],
  );
  const retryRepositoryError = useCallback((): void => {
    if (reposLoading) return;
    retryRepositoryFailure(reposFailure, reposListFailed, {
      reconnect: reconnectRepository,
      handOffAgain,
      reloadList: () => {
        readRepositoryList(undefined, reposFailure ?? undefined);
      },
    });
  }, [
    handOffAgain,
    readRepositoryList,
    reconnectRepository,
    reposFailure,
    reposListFailed,
    reposLoading,
  ]);

  const onRepositoryAdded = useCallback(
    (project: ProjectWithAvailability): void => {
      // A locked window is bound to the active task workspace; reconnecting to the newly-added
      // repository would call `applyRepositorySelection` and rewrite `selectedPath`/`projectPath`,
      // violating `lockedToActiveRoot`. Refresh the recents list so the new entry appears in the
      // Repository menu (available for unlocked windows) without changing this window's binding.
      if (lockedToActiveRoot) {
        loadRepositories();
        return;
      }
      reconnectRepository(project.path);
    },
    [loadRepositories, lockedToActiveRoot, reconnectRepository],
  );

  // The window follows the hand-off at once: while the handed-off folder connects it no longer shows
  // the previous repository, so the connection's outcome is what the person sees (#4103 F2). A
  // failed or refused hand-off keeps the handed-off folder configured: the desktop keys this window
  // by its root, so clearing it would replace the window and drop the failure it shows.
  const startHandedOffConnection = useCallback((): void => {
    setSelectedPath(null);
    startRepositoryConnection(handOffPath);
  }, [handOffPath, startRepositoryConnection]);
  const failHandedOffConnection = useCallback(
    (error: unknown, path: string): void => {
      finishRepositoryConnection();
      setReposFailure(
        repositoryFailure(
          optionalT("gitClientWindow.repository.reconnectFailed", {
            detail: formatGitError(error),
          }),
          { kind: "hand-off", path },
        ),
      );
    },
    [finishRepositoryConnection, optionalT],
  );
  const settleHandedOffConnection = useCallback((): void => {
    updateCfg?.({ connectRepository: undefined });
  }, [updateCfg]);
  const addHandedOffRepository = useCallback(
    (project: ProjectWithAvailability): void => {
      finishRepositoryConnection();
      // The server may spell the folder differently. The notice follows it, so its Retry stays.
      setReposFailure((current) =>
        current !== null && retriesRepository(current, handOffPath)
          ? { ...current, retry: { kind: "switch", path: project.path } }
          : current,
      );
      onRepositoryAdded(project);
    },
    [finishRepositoryConnection, handOffPath, onRepositoryAdded],
  );
  const reloadAfterSupersededHandOff = useCallback((): void => {
    finishRepositoryConnection();
    loadRepositories();
  }, [finishRepositoryConnection, loadRepositories]);
  const connectHandedOffFolder = useHandedOffRepositoryConnection({
    handOffPath,
    client,
    actionSequence: repositoryConnectSeqRef,
    onStarted: startHandedOffConnection,
    onAdded: addHandedOffRepository,
    onFailed: failHandedOffConnection,
    onSettled: settleHandedOffConnection,
    onSuperseded: reloadAfterSupersededHandOff,
  });

  const refuseRepository = useCallback(
    (path: string, reason: RepositoryRefusalReason, endsHandOff: boolean): void => {
      setSelectedPath(null);
      // The refused folder stays configured (#4103): clearing it would re-key the desktop's window
      // onto the globally selected repository and drop this notice. Retry reloads the list, and
      // choosing another repository replaces the configured folder.
      if (endsHandOff) updateCfg?.({ connectRepository: undefined });
      setReposFailure(
        repositoryFailure(
          optionalT(
            reason === "unavailable"
              ? "gitClientWindow.repository.unavailable"
              : "gitClientWindow.repository.workspaceUnavailable",
          ),
          endsHandOff ? { kind: "hand-off", path } : RELOAD_LIST,
        ),
      );
    },
    [optionalT, updateCfg],
  );

  // The effect reads the text, not the failure: a refusal sets a new failure and must not rerun it.
  const decidingError = undecidedFailureMessage(reposFailure);
  // The failure as the latest commit shows it. A read that starts before the effect below has run
  // queues a newer one, which a decision made on the older render must leave alone.
  const shownFailureRef = useRef(reposFailure);
  useLayoutEffect((): void => {
    shownFailureRef.current = reposFailure;
  }, [reposFailure]);
  useEffect((): void => {
    const shownFailure = shownFailureRef.current;
    const decision = decideRepositorySelection({
      lockedToActiveRoot,
      configuredPath,
      handOffPending: connectHandedOffRepository,
      selectedPath,
      reposLoading,
      reposListFailed,
      reposError: decidingError,
      repositories,
    });
    setReposFailure((current) =>
      current === shownFailure ? failureAfterDecision(current, decision, reposLoading) : current,
    );
    switch (decision.kind) {
      case "wait":
        return;
      case "bind-locked":
        if (selectedPath !== decision.path) setSelectedPath(decision.path);
        setReposFailure(null);
        return;
      case "select":
        if (selectedPath !== decision.path) setSelectedPath(decision.path);
        if (decision.endsHandOff) {
          // An explicit hand-off supersedes an error about an earlier repository.
          setReposFailure(null);
          settleHandedOffConnection();
        }
        return;
      case "connect-hand-off":
        connectHandedOffFolder(decision.path);
        return;
      case "refuse":
        refuseRepository(decision.path, decision.reason, decision.endsHandOff);
    }
  }, [
    configuredPath,
    connectHandedOffFolder,
    connectHandedOffRepository,
    lockedToActiveRoot,
    refuseRepository,
    repositories,
    decidingError,
    reposListFailed,
    reposLoading,
    selectedPath,
    settleHandedOffConnection,
  ]);

  const active = activeGitClientState({
    selectedPath,
    statusProjectKey: statusRead.projectKey,
    status: statusRead.response,
    branchesProjectKey: branchesRead.projectKey,
    branches: branchListOf(branchesRead.response),
    summaryProjectKey: summaryRead.projectKey,
    summary: summaryRead.response,
    remotesProjectKey: remotesRead.projectKey,
    remotes: remotesOf(remotesRead.response),
    historyProjectKey,
    history,
  });
  const activeStatus = active.status;
  const commitDraftRevision = useCommitDraftRevision(selectedPath, activeStatus, active.branches, {
    staging: stagingEpoch,
    redemptions,
  });
  const hasActiveConflicts = hasRepositoryConflicts(activeStatus);
  const reportedConflictRoot = useRef<string | null>(null);
  useEffect((): void => {
    const conflictRoot = hasActiveConflicts ? selectedPath : null;
    if (conflictRoot !== null && reportedConflictRoot.current !== conflictRoot) {
      recordGitPresentation("git conflict controls blocked");
    }
    reportedConflictRoot.current = conflictRoot;
  }, [hasActiveConflicts, selectedPath]);
  const activeBranches = active.branches;
  const { activeSummary, staleSummary, visibleSummaryError } = summaryForCheckout(
    activeStatus,
    active.summary,
    summaryRead.error,
    optionalT,
  );
  function retrySummary(): void {
    if (staleSummary) statusRead.retry();
    summaryRead.retry();
  }
  const activeRemotes = active.remotes;
  const activeHistory = active.history;
  const selectedCommit = selectedHistoryEntry(activeHistory, selectedCommitSha);

  useInitialChangeLanding({
    selectedPath,
    initialPath,
    activeStatus,
    landedPathRef,
    setTab,
    setSelectedCommitSha,
    setSelectedChangePath,
    setDiffScope,
  });
  useInitialCommitLanding({
    selectedPath,
    initialCommit,
    landedCommitRef,
    setTab,
    setSelectedCommitSha,
  });

  // Stacked, what was chosen opens below the list: bring it into sight.
  const showStackedRight = useCallback((): void => {
    if (narrow) scrollToStacked(bodyRef.current, stackedRightRef.current);
  }, [narrow]);
  useShowRequested(showStackedRight, narrow, [
    [initialPath, selectedChangePath],
    [initialCommit, selectedCommitSha],
  ]);
  const selectCommit = useCallback(
    (entry: GitHistoryEntry): void => {
      setSelectedCommitSha(entry.sha);
      showStackedRight();
    },
    [showStackedRight],
  );

  const selectChange = useCallback(
    (path: string): void => {
      setSelectedChangePath(path);
      setRevealRequestId((value) => value + 1);
      const change = activeStatus?.changes.find((c) => c.path === path);
      if (change !== undefined) setDiffScope(preferredDiffScopeForChange(change));
      showStackedRight();
    },
    [activeStatus, showStackedRight],
  );

  const revealEditorFile = useCallback(
    (path: string, line: number): void => {
      if (selectedPath === null || onOpenEditorFile === undefined) return;
      onOpenEditorFile({
        root: selectedPath,
        path,
        lineStart: line,
        lineEnd: line,
      });
    },
    [onOpenEditorFile, selectedPath],
  );

  const stageFile = useCallback(
    (change: GitChangedFile): void => {
      if (selectedPath === null || hasActiveConflicts || change.containsHiddenKeikoFiles) return;
      runStagingMutation(() =>
        client.stage({
          projectId: selectedPath,
          pathspecs: [change.path],
          includeUntracked: change.untracked,
        }),
      );
    },
    [client, hasActiveConflicts, runStagingMutation, selectedPath],
  );

  const unstageFile = useCallback(
    (change: GitChangedFile): void => {
      if (selectedPath === null || hasActiveConflicts) return;
      runStagingMutation(() =>
        client.unstage({ projectId: selectedPath, pathspecs: [change.path] }),
      );
    },
    [client, hasActiveConflicts, runStagingMutation, selectedPath],
  );

  const stageAll = useCallback((): void => {
    if (
      selectedPath === null ||
      activeStatus === null ||
      activeStatus.truncated ||
      hasActiveConflicts
    )
      return;
    if (activeStatus.changes.some((c) => c.containsHiddenKeikoFiles)) return;
    const pathspecs = activeStatus.changes
      .filter((c) => c.unstaged || c.untracked)
      .map((c) => c.path);
    if (pathspecs.length === 0) return;
    const includeUntracked = activeStatus.changes.some((c) => c.untracked);
    runStagingMutation(() =>
      client.stage({ projectId: selectedPath, pathspecs, includeUntracked }),
    );
  }, [activeStatus, client, hasActiveConflicts, runStagingMutation, selectedPath]);

  const unstageAll = useCallback((): void => {
    if (
      selectedPath === null ||
      activeStatus === null ||
      activeStatus.truncated ||
      hasActiveConflicts
    )
      return;
    const pathspecs = activeStatus.changes.filter((c) => c.staged).map((c) => c.path);
    if (pathspecs.length === 0) return;
    runStagingMutation(() => client.unstage({ projectId: selectedPath, pathspecs }));
  }, [activeStatus, client, hasActiveConflicts, runStagingMutation, selectedPath]);

  const commitChanges = useCallback(
    (message: string): void => {
      if (selectedPath === null || hasActiveConflicts) return;
      commit.runMutation(() =>
        commitMessage(() => client.commitPropose({ projectId: selectedPath, message })),
      );
    },
    [client, commit, commitMessage, hasActiveConflicts, selectedPath],
  );

  const generateCommitDraft = useCallback(
    async (signal: AbortSignal): Promise<string> => {
      if (selectedPath === null) throw new Error(optionalT("gitClientWindow.error.noRepository"));
      if (hasActiveConflicts) throw new Error(optionalT("gitClientWindow.ui.resolveConflicts"));
      const result = await client.commitDraft({ projectId: selectedPath }, signal);
      return result.suggestedMessage;
    },
    [client, hasActiveConflicts, optionalT, selectedPath],
  );

  const draftController = useCommitDraftController(
    {
      revision: `${commitDraftRevision}:${statusRead.response?.commitDraftOwner ?? ""}:${canSuggest.toString()}:${commitNonce.toString()}`,
      messageVersion,
      summaryValue: commitSummary,
      bodyValue: commitBody,
      onSummaryChange: setCommitSummary,
      onBodyChange: setCommitBody,
      onGenerateDraft: canSuggest ? generateCommitDraft : undefined,
      onApplySuggestion: applySuggestion,
    },
    optionalT,
  );

  const switchBranch = useCallback(
    (branchName: string, trigger: HTMLButtonElement): void => {
      // Git cannot switch during an unfinished merge, rebase, cherry-pick or revert; the control is
      // disabled, and a late call still never starts one.
      if (selectedPath === null || activeStatus?.operationInProgress !== undefined) return;
      worktreeConfirmationReturnFocusRef.current = trigger;
      setWorktreeConfirmation({ kind: "branch-switch", branchName });
    },
    [selectedPath, activeStatus?.operationInProgress],
  );

  const runConfirmedBranchSwitch = useCallback(
    (branchName: string): void => {
      if (selectedPath === null) return;
      branchActions.runMutation(async () => {
        const result = await client.branchSwitch({ projectId: selectedPath, branchName });
        if (result.status !== "succeeded") return result;
        try {
          await reconcileEditorBuffers(selectedPath);
          return result;
        } catch {
          return {
            ...result,
            status: "recovery-required",
            executionErrorCode: "editor-buffer-reconciliation-failed",
          };
        }
      });
    },
    [branchActions, client, reconcileEditorBuffers, selectedPath],
  );

  const createBranch = useCallback(
    ({
      branchName,
      baseBranchName,
    }: {
      readonly branchName: string;
      readonly baseBranchName: string;
    }): void => {
      if (selectedPath === null) return;
      const start = branchStartOf(baseBranchName, activeBranches, activeStatus);
      if (start === undefined) return;
      branchActions.runMutation(async () => {
        const created = await client.branchCreate({
          projectId: selectedPath,
          branchName,
          baseBranchName,
          ...start,
          thenSwitch: true,
        });
        if (created.status !== "succeeded") return created;
        // #3645: the branch is durably created from this point on regardless of what the
        // follow-on switch does below. Announce it immediately rather than only when the
        // composed outcome's OWN final status happens to be one that triggers an invalidation
        // (useMutationFlow invalidates on succeeded/failed/recovery-required, but not on a
        // "blocked" switch — e.g. a dirty worktree) — otherwise the branch list could stay stale
        // with no event left to ever refresh it.
        notifyGitRepositoryStateInvalidated(selectedPath, mutationRepositoryRoot);
        const switched = await client.branchSwitch({ projectId: selectedPath, branchName });
        if (switched.status !== "succeeded") {
          // The switch's own diagnostic (status/blockReason/executionErrorCode/…) is preserved
          // as-is; `createdBranchName` only ADDS the fact that creation itself already succeeded,
          // so the New Branch dialog closes instead of leaving "Create branch" as the only
          // action — retrying it would just fail again with an already-exists error.
          return { ...switched, actionKind: "branch-create", createdBranchName: branchName };
        }
        try {
          await reconcileEditorBuffers(selectedPath);
          return { ...switched, actionKind: "branch-create" };
        } catch {
          return {
            ...switched,
            status: "recovery-required",
            actionKind: "branch-create",
            executionErrorCode: "editor-buffer-reconciliation-failed",
            createdBranchName: branchName,
          };
        }
      });
    },
    [
      activeBranches,
      activeStatus,
      branchActions,
      client,
      mutationRepositoryRoot,
      reconcileEditorBuffers,
      selectedPath,
    ],
  );

  const syncView = deriveSyncView(activeSummary, summaryRead.loading, t, hasActiveConflicts);
  const pushQuestion = pushQuestionFor(pushStage, selectedPath);
  const toolbarRepositories = repositoryToolbarList(
    repositories,
    selectedPath,
    lockedToActiveRoot,
    lockedRepositoryLabel,
  );

  const runSync = useGitSyncAction({
    client,
    repositoryRoot: availableRepositoryRoot(activeStatus),
    selectedPath,
    syncView,
    sequenceRef: syncSeqRef,
    setBusy: setSyncBusy,
    setOutcome: setSyncOutcome,
    setError: setSyncError,
    setPushStage,
    reconcileEditorBuffers,
    t,
    optionalT,
  });

  useNoticeOfBranch(activeSummary?.branch, setPushStage);

  const requestSync = useCallback((): void => {
    if (syncView.action === "pull") {
      const branchName = activeSummary?.branch;
      const upstreamRef = activeSummary?.upstream?.ref;
      const { remoteAlias } = syncView;
      if (
        selectedPath === null ||
        branchName === undefined ||
        upstreamRef === undefined ||
        remoteAlias === undefined
      ) {
        return;
      }
      worktreeConfirmationReturnFocusRef.current = document.activeElement as HTMLElement | null;
      setWorktreeConfirmation({
        kind: "pull",
        projectId: selectedPath,
        branchName,
        upstreamRef,
        remoteAlias,
      });
      return;
    }
    pushReturnFocusRef.current = document.activeElement as HTMLElement | null;
    runSync();
  }, [activeSummary, runSync, selectedPath, syncView]);

  const answerPush = usePushAnswer({
    stage: pushStage,
    setStage: setPushStage,
    busy: syncBusy,
    returnFocusRef: pushReturnFocusRef,
    runSync,
  });

  const closeWorktreeConfirmation = useCallback((): void => {
    setWorktreeConfirmation(null);
    const target = worktreeConfirmationReturnFocusRef.current;
    worktreeConfirmationReturnFocusRef.current = null;
    restoreModalTriggerFocus(target);
  }, []);

  const confirmWorktreeMutation = useCallback((): void => {
    const request = worktreeConfirmation;
    closeWorktreeConfirmation();
    if (request?.kind === "branch-switch") {
      runConfirmedBranchSwitch(request.branchName);
    } else if (request?.kind === "pull") {
      runSync(request);
    }
  }, [closeWorktreeConfirmation, runConfirmedBranchSwitch, runSync, worktreeConfirmation]);

  const openRightPane = useCallback(
    (mode: Exclude<RightPaneMode, "diff">): void => {
      if (selectedPath === null) return;
      setRightPaneMode(mode);
      setRightPaneAnnouncement(
        mode === "pull-request"
          ? optionalT("gitClientWindow.panel.pullRequestOpened")
          : optionalT("gitClientWindow.panel.mergeOpened"),
      );
    },
    [optionalT, selectedPath],
  );

  const returnToDiff = useCallback((): void => {
    setRightPaneMode("diff");
    setRightPaneAnnouncement(optionalT("gitClientWindow.panel.diffOpened"));
    window.requestAnimationFrame(() => {
      const primaryRegion = diffPaneRef.current?.querySelector("section[aria-label]");
      if (primaryRegion instanceof HTMLElement) primaryRegion.focus();
    });
  }, [optionalT]);

  const visibleStagingOutcome = staging.flow.outcome;
  const currentBranch = activeStatus?.branch ?? activeSummary?.branch;
  // Every delivery step is checked against `origin`, so a mirror never stands in for it.
  const githubOwnerAndRepo = (
    activeRemotes.find((remote) => remote.name === "origin") ??
    activeRemotes.find((remote) => remote.github !== undefined)
  )?.github?.ownerAndRepo;
  const inferredBaseBranch = inferBaseBranch(currentBranch, activeSummary, activeBranches);
  useEffect(() => {
    updateCfg?.(gitChangeConnectorCfg(currentBranch, inferredBaseBranch));
  }, [currentBranch, inferredBaseBranch, updateCfg]);
  const composerLayout = commitComposerLayout(rightPaneMode, tab, selectedChangePath);
  const useCommitWorkspace = composerLayout === "workspace";
  const showBranchOutcome = shouldShowBranchOutcome(
    newBranchOpen,
    branchActions.flow.error,
    branchOutcome,
  );
  const resizeSidebar = useCallback((nextWidth: number): void => {
    setSidebarWidth(clampSidebarWidth(nextWidth, bodyWidthForResize(bodyRef)));
  }, []);
  const beginSidebarResize = useCallback((event: ReactPointerEvent<HTMLInputElement>): void => {
    const body = bodyRef.current;
    if (body === null) return;
    event.preventDefault();
    const rect = body.getBoundingClientRect();
    const onMove = (moveEvent: PointerEvent): void => {
      setSidebarWidth(clampSidebarWidth(moveEvent.clientX - rect.left, rect.width));
    };
    const stop = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
    onMove(event.nativeEvent);
  }, []);
  const resizeSidebarByKey = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (event.key === "ArrowLeft") resizeSidebar(sidebarWidth - SIDEBAR_RESIZE_STEP);
      else if (event.key === "ArrowRight") resizeSidebar(sidebarWidth + SIDEBAR_RESIZE_STEP);
      else if (event.key === "Home") resizeSidebar(SIDEBAR_MIN_WIDTH);
      else if (event.key === "End") resizeSidebar(SIDEBAR_MAX_WIDTH);
      else return;
      event.preventDefault();
    },
    [resizeSidebar, sidebarWidth],
  );
  const previewCommitDraft = useCallback(
    (messageDraft: string, retried?: GitReadRetryReport): void => {
      if (hasActiveConflicts) return;
      runCommitPreview(messageDraft, commitPreviewRevision, retried);
    },
    [commitPreviewRevision, hasActiveConflicts, runCommitPreview],
  );
  const retryCommitPreview = (messageDraft: string): void => {
    if (!hasActiveConflicts) previewCommitDraft(messageDraft, beginGitReadRetry("commit-preview"));
  };
  const remoteMissing = hasNoRemote(activeSummary, activeRemotes);
  useLayoutEffect((): void => {
    remoteMissingRef.current = remoteMissing;
  }, [remoteMissing, remoteMissingRef]);
  const commitComposer = (
    <CommitComposer
      draftNotice={commitDraftNotice}
      key={`${projectKey}:${commitNonce.toString()}`}
      projectId={composerProjectId}
      branchName={currentBranch}
      stagedFileCount={activeStatus?.stagedCount ?? 0}
      hasConflicts={hasActiveConflicts}
      busy={commit.flow.busy}
      stagingBusy={staging.flow.busy}
      outcome={commit.flow.outcome}
      error={commit.flow.error}
      preview={commit.preview}
      previewDraft={commit.previewDraft}
      previewRequestRevision={commit.previewRequestRevision}
      previewError={commit.previewError}
      previewBusy={commit.previewBusy}
      previewRevision={commitPreviewRevision}
      draftController={draftController}
      layout={composerLayout}
      onPreview={previewCommitDraft}
      onRetryPreview={retryCommitPreview}
      onCommit={commitChanges}
      onCreateBranch={unlessOperationIn(activeStatus, openNewBranchDialog)}
      operationInProgress={activeStatus?.operationInProgress}
      onCreatePullRequest={() => openRightPane("pull-request")}
      onMerge={() => openRightPane("merge")}
      remoteMissing={remoteMissing}
    />
  );

  const sendSteps: SendSteps = {
    createBranch: openNewBranchDialog,
    sync: requestSync,
    fetch: () => runSync({ kind: "fetch", remoteAlias: syncView.remoteAlias }),
  };
  const prSteps = pullRequestSteps(
    syncView,
    syncBusy,
    activeSummary?.remotes.some(({ name }) => name === "origin") === true,
    {
      createBranch: openNewBranchDialog,
      fetch: () => runSync({ kind: "fetch", remoteAlias: "origin" }),
      ...reviewPushStep(selectedPath, currentBranch, pushReturnFocusRef, runSync),
    },
  );
  return (
    <div ref={workspaceRef} className={styles.cmpWindow} style={WORKSPACE_STYLE} aria-label="Git">
      <h2 className="rv-sr-only">Git</h2>
      <p role="status" aria-live="polite" className="rv-sr-only">
        {rightPaneAnnouncement}
      </p>
      <RepositoryToolbar
        repositories={toolbarRepositories}
        selectedPath={selectedPath}
        repositorySelectionLocked={lockedToActiveRoot}
        branches={activeBranches}
        branchesLoading={branchesRead.loading}
        branchesError={readFailureForDisplay(branchesRead, activeStatus)}
        status={activeStatus}
        branchBusy={branchActions.flow.busy}
        syncView={syncViewForDisplay(
          syncViewWithPushReview(syncView, pushQuestion, t),
          visibleSummaryError,
          t,
          hasActiveConflicts,
        )}
        syncBusy={syncBusy}
        syncOutcome={syncOutcome}
        syncError={syncError}
        summaryError={visibleSummaryError}
        redirectedTo={redirectOf(remotesOf(remotesRead.response), syncView)}
        summaryBusy={summaryRead.loading}
        onSelectRepository={reconnectRepository}
        onSwitchBranch={switchBranch}
        onCreateBranch={openNewBranchDialog}
        onRetryBranches={branchesRead.retry}
        onRunSync={requestSync}
        onRetrySummary={retrySummary}
        onOpenEditor={onOpenEditor}
        onOpenFiles={onOpenFiles}
        onConnectToChat={() => setConnectToChatOpen(true)}
        onAddRepository={() => openRepositoryDialog("open")}
        onCloseRepository={closeRepository}
        onRemoveRepository={reposConnectionLoading ? undefined : removal.startFor}
      />
      <GitRepositoryRemoveDialog removal={removal} repositories={repositories} />
      <RemotesReadNotice
        failure={readFailureForDisplay(remotesRead, activeStatus)}
        onRetry={remotesRead.retry}
      />
      {/* A rejected branch switch must never render as silent success: the New Branch dialog
          shows its own copy of this outcome while it is open (the create-then-switch chain runs
          under the same flow), so this banner is suppressed then to avoid showing the same
          rejection twice. */}
      <ConnectedRepositoryError
        lockedToActiveRoot={lockedToActiveRoot}
        selectedPath={selectedPath}
        error={reposError}
        busy={reposLoading}
        onRetry={retryRepositoryError}
      />
      <PushNotice
        stage={pushStage}
        projectId={selectedPath}
        branch={activeSummary?.branch}
        steps={pushSteps(syncView, sendSteps)}
      />
      {showBranchOutcome ? (
        <BranchOutcomeBanner
          outcome={branchOutcome}
          error={branchActions.flow.error}
          optionalT={optionalT}
        />
      ) : null}
      <div ref={bodyRef} style={panes.body}>
        {selectedPath === null ? (
          <ConnectPanel
            repositories={repositories}
            loading={reposLoading}
            error={reposError}
            onSelect={reconnectRepository}
            onConnect={() => openRepositoryDialog("open")}
            onClone={() => openRepositoryDialog("clone")}
            onRemove={removal.startFor}
            headingRef={startPageHeadingRef}
            onRetry={retryRepositoryError}
          />
        ) : (
          <>
            <div style={panes.sidebar}>
              <ChangesPane
                tab={tab}
                onTabChange={setTab}
                status={activeStatus}
                statusLoading={statusRead.loading}
                onToggleKeikoFiles={toggleKeikoFiles}
                statusFailure={readFailureForDisplay(statusRead, null)}
                onRetryStatus={statusRead.retry}
                initializeAction={
                  <InitializeRepositoryAction
                    key={selectedPath}
                    client={client}
                    projectId={selectedPath}
                  />
                }
                selectedChangePath={selectedChangePath}
                onSelectChange={selectChange}
                onStageFile={stageFile}
                onUnstageFile={unstageFile}
                onStageAll={stageAll}
                onUnstageAll={unstageAll}
                stagingBusy={staging.flow.busy || statusRead.loading}
                stagingOutcome={visibleStagingOutcome}
                stagingError={staging.flow.error}
                history={{
                  response: activeHistory,
                  retry: retryHistory,
                }}
                historyLoading={historyLoading}
                historyError={historyError}
                historyLoadingMore={historyLoadingMore}
                historyLoadMoreError={historyLoadMoreError}
                historyLimitReached={historyLimitReached}
                onLoadMoreHistory={loadMoreHistory}
                selectedCommitSha={selectedCommitSha}
                onSelectCommit={selectCommit}
                commitComposer={useCommitWorkspace ? null : commitComposer}
              />
            </div>
            <input
              type="range"
              aria-label={t("gitClientWindow.sidebar.resizeAriaLabel")}
              min={SIDEBAR_MIN_WIDTH}
              max={SIDEBAR_MAX_WIDTH}
              value={Math.round(sidebarWidth)}
              className={styles.cmpResizer}
              style={panes.resizer}
              onChange={(event) => resizeSidebar(event.currentTarget.valueAsNumber)}
              onPointerDown={beginSidebarResize}
              onKeyDown={resizeSidebarByKey}
            />
            <div ref={stackedRightRef} style={panes.right}>
              <GitRightPaneContent
                mode={rightPaneMode}
                rightPaneRef={rightPaneRef}
                returnToDiff={returnToDiff}
                t={t}
                diffPane={
                  <div ref={diffPaneRef} style={{ minWidth: 0, minHeight: 0, display: "contents" }}>
                    {useCommitWorkspace ? (
                      <CommitWorkspacePane label={optionalT("commitComposer.draft.title")}>
                        {commitComposer}
                      </CommitWorkspacePane>
                    ) : (
                      <DiffPane
                        client={client}
                        repositoryRoot={selectedPath}
                        selectedChangePath={selectedChangePath}
                        selectedCommit={tab === "history" ? selectedCommit : null}
                        scope={diffScope}
                        onScopeChange={setDiffScope}
                        revealRequestId={revealRequestId}
                        onRevealFile={revealEditorFile}
                        revision={statusRevision + diffRevision}
                        conflicted={
                          diffScope === "worktree" &&
                          isConflictedChange(activeStatus, selectedChangePath)
                        }
                      />
                    )}
                  </div>
                }
                pullRequestPane={
                  <GovernedPullRequestCard
                    projectId={selectedPath}
                    headBranchName={currentBranch}
                    ownerAndRepo={githubOwnerAndRepo}
                    baseBranchName={inferredBaseBranch}
                    client={client}
                    steps={prSteps}
                  />
                }
                mergePane={
                  <GovernedMergeCard
                    projectId={selectedPath}
                    headBranchName={currentBranch}
                    ownerAndRepo={githubOwnerAndRepo}
                    baseBranchName={inferredBaseBranch}
                    client={client}
                  />
                }
              />
            </div>
          </>
        )}
      </div>
      <OptionalContent visible={dialogOpen}>
        <AddRepositoryDialog
          client={client}
          initialMode={dialogMode}
          onAdded={onRepositoryAdded}
          onClose={() => setDialogOpen(false)}
        />
      </OptionalContent>
      <OptionalContent visible={newBranchOpen}>
        <NewBranchDialog
          branches={activeBranches}
          currentBranch={
            activeStatus?.branch ?? activeBranches.find((branch) => branch.current)?.name ?? ""
          }
          detachedCommit={detachedStartOf(activeStatus)}
          blockedReason={operationBlockedReason(activeStatus, optionalT)}
          busy={branchActions.flow.busy}
          outcome={branchOutcome}
          error={branchActions.flow.error}
          onCreate={createBranch}
          onClose={closeNewBranchDialog}
        />
      </OptionalContent>
      {worktreeConfirmation === null ? null : (
        <WorktreeMutationConfirmDialog
          request={worktreeConfirmation}
          onCancel={closeWorktreeConfirmation}
          onConfirm={confirmWorktreeMutation}
        />
      )}
      <PushQuestion stage={pushQuestion} onAnswer={answerPush} />
      {connectToChatOpen && selectedPath !== null ? (
        <ConnectToChatDialog
          projectId={selectedPath}
          currentBranch={currentBranch}
          baseBranchName={inferredBaseBranch}
          baseBranchChoices={activeBranches.map((branch) => branch.name)}
          onClose={() => setConnectToChatOpen(false)}
          canStartChat={!lockedToActiveRoot}
        />
      ) : null}
    </div>
  );
}
