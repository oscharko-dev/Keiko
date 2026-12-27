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
import { GitReadRetry } from "./git-client-ui";
import { PRIMARY_BTN, SUBTLE_TEXT_STYLE, disabledStyle } from "./git-client-styles";
import type { SyncOutcomeView } from "./sync-outcome";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ResetIcon = Icons.reset;

type GitSyncUiAction = "fetch" | "pull" | "push" | "publish-upstream" | "blocked";

export interface GitSyncView {
  readonly action: GitSyncUiAction;
  readonly label: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly diverged?: boolean | undefined;
  readonly remoteAlias?: string | undefined;
  readonly remoteBranchName?: string | undefined;
  readonly sourceBranchName?: string | undefined;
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
  if (hasActiveConflicts) return conflictedSyncView(t);
  if (loading && summary === null) {
    return blockedView(t("gitClientWindow.sync.sync"), t("gitClientWindow.sync.checking"));
  }
  if (summary === null) {
    return blockedView(t("gitClientWindow.sync.sync"), t("gitClientWindow.sync.selectRepo"));
  }
  if (!summary.available) {
    return blockedView(t("gitClientWindow.sync.unavailable"), t("gitClientWindow.sync.openRepo"));
  }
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
      description: t("gitClientWindow.sync.aheadDesc", {
        ahead: summary.ahead.toString(),
        ref: upstream.ref,
      }),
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
}: {
  readonly view: GitSyncView;
  readonly busy: boolean;
  readonly outcome: SyncOutcomeView | null;
  readonly error: string | null;
  readonly summaryError: string | null;
  readonly summaryBusy: boolean;
  readonly onRun: () => void;
  readonly onRetrySummary: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const disabled = view.disabled || busy;
  const descriptionId = useId();
  const syncLabelId = useId();
  // A settled-but-failed outcome is a failure, not a status: it must not be announced with role=status
  // and must not be painted in the neutral colour just because the request itself did not throw.
  const failed = error !== null || outcome?.failed === true;
  const message = error ?? outcome?.message ?? view.description;
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "6px 9px",
        minWidth: 0,
        maxWidth: "100%",
      }}
    >
      <button
        type="button"
        disabled={disabled}
        style={{
          ...PRIMARY_BTN,
          minWidth: 88,
          height: 34,
          padding: "0 12px",
          ...disabledStyle(disabled),
        }}
        aria-label={t("gitClientWindow.sync.run", {
          state: busy ? t("gitClientWindow.sync.syncing") : view.label,
        })}
        aria-describedby={descriptionId}
        onClick={onRun}
      >
        <ResetIcon size={12} /> {busy ? "Syncing" : view.label}
      </button>
      {/* GEN-UI-A11Y-017: role=status derives no accessible name from its own text, and a
          static aria-label duplicating the announced content is the fragile pattern the finding
          flags. Instead the accessible name is composed from REAL rendered content — an sr-only
          "Sync:" context label plus this region's own live text — so name and announcement can
          never diverge. */}
      <span id={syncLabelId} className="rv-sr-only">
        Sync:
      </span>
      <span
        id={descriptionId}
        role={failed ? "alert" : "status"}
        aria-live="polite"
        aria-atomic="true"
        aria-labelledby={`${syncLabelId} ${descriptionId}`}
        style={{
          display: "block",
          minWidth: 0,
          // The reason a sync is not offered is read whole, on as many lines as it needs.
          maxWidth: "min(172px, 100%)",
          overflowWrap: "anywhere",
          font: "500 11.5px var(--font-ui)",
          color: failed ? "var(--danger)" : "var(--fg-muted)",
        }}
        title={message}
      >
        {message}
      </span>
      {summaryError !== null && summaryError !== message ? <output>{summaryError}</output> : null}
      {summaryError !== null ? (
        <GitReadRetry read="gitSummary" busy={summaryBusy} onRetry={onRetrySummary} />
      ) : null}
      {view.diverged === true ? (
        <span style={{ ...SUBTLE_TEXT_STYLE, maxWidth: 320 }}>
          {t("gitClientWindow.sync.mergeHint")}
        </span>
      ) : null}
    </div>
  );
}
