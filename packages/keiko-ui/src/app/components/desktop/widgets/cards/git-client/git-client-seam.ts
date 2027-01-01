"use client";

// Git client dependency seam (Issue #1574, Epic #1571). Carries forward verbatim the reusable
// internals of the removed GovernedGitFlowCard form surface (contract §2 "replace"): the injectable
// client interface, the default BFF wiring, the error formatter, and the
// mutation-state hook with its seqRef stale-guard. The shell (#1574) consumes only the read methods;
// the carry-forward mutation refs (branchCreate/branchSwitch/stage/unstage/commit*/push*) are the
// documented reuse home for #1575 (changes/diff/commit) and #1576/#1577 (branch/history/sync/PR/merge).

import { useCallback, useMemo, useRef, useState } from "react";
import {
  ApiError,
  cloneRepository as fetchCloneRepository,
  createProject,
  fetchGitDeliveryCommitDraft,
  fetchGitBranches,
  fetchGitDeliverySyncPreview,
  fetchGitDeliveryCommitExecute,
  fetchGitDeliveryCommitPreview,
  fetchGitDeliveryMergeApprove,
  fetchGitDeliveryMergeExecute,
  fetchGitDeliveryMergePreview,
  fetchGitDeliveryLocalBranchCreate,
  fetchGitDeliveryLocalBranchSwitch,
  fetchGitDeliveryPrApprove,
  fetchGitDeliveryPrDescriptionApply,
  fetchGitDeliveryPrDescriptionApprove,
  fetchGitDeliveryPrDescriptionPreview,
  fetchGitDeliveryPrDescriptionStatus,
  fetchGitDeliveryPrExecute,
  fetchGitDeliveryPrPreview,
  fetchGitDeliveryPushExecute,
  fetchGitDeliveryPushPreview,
  fetchGitDeliveryStage,
  fetchGitDeliveryUnstage,
  fetchGitDiff,
  fetchGitStructuredDiff,
  fetchGitHistory,
  fetchGitRemotes,
  fetchGitSummary,
  fetchGitStatus,
  fetchProjects,
  initializeGitRepository,
  proposeCommit,
  proposeGitDeliverySync,
  proposePush,
  reconnectProject,
  type GitDeliveryCommitPreviewResponse,
  type GitDeliveryMutationResponse,
} from "@/lib/api";
import { codingAppSessionPairingSettled } from "@/lib/coding-app-session-client";
import { notifyGitRepositoryStateInvalidated } from "../git-repository-state-events";
import { codedMessage } from "@/lib/browser-session-wait";
import type { GitReadRetryReport } from "./git-client-operation-diagnostics";

// The outcome of any Git mutation. Push execute adds the publish-rejection / recovery fields; they
// are optional so a branch/staging/commit outcome (which omits them) is assignable.
export type GitMutationOutcome = GitDeliveryMutationResponse & {
  readonly publishRejectionReason?: string;
  readonly recoveryDisposition?: string;
  readonly recoveryActionHint?: string;
  // #3645: set on the create-then-switch compose in GitClientWindow's `createBranch` whenever
  // `branchCreate` itself succeeded, regardless of whether the follow-on `branchSwitch` (or the
  // editor-buffer reconciliation after it) then failed. A branch-create outcome whose SWITCH step
  // failed would otherwise report only the switch's own status/reason, losing the fact that the
  // branch is durably there — leaving the New Branch dialog's "Create branch" as the only visible
  // action, which fails a second time with an already-exists error.
  readonly createdBranchName?: string;
};

// ─── Injected client (DI seam for tests + #1575-1577 reuse home) ─────────────────────────────────

export interface GitClientSeam {
  // Read surface consumed by the #1574 shell.
  readonly listRepositories: typeof fetchProjects;
  readonly registerRepository: typeof createProject;
  readonly reconnectRepository: typeof reconnectProject;
  readonly cloneRepository: typeof fetchCloneRepository;
  readonly initializeRepository: typeof initializeGitRepository;
  readonly listBranches: typeof fetchGitBranches;
  readonly getSummary: typeof fetchGitSummary;
  readonly getHistory: typeof fetchGitHistory;
  readonly getRemotes: typeof fetchGitRemotes;
  readonly getStatus: typeof fetchGitStatus;
  readonly getDiff: typeof fetchGitDiff;
  readonly getStructuredDiff: typeof fetchGitStructuredDiff;
  // Carry-forward mutation refs (consumed by #1575/#1576/#1577, not by the shell).
  readonly branchCreate: typeof fetchGitDeliveryLocalBranchCreate;
  readonly branchSwitch: typeof fetchGitDeliveryLocalBranchSwitch;
  readonly stage: typeof fetchGitDeliveryStage;
  readonly unstage: typeof fetchGitDeliveryUnstage;
  readonly commitPreview: typeof fetchGitDeliveryCommitPreview;
  readonly commitDraft: typeof fetchGitDeliveryCommitDraft;
  readonly commitExecute: typeof fetchGitDeliveryCommitExecute;
  // F3 (epic #3384 final audit): the standalone Git Client Window's commit/push actions must
  // satisfy the epic's unconditional approval requirement (correction 5) themselves — unlike
  // `prApprove`/`prExecute` and `mergeApprove`/`mergeExecute`, whose mint-then-execute pairing is
  // composed by their own card, `commitChanges`/`runPushSync` compose nothing: they call these
  // single mint-then-execute seam entries, which resolve to the static "approval-required"
  // outcome when the mint itself is denied rather than dead-ending (see `proposeCommit`/
  // `proposePush`, api.ts).
  readonly commitPropose: typeof proposeCommit;
  readonly syncPreview: typeof fetchGitDeliverySyncPreview;
  readonly syncExecute: typeof proposeGitDeliverySync;
  readonly pushPreview: typeof fetchGitDeliveryPushPreview;
  readonly pushExecute: typeof fetchGitDeliveryPushExecute;
  readonly pushPropose: typeof proposePush;
  readonly prPreview: typeof fetchGitDeliveryPrPreview;
  // #3387/#3399 (epic #3384, wave8a review): required exactly like `mergeApprove` below — the
  // generic Git window's PR pane always gets the real approval-before-execute path and the
  // preview -> approve -> apply Description panel, never a degraded pre-#3387 unapproved execute
  // or a hidden Description panel. DEFAULT_GIT_CLIENT wires every one of them to the real BFF
  // clients, and every fixture building a `GitClientSeam` must do the same.
  readonly prApprove: typeof fetchGitDeliveryPrApprove;
  readonly prExecute: typeof fetchGitDeliveryPrExecute;
  readonly prDescriptionPreview: typeof fetchGitDeliveryPrDescriptionPreview;
  readonly prDescriptionApprove: typeof fetchGitDeliveryPrDescriptionApprove;
  readonly prDescriptionApply: typeof fetchGitDeliveryPrDescriptionApply;
  readonly prDescriptionStatus: typeof fetchGitDeliveryPrDescriptionStatus;
  readonly mergePreview: typeof fetchGitDeliveryMergePreview;
  readonly mergeApprove: typeof fetchGitDeliveryMergeApprove;
  readonly mergeExecute: typeof fetchGitDeliveryMergeExecute;
}

// A Git read may name a managed task-workspace root, which the BFF answers only for a paired browser
// (ADR-0141). Like every protected read, each one waits for this window's pairing attempt to settle
// first, so a Git window opened with the launcher link cannot race its own redemption into the
// unpaired projection (PR #3452 review).
function afterPairing<Args extends readonly unknown[], Result>(
  read: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args: Args): Promise<Result> => {
    await codingAppSessionPairingSettled();
    return read(...args);
  };
}

export const DEFAULT_GIT_CLIENT: GitClientSeam = {
  listRepositories: afterPairing(fetchProjects),
  registerRepository: createProject,
  reconnectRepository: reconnectProject,
  cloneRepository: fetchCloneRepository,
  initializeRepository: initializeGitRepository,
  listBranches: afterPairing(fetchGitBranches),
  getSummary: afterPairing(fetchGitSummary),
  getHistory: afterPairing(fetchGitHistory),
  getRemotes: afterPairing(fetchGitRemotes),
  getStatus: afterPairing(fetchGitStatus),
  getDiff: afterPairing(fetchGitDiff),
  getStructuredDiff: afterPairing(fetchGitStructuredDiff),
  branchCreate: fetchGitDeliveryLocalBranchCreate,
  branchSwitch: fetchGitDeliveryLocalBranchSwitch,
  stage: fetchGitDeliveryStage,
  unstage: fetchGitDeliveryUnstage,
  commitPreview: fetchGitDeliveryCommitPreview,
  commitDraft: fetchGitDeliveryCommitDraft,
  commitExecute: fetchGitDeliveryCommitExecute,
  commitPropose: proposeCommit,
  syncPreview: fetchGitDeliverySyncPreview,
  syncExecute: proposeGitDeliverySync,
  pushPreview: fetchGitDeliveryPushPreview,
  pushExecute: fetchGitDeliveryPushExecute,
  pushPropose: proposePush,
  prPreview: fetchGitDeliveryPrPreview,
  prApprove: fetchGitDeliveryPrApprove,
  prExecute: fetchGitDeliveryPrExecute,
  prDescriptionPreview: fetchGitDeliveryPrDescriptionPreview,
  prDescriptionApprove: fetchGitDeliveryPrDescriptionApprove,
  prDescriptionApply: fetchGitDeliveryPrDescriptionApply,
  prDescriptionStatus: fetchGitDeliveryPrDescriptionStatus,
  mergePreview: fetchGitDeliveryMergePreview,
  mergeApprove: fetchGitDeliveryMergeApprove,
  mergeExecute: fetchGitDeliveryMergeExecute,
};

export function formatGitError(err: unknown): string {
  if (err instanceof ApiError) return codedMessage(err.message, err.code);
  if (err instanceof Error) return err.message;
  return "An unexpected error occurred.";
}

// ─── Mutation-state hook (carried from useGovernedGitActions; consumed by #1575-1577) ─────────────

export interface GitActionFlowState {
  readonly busy: boolean;
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
}

interface MutationFlowController {
  readonly flow: GitActionFlowState;
  readonly runMutation: (op: () => Promise<GitMutationOutcome>) => void;
  readonly resetFlow: () => void;
}

// The mutation half of useGitActions: tracks busy/outcome/error for a single in-flight mutation
// and guards against a late (stale) response overwriting a newer one via seqRef.
function useMutationFlow(projectId: string, repositoryRoot?: string): MutationFlowController {
  const [flow, setFlow] = useState<GitActionFlowState>({
    busy: false,
    outcome: null,
    error: null,
  });
  const seqRef = useRef(0);

  const runMutation = useCallback(
    (op: () => Promise<GitMutationOutcome>): void => {
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      setFlow({ busy: true, outcome: null, error: null });
      void op().then(
        (res): void => {
          if (
            res.status === "succeeded" ||
            res.status === "failed" ||
            res.status === "recovery-required"
          ) {
            notifyGitRepositoryStateInvalidated(projectId, repositoryRoot);
          }
          if (seqRef.current === seq) setFlow({ busy: false, outcome: res, error: null });
        },
        (err: unknown): void => {
          if (seqRef.current === seq)
            setFlow({ busy: false, outcome: null, error: formatGitError(err) });
        },
      );
    },
    [projectId, repositoryRoot],
  );

  const resetFlow = useCallback((): void => {
    seqRef.current += 1;
    setFlow({ busy: false, outcome: null, error: null });
  }, []);

  return { flow, runMutation, resetFlow };
}

interface CommitPreviewState {
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly previewDraft: string | null;
  readonly previewRequestRevision: number | null;
  readonly previewError: string | null;
  readonly previewBusy: boolean;
}

const EMPTY_COMMIT_PREVIEW: CommitPreviewState = {
  preview: null,
  previewDraft: null,
  previewRequestRevision: null,
  previewError: null,
  previewBusy: false,
};

interface CommitPreviewController extends CommitPreviewState {
  readonly runPreview: (
    messageDraft: string,
    requestRevision?: number,
    retried?: GitReadRetryReport,
  ) => void;
  readonly resetPreview: () => void;
}

interface PreviewRetryReport {
  readonly end: (settle: (report: GitReadRetryReport) => void) => void;
  readonly replace: (next?: GitReadRetryReport) => void;
}

// A Retry the person pressed, until its preview settles or a newer preview or a reset replaces it.
function usePreviewRetryReport(): PreviewRetryReport {
  const retriedRef = useRef<GitReadRetryReport | null>(null);
  return useMemo((): PreviewRetryReport => {
    const end: PreviewRetryReport["end"] = (settle) => {
      const retried = retriedRef.current;
      retriedRef.current = null;
      if (retried !== null) settle(retried);
    };
    return {
      end,
      replace: (next): void => {
        end((report) => report.superseded());
        retriedRef.current = next ?? null;
      },
    };
  }, []);
}

// A repeated preview is sent under the identity its report names.
function requestPreview(
  client: GitClientSeam,
  request: Parameters<GitClientSeam["commitPreview"]>[0],
  retried: GitReadRetryReport | undefined,
): ReturnType<GitClientSeam["commitPreview"]> {
  return retried === undefined
    ? client.commitPreview(request)
    : client.commitPreview(request, undefined, retried.correlationId);
}

// The commit-preview half of useGitActions: tracks the last previewed draft/result and guards
// against a late (stale) preview response overwriting a newer one via previewSeqRef.
function useCommitPreviewFlow(client: GitClientSeam, projectId: string): CommitPreviewController {
  const [state, setState] = useState(EMPTY_COMMIT_PREVIEW);
  const previewSeqRef = useRef(0);
  const retry = usePreviewRetryReport();
  const runPreview = useCallback(
    (messageDraft: string, revision: number | null = null, retried?: GitReadRetryReport): void => {
      const seq = previewSeqRef.current + 1;
      retry.replace(retried);
      previewSeqRef.current = seq;
      setState((current) => ({
        ...EMPTY_COMMIT_PREVIEW,
        previewRequestRevision: revision,
        // The same message is only previewed again, by Retry or after a status read. Its notice and
        // the focused Retry stay until that preview settles.
        ...(current.previewDraft === messageDraft
          ? { previewDraft: messageDraft, previewError: current.previewError }
          : {}),
        previewBusy: true,
      }));
      void requestPreview(client, { projectId, messageDraft }, retried).then(
        (preview) => {
          if (previewSeqRef.current !== seq) return;
          retry.end((report) => report.recovered());
          setState({
            ...EMPTY_COMMIT_PREVIEW,
            preview,
            previewDraft: messageDraft,
            previewRequestRevision: revision,
          });
        },
        (err: unknown) => {
          if (previewSeqRef.current !== seq) return;
          retry.end((report) => report.failed(err));
          setState({
            ...EMPTY_COMMIT_PREVIEW,
            previewDraft: messageDraft,
            previewRequestRevision: revision,
            previewError: formatGitError(err),
          });
        },
      );
    },
    [client, projectId, retry],
  );

  const resetPreview = useCallback((): void => {
    previewSeqRef.current += 1;
    retry.replace();
    setState(EMPTY_COMMIT_PREVIEW);
  }, [retry]);

  return { ...state, runPreview, resetPreview };
}

export function useGitActions(
  client: GitClientSeam,
  projectId: string,
  repositoryRoot?: string,
): {
  readonly flow: GitActionFlowState;
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly previewDraft: string | null;
  readonly previewRequestRevision: number | null;
  readonly previewError: string | null;
  readonly previewBusy: boolean;
  readonly runMutation: (op: () => Promise<GitMutationOutcome>) => void;
  readonly runPreview: CommitPreviewController["runPreview"];
  readonly reset: () => void;
} {
  const mutationFlow = useMutationFlow(projectId, repositoryRoot);
  const commitPreview = useCommitPreviewFlow(client, projectId);
  const { resetFlow } = mutationFlow;
  const { resetPreview } = commitPreview;

  // Invalidates any in-flight mutation (so a late response cannot write into this flow) and clears
  // the displayed outcome/preview. Callers reset on repository switch to prevent a stale result from
  // one repository surfacing under another.
  const reset = useCallback((): void => {
    resetFlow();
    resetPreview();
  }, [resetFlow, resetPreview]);

  return {
    flow: mutationFlow.flow,
    preview: commitPreview.preview,
    previewDraft: commitPreview.previewDraft,
    previewRequestRevision: commitPreview.previewRequestRevision,
    previewError: commitPreview.previewError,
    previewBusy: commitPreview.previewBusy,
    runMutation: mutationFlow.runMutation,
    runPreview: commitPreview.runPreview,
    reset,
  };
}
