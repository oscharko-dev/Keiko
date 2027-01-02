"use client";

import { useId } from "react";
import type { ReactNode } from "react";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import type { GitRepositorySummary, GitRepositorySummaryRemote } from "@/lib/types";
import { Icons } from "../../../Icons";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";
import { GitReadRetry } from "./git-client-ui";
import type { SyncOutcomeView } from "./sync-outcome";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ResetIcon = Icons.reset;

type GitSyncUiAction = "fetch" | "pull" | "push" | "publish-upstream" | "blocked";

export interface GitSyncView {
  readonly action: GitSyncUiAction;
  readonly label: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly readFailed?: boolean;
  readonly diverged?: boolean | undefined;
  readonly remoteAlias?: string | undefined;
  readonly remoteBranchName?: string | undefined;
  readonly sourceBranchName?: string | undefined;
  readonly deletedUpstreamRef?: string | undefined;
  readonly setUpstreamTracking?: boolean | undefined;
}

function preferredRemote(summary: GitRepositorySummary): GitRepositorySummaryRemote | undefined {
  return summary.remotes.find((remote) => remote.name === "origin") ?? summary.remotes[0];
}

function englishSyncTranslate(
  key: Parameters<OptionalWidgetTranslate>[0],
  values?: Record<string, string | number>,
): string {
  const catalog: Readonly<Record<string, string>> = OPTIONAL_WIDGET_EN_MESSAGES;
  const template = catalog[key] ?? key;
  return template.replace(/\{(\w+)\}/gu, (_m, name: string) => String(values?.[name] ?? ""));
}

function unavailableSummary(
  reason: GitRepositorySummary["reason"],
  t: OptionalWidgetTranslate,
): GitSyncView {
  if (reason === "git-error")
    return {
      action: "blocked",
      label: t("gitClientWindow.sync.result.gitError"),
      description: t("gitClientWindow.sync.summaryUnavailable"),
      disabled: true,
      readFailed: true,
    };
  if (reason === "timeout")
    return blockedView(t("gitClientWindow.sync.sync"), t("chat.git.reason.timedOut"));
  return blockedView(t("gitClientWindow.sync.unavailable"), t("gitClientWindow.sync.openRepo"));
}

function blockedView(label: string, description: string): GitSyncView {
  return { action: "blocked", label, description, disabled: true };
}

function detachedView(summary: GitRepositorySummary, t: OptionalWidgetTranslate): GitSyncView {
  const label =
    summary.headCommit === undefined
      ? t("gitClientWindow.sync.detached")
      : t("gitClientWindow.sync.detachedAt", { commit: summary.headCommit.slice(0, 7) });
  return blockedView(label, t("gitClientWindow.sync.switchBranch"));
}

/** A merge, rebase, cherry-pick or revert still waits: Keiko pushes and pulls only after it ends. */
function operationSyncView(
  operation: NonNullable<GitRepositorySummary["operationInProgress"]>,
  t: OptionalWidgetTranslate,
): GitSyncView {
  return blockedView(
    t("gitClientWindow.sync.operationInProgress"),
    t(`gitClientWindow.ui.operation.${operation}`),
  );
}

function conflictedSyncView(t: OptionalWidgetTranslate): GitSyncView {
  return blockedView(
    t("gitClientWindow.sync.conflicts"),
    t("gitClientWindow.sync.resolveConflicts"),
  );
}

export function deriveSyncView(
  summary: GitRepositorySummary | null,
  loading: boolean,
  t: OptionalWidgetTranslate = englishSyncTranslate,
  hasActiveConflicts = false,
): GitSyncView {
  if (hasActiveConflicts) {
    // Conflicts own the action, but the independent summary still owns its failure.
    return { ...conflictedSyncView(t), readFailed: summary?.reason === "git-error" };
  }
  if (loading && summary === null) {
    return blockedView(t("gitClientWindow.sync.sync"), t("gitClientWindow.sync.checking"));
  }
  if (summary === null) {
    return blockedView(t("gitClientWindow.sync.sync"), t("gitClientWindow.sync.selectRepo"));
  }
  if (!summary.available) return unavailableSummary(summary.reason, t);
  if (summary.operationInProgress !== undefined)
    return operationSyncView(summary.operationInProgress, t);
  if (summary.detached) return detachedView(summary, t);
  if (summary.conflictedCount > 0) {
    return conflictedSyncView(t);
  }
  const branch = summary.branch ?? "";
  if (branch.length === 0) {
    return blockedView(t("gitClientWindow.sync.noBranch"), t("gitClientWindow.sync.createBranch"));
  }
  const remote = preferredRemote(summary);
  if (remote === undefined) {
    return blockedView(t("gitClientWindow.sync.noRemote"), t("gitClientWindow.sync.addRemote"));
  }
  if (summary.upstream === undefined) return publishView(branch, remote, t);
  return trackedSyncView(summary, summary.upstream, branch, remote, t);
}

function publishView(
  branch: string,
  remote: GitRepositorySummaryRemote,
  t: OptionalWidgetTranslate,
): GitSyncView {
  return {
    action: "publish-upstream",
    label: t("gitClientWindow.sync.publish"),
    description: t("gitClientWindow.sync.publishDesc", { branch, remote: remote.name }),
    disabled: false,
    remoteAlias: remote.name,
    remoteBranchName: branch,
    sourceBranchName: branch,
    setUpstreamTracking: true,
  };
}

function divergedView(
  summary: GitRepositorySummary,
  remoteAlias: string,
  t: OptionalWidgetTranslate,
): GitSyncView {
  return {
    action: "fetch",
    label: t("gitClientWindow.sync.fetch"),
    diverged: true,
    description: t("gitClientWindow.sync.divergedDesc", {
      ahead: summary.ahead.toString(),
      behind: summary.behind.toString(),
    }),
    disabled: false,
    remoteAlias,
  };
}

function missingTrackingView(
  ref: string,
  branch: string,
  remoteAlias: string,
  remoteBranchName: string,
  t: OptionalWidgetTranslate,
): GitSyncView {
  return {
    action: "push",
    label: t("gitClientWindow.sync.push"),
    description: t("gitClientWindow.sync.upstreamGone", { ref }),
    deletedUpstreamRef: ref,
    disabled: false,
    remoteAlias,
    remoteBranchName,
    sourceBranchName: branch,
    setUpstreamTracking: false,
  };
}

function trackedSyncView(
  summary: GitRepositorySummary,
  upstream: NonNullable<GitRepositorySummary["upstream"]>,
  branch: string,
  remote: GitRepositorySummaryRemote,
  t: OptionalWidgetTranslate,
): GitSyncView {
  const remoteAlias = upstream.remote ?? remote.name;
  const remoteBranchName = upstream.branch ?? branch;
  if (upstream.gone === true)
    return missingTrackingView(upstream.ref, branch, remoteAlias, remoteBranchName, t);
  if (summary.ahead > 0 && summary.behind > 0) return divergedView(summary, remoteAlias, t);
  if (summary.behind > 0) {
    return {
      action: "pull",
      label: t("gitClientWindow.sync.pull"),
      description: t("gitClientWindow.sync.behindDesc", {
        behind: summary.behind.toString(),
        ref: upstream.ref,
      }),
      disabled: false,
      remoteAlias,
    };
  }
  if (summary.ahead > 0) {
    return {
      action: "push",
      label: t("gitClientWindow.sync.push"),
      description: t("gitClientWindow.sync.aheadDesc", { ref: upstream.ref }),
      disabled: false,
      remoteAlias,
      remoteBranchName,
      sourceBranchName: branch,
      setUpstreamTracking: false,
    };
  }
  return {
    action: "fetch",
    label: t("gitClientWindow.sync.fetch"),
    description: t("gitClientWindow.sync.upToDateDesc", { ref: upstream.ref }),
    disabled: false,
    remoteAlias,
  };
}

function syncMessage(
  view: GitSyncView,
  outcome: SyncOutcomeView | null,
  error: string | null,
): string {
  if (error !== null) return error;
  if (outcome === null) return view.description;
  const { deletedUpstream, message } = outcome;
  if (
    deletedUpstream !== undefined &&
    deletedUpstream.ref === view.deletedUpstreamRef &&
    deletedUpstream.sourceBranch === view.sourceBranchName
  ) {
    return `${message}. ${view.description}`;
  }
  return message;
}

// A refresh can fail just after an operation settled. Each keeps its own message and urgency.
function SummaryReadNotice({
  view,
  error,
  message,
}: {
  readonly view: GitSyncView;
  readonly error: string | null;
  readonly message: string;
}): ReactNode {
  if (error === null || error === message) return null;
  if (view.readFailed !== true) return <output>{error}</output>;
  return (
    <span className={styles.cmpSyncStatus} role="alert">
      {error}
    </span>
  );
}

export function SyncControl({
  view,
  busy,
  outcome,
  error,
  // #3653: a transient failure of the repository-summary read is folded into `view` as a
  // disabled "blocked" action with no way back — the read is never retried merely because the
  // connection recovers, and `view` alone cannot distinguish that from a structural reason (no
  // remote, detached HEAD, …) that a retry could never fix. Passing the raw read failure alongside
  // `view` lets this control offer Retry only for the actually-retryable case.
  summaryError,
  summaryBusy,
  onRun,
  onRetrySummary,
  redirectedTo,
}: {
  readonly view: GitSyncView;
  readonly busy: boolean;
  readonly outcome: SyncOutcomeView | null;
  readonly error: string | null;
  readonly summaryError: string | null;
  readonly summaryBusy: boolean;
  readonly onRun: () => void;
  readonly onRetrySummary: () => void;
  /** Where a fetch really connects when the person's Git settings redirect the remote. */
  readonly redirectedTo?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const disabled = view.disabled || busy;
  const descriptionId = useId();
  const syncLabelId = useId();
  // A settled-but-failed outcome is a failure, not a status: it must not be announced with role=status
  // and must not be painted in the neutral colour just because the request itself did not throw.
  const message = syncMessage(view, outcome, error);
  const failed =
    error !== null || (outcome?.failed ?? (view.readFailed && message === summaryError));
  return (
    <div className={styles.cmpSync}>
      <Button
        disabled={disabled}
        variant="primary"
        aria-label={t("gitClientWindow.sync.run", {
          state: busy ? t("gitClientWindow.sync.syncing") : view.label,
        })}
        aria-describedby={descriptionId}
        onClick={onRun}
      >
        <ResetIcon size={12} /> {busy ? t("gitClientWindow.sync.syncingButton") : view.label}
      </Button>
      {/* GEN-UI-A11Y-017: role=status derives no accessible name from its own text, and a
          static aria-label duplicating the announced content is the fragile pattern the finding
          flags. Instead the accessible name is composed from REAL rendered content — an sr-only
          sync context label plus this region's own live text — so name and announcement can
          never diverge. */}
      <span id={syncLabelId} className="rv-sr-only">
        {`${t("gitClientWindow.toolbar.sync")}:`}
      </span>
      <span
        id={descriptionId}
        role={failed ? "alert" : "status"}
        aria-live="polite"
        aria-atomic="true"
        aria-labelledby={`${syncLabelId} ${descriptionId}`}
        // The reason a sync is not offered is read whole, on as many lines as it needs.
        className={styles.cmpSyncStatus}
        title={message}
      >
        {message}
      </span>
      <SummaryReadNotice view={view} error={summaryError} message={message} />
      {summaryError !== null ? (
        <GitReadRetry read="gitSummary" busy={summaryBusy} onRetry={onRetrySummary} />
      ) : null}
      {view.diverged === true ? (
        <span className={`${styles.cmpText} ${styles.cmpTextSmall}`}>
          {t("gitClientWindow.sync.mergeHint")}
        </span>
      ) : null}
      {redirectedTo !== undefined ? (
        <span className={`${styles.cmpText} ${styles.cmpTextSmall}`}>
          {t("gitClientWindow.sync.redirected", { address: redirectedTo })}
        </span>
      ) : null}
    </div>
  );
}
