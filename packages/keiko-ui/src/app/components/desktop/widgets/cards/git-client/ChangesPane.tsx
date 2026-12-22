"use client";

import { useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type {
  GitChangedFile,
  GitHistoryEntry,
  GitHistoryResponse,
  GitRepositoryStatusResponse,
} from "@/lib/types";

import {
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import { Icons } from "../../../Icons";
import { NATIVE_BLOCK_STYLE } from "../../../native-element-styles";
import type { GitMutationOutcome } from "./git-client-seam";
import { hasRepositoryConflicts, MutationOutcome } from "./git-client-ui";
import { HistoryPane } from "./HistoryPane";
import type { BranchReadFailure } from "./BranchSelector";
import {
  CHANGES_COUNT_STYLE,
  COMPACT_BTN,
  disabledStyle,
  EMPTY_STATE_STYLE,
  FILE_LIST_STYLE,
  FILE_NAME_STYLE,
  FILE_PATH_STYLE,
  fileRowStyle,
  LOADING_STATE_STYLE,
  SECONDARY_BTN,
  stageBoxStyle,
  STAGING_SCOPE_HINT_STYLE,
  statusSquareStyle,
  SUBTLE_TEXT_STYLE,
  STAGING_COUNT_STYLE,
  SUMMARY_ACTIONS_STYLE,
  SUMMARY_STRIP_STYLE,
  TABS_ROW_STYLE,
  tabBadgeStyle,
  tabButtonStyle,
  tabUnderlineStyle,
} from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const GitIcon = Icons.git;
const BranchIcon = Icons.branch;
const InfoIcon = Icons.info;
const CheckIcon = Icons.check;
const ResetIcon = Icons.reset;

export type ChangesTab = "changes" | "history";

// Single-char status glyph, reused vocabulary from FilesWidget gitChangeLabel (contract §2 extend).
function gitChangeLabel(change: GitChangedFile): string {
  if (change.conflicted) return "U";
  if (change.untracked) return "A";
  if (change.indexStatus !== " ") return change.indexStatus;
  return change.worktreeStatus;
}

function gitStatusCodeLabel(status: string): string {
  if (status === "A") return "added";
  if (status === "C") return "copied";
  if (status === "D") return "deleted";
  if (status === "M") return "modified";
  if (status === "R") return "renamed";
  if (status === "T") return "type changed";
  if (status === "U") return "unmerged";
  return `status ${status}`;
}

// Spoken status for the changed-file row (carried from the #1574 audit-gap repair). Conveys the
// staged/worktree state to assistive tech without relying on the single-char glyph alone.
function gitChangeStatusLabel(change: GitChangedFile): string {
  if (change.conflicted) return "conflicted";
  if (change.untracked) return "untracked";
  const staged = change.indexStatus !== " " ? gitStatusCodeLabel(change.indexStatus) : null;
  const worktree = change.worktreeStatus !== " " ? gitStatusCodeLabel(change.worktreeStatus) : null;
  if (staged !== null && worktree !== null) return `staged ${staged}; worktree ${worktree}`;
  if (staged !== null) return `staged ${staged}`;
  if (worktree !== null) return worktree;
  return "changed";
}

// Split a repo-relative path into its directory (with trailing slash) and the file name.
function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

interface ChangesPaneProps {
  readonly tab: ChangesTab;
  readonly onTabChange: (tab: ChangesTab) => void;
  readonly status: GitRepositoryStatusResponse | null;
  readonly statusLoading: boolean;
  readonly statusFailure: BranchReadFailure | null;
  readonly onRetryStatus: () => void;
  /** Offered in place of the list while the selected folder is not a Git repository. */
  readonly initializeAction: ReactNode;
  readonly selectedChangePath: string | null;
  readonly onSelectChange: (path: string) => void;
  readonly onStageFile: (change: GitChangedFile) => void;
  readonly onUnstageFile: (change: GitChangedFile) => void;
  readonly onStageAll: () => void;
  readonly onUnstageAll: () => void;
  readonly stagingBusy: boolean;
  readonly stagingOutcome: GitMutationOutcome | null;
  readonly stagingError: string | null;
  readonly history: { readonly response: GitHistoryResponse | null; readonly retry: () => void };
  readonly historyLoading: boolean;
  readonly historyError: string | null;
  readonly historyLoadingMore: boolean;
  readonly historyLoadMoreError: "timeout" | "failed" | null;
  // #3650: the server bounds how far history can page; once a Load-more request comes back
  // clamped to that ceiling, further clicks would only replay the same final page forever.
  readonly historyLimitReached: boolean;
  readonly onLoadMoreHistory: () => void;
  readonly selectedCommitSha: string | null;
  readonly onSelectCommit: (entry: GitHistoryEntry) => void;
  /** Commit composer, pinned beneath the changed-file list on the Changes tab. */
  readonly commitComposer: ReactNode;
}

const TABS: readonly { readonly id: ChangesTab; readonly label: WidgetMessageKey }[] = [
  { id: "changes", label: "gitClientWindow.ui.tabChanges" },
  { id: "history", label: "gitClientWindow.ui.tabHistory" },
];

export function ChangesPane({
  tab,
  onTabChange,
  status,
  statusLoading,
  statusFailure,
  onRetryStatus,
  initializeAction,
  selectedChangePath,
  onSelectChange,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  stagingBusy,
  stagingOutcome,
  stagingError,
  history,
  historyLoading,
  historyError,
  historyLoadingMore,
  historyLoadMoreError,
  historyLimitReached,
  onLoadMoreHistory,
  selectedCommitSha,
  onSelectCommit,
  commitComposer,
}: ChangesPaneProps): ReactNode {
  const t = useTranslate();
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId();
  const changeCount = status?.changes.length ?? 0;

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    const index = TABS.findIndex((entry) => entry.id === tab);
    let nextIndex: number;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    const nextTab = TABS[nextIndex];
    if (nextTab === undefined) return;
    onTabChange(nextTab.id);
    const buttons = tablistRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <div style={TABS_ROW_STYLE}>
        <div
          ref={tablistRef}
          role="tablist"
          aria-label={t("gitClientWindow.ui.changesAndHistory")}
          style={{ display: "flex", alignItems: "stretch" }}
        >
          {TABS.map((entry) => {
            const active = entry.id === tab;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                id={`${baseId}-tab-${entry.id}`}
                aria-selected={active ? "true" : "false"}
                aria-controls={`${baseId}-panel-${entry.id}`}
                tabIndex={active ? 0 : -1}
                style={tabButtonStyle(active)}
                onClick={() => onTabChange(entry.id)}
                onKeyDown={onTabKeyDown}
              >
                {t(entry.label)}
                {entry.id === "changes" ? (
                  <span aria-hidden="true" style={tabBadgeStyle(active)}>
                    {changeCount}
                  </span>
                ) : null}
                <span aria-hidden="true" style={tabUnderlineStyle(active)} />
              </button>
            );
          })}
        </div>
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-changes`}
        aria-labelledby={`${baseId}-tab-changes`}
        hidden={tab !== "changes"}
        style={{
          display: tab === "changes" ? "flex" : "none",
          flexDirection: "column",
          minHeight: 0,
          flex: 1,
        }}
      >
        <ChangesList
          status={status}
          statusLoading={statusLoading}
          statusFailure={statusFailure}
          onRetryStatus={onRetryStatus}
          initializeAction={initializeAction}
          selectedChangePath={selectedChangePath}
          onSelectChange={onSelectChange}
          onStageFile={onStageFile}
          onUnstageFile={onUnstageFile}
          onStageAll={onStageAll}
          onUnstageAll={onUnstageAll}
          stagingBusy={stagingBusy}
          stagingOutcome={stagingOutcome}
          stagingError={stagingError}
        />
        {commitComposer}
      </div>
      <div
        role="tabpanel"
        id={`${baseId}-panel-history`}
        aria-labelledby={`${baseId}-tab-history`}
        hidden={tab !== "history"}
        style={{
          display: tab === "history" ? "flex" : "none",
          flexDirection: "column",
          minHeight: 0,
          flex: 1,
        }}
      >
        <HistoryPane
          history={history.response}
          loading={historyLoading}
          error={historyError}
          loadingMore={historyLoadingMore}
          loadMoreError={historyLoadMoreError}
          limitReached={historyLimitReached}
          onLoadMore={onLoadMoreHistory}
          onRetry={history.retry}
          selectedSha={selectedCommitSha}
          onSelect={onSelectCommit}
        />
      </div>
    </div>
  );
}

function ChangesList({
  status,
  statusLoading,
  statusFailure,
  onRetryStatus,
  initializeAction,
  selectedChangePath,
  onSelectChange,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  stagingBusy,
  stagingOutcome,
  stagingError,
}: {
  readonly status: GitRepositoryStatusResponse | null;
  readonly statusLoading: boolean;
  readonly statusFailure: BranchReadFailure | null;
  readonly onRetryStatus: () => void;
  readonly initializeAction: ReactNode;
  readonly selectedChangePath: string | null;
  readonly onSelectChange: (path: string) => void;
  readonly onStageFile: (change: GitChangedFile) => void;
  readonly onUnstageFile: (change: GitChangedFile) => void;
  readonly onStageAll: () => void;
  readonly onUnstageAll: () => void;
  readonly stagingBusy: boolean;
  readonly stagingOutcome: GitMutationOutcome | null;
  readonly stagingError: string | null;
}): ReactNode {
  const t = useTranslate();
  const optionalT = useOptionalWidgetTranslate();
  const unavailableState = changesListUnavailableState(
    status,
    statusLoading,
    statusFailure,
    onRetryStatus,
    initializeAction,
    optionalT,
  );
  if (unavailableState !== null) return unavailableState;
  if (status === null) return null;

  const hasChanges = !status.clean && status.changes.length > 0;
  const hasConflicts = hasRepositoryConflicts(status);
  const stagedCount = status.changes.filter((change) => change.staged && !change.conflicted).length;
  const stagingBlocked = stagingBusy || hasConflicts;
  const bulkActionsBlocked = stagingBlocked || status.truncated;
  const hasStaged = stagedCount > 0;
  const hasUnstaged = status.unstagedCount > 0 || status.untrackedCount > 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <ChangesBanner
        message={
          headStateMessage(status, optionalT) ??
          (hasConflicts ? t("gitClientWindow.ui.resolveConflicts") : undefined)
        }
        danger={hasConflicts}
      />

      {hasChanges ? (
        <div style={SUMMARY_STRIP_STYLE}>
          <span style={CHANGES_COUNT_STYLE}>
            {t(
              status.changes.length === 1
                ? "gitClientWindow.changes.countOne"
                : "gitClientWindow.changes.countMany",
              { count: status.changes.length },
            )}
          </span>
          {stagedCount > 0 ? (
            <span style={STAGING_COUNT_STYLE}>
              {t("gitClientWindow.changes.stagedCount", { count: stagedCount })}
            </span>
          ) : null}
          <span style={SUMMARY_ACTIONS_STYLE}>
            <button
              type="button"
              style={{ ...COMPACT_BTN, ...disabledStyle(bulkActionsBlocked || !hasUnstaged) }}
              disabled={bulkActionsBlocked || !hasUnstaged}
              onClick={onStageAll}
            >
              <CheckIcon size={11} /> {t("gitClientWindow.ui.stageAll")}
            </button>
            <button
              type="button"
              style={{ ...COMPACT_BTN, ...disabledStyle(bulkActionsBlocked || !hasStaged) }}
              disabled={bulkActionsBlocked || !hasStaged}
              onClick={onUnstageAll}
            >
              <ResetIcon size={11} /> {t("gitClientWindow.ui.unstageAll")}
            </button>
          </span>
        </div>
      ) : null}

      {hasChanges ? (
        <p style={STAGING_SCOPE_HINT_STYLE}>{t("gitClientWindow.changes.stagingScopeHint")}</p>
      ) : null}

      {!hasConflicts && (stagingError !== null || stagingOutcome !== null) ? (
        <div style={{ padding: "0 14px 8px" }}>
          <MutationOutcome
            outcome={stagingOutcome}
            error={stagingError}
            testid="git-staging-outcome"
          />
        </div>
      ) : null}

      {status.truncated ? (
        <output
          style={{
            ...NATIVE_BLOCK_STYLE,
            ...SUBTLE_TEXT_STYLE,
            padding: "0 14px 6px",
            fontSize: 12,
          }}
        >
          Showing the first {status.maxChanges} changes; the list is truncated.
        </output>
      ) : null}

      <div style={FILE_LIST_STYLE}>
        {status.clean || status.changes.length === 0 ? (
          <div className="rv-empty">
            <p className="rv-empty-p">{t("gitClientWindow.ui.noChanges")}</p>
          </div>
        ) : (
          <nav aria-label={t("gitClientWindow.ui.changedFiles")}>
            <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {status.changes.map((change) => (
                <ChangeRow
                  key={change.path}
                  change={change}
                  selected={change.path === selectedChangePath}
                  stagingBlocked={stagingBlocked}
                  onSelect={() => onSelectChange(change.path)}
                  onToggleStage={() =>
                    change.staged ? onUnstageFile(change) : onStageFile(change)
                  }
                />
              ))}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}

// #3653: a rejected status read used to render as a plain, dead-end error paragraph with no way
// to retry. Extracted so `changesListUnavailableState` stays under the repo's line budget.
function StatusErrorState({
  timedOut,
  statusError,
  onRetryStatus,
  t,
}: {
  readonly timedOut: boolean;
  readonly statusError: string;
  readonly onRetryStatus: () => void;
  readonly t: ReturnType<typeof useOptionalWidgetTranslate>;
}): ReactNode {
  return (
    <div
      className="rv-empty"
      style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}
    >
      <output role={timedOut ? undefined : "alert"} style={{ margin: 0 }}>
        {statusError}
      </output>
      <button
        type="button"
        style={{ ...SECONDARY_BTN, alignSelf: "flex-start" }}
        onClick={onRetryStatus}
      >
        {t("gitDelivery.action.retry")}
      </button>
    </div>
  );
}

// The icon sits on the first line of a message that wraps in the narrow Changes column.
const BANNER_ICON_STYLE: CSSProperties = { display: "inline-flex", flexShrink: 0, marginTop: 2 };

function bannerStyle(danger: boolean): CSSProperties {
  const tone = danger ? "var(--danger)" : "var(--warn)";
  return {
    display: "flex",
    alignItems: "flex-start",
    gap: 8,
    padding: "8px 14px",
    borderBottom: "1px solid var(--line-soft)",
    color: tone,
    background: `color-mix(in oklch, ${tone} 10%, transparent)`,
    font: "400 13px var(--font-ui)",
  };
}

/**
 * The one thing the Changes list waits for, shown above the files rather than in their place: the
 * person resolves a merge's conflicts and keeps a detached HEAD's work from this very list.
 */
function ChangesBanner({
  message,
  danger,
}: {
  readonly message: string | undefined;
  readonly danger: boolean;
}): ReactNode {
  if (message === undefined) return null;
  return (
    <div role="alert" style={bannerStyle(danger)}>
      <span aria-hidden="true" style={BANNER_ICON_STYLE}>
        {danger ? <InfoIcon size={14} /> : <BranchIcon size={14} />}
      </span>
      <span>{message}</span>
    </div>
  );
}

/** What the repository waits for: an operation to finish, or a branch to be created on a detached HEAD. */
function headStateMessage(
  status: GitRepositoryStatusResponse,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): string | undefined {
  if (status.operationInProgress !== undefined)
    return t(`gitClientWindow.ui.operation.${status.operationInProgress}`);
  if (!status.detached) return undefined;
  return status.headCommit === undefined
    ? t("gitClientWindow.ui.detachedHead")
    : t("gitClientWindow.ui.detachedHeadAt", { commit: status.headCommit.slice(0, 7) });
}

function changesListUnavailableState(
  status: GitRepositoryStatusResponse | null,
  statusLoading: boolean,
  statusFailure: BranchReadFailure | null,
  onRetryStatus: () => void,
  initializeAction: ReactNode,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): ReactNode | null {
  if (statusFailure !== null) {
    return (
      <StatusErrorState
        timedOut={statusFailure.timedOut}
        statusError={statusFailure.message}
        onRetryStatus={onRetryStatus}
        t={t}
      />
    );
  }
  if (statusLoading && status === null) {
    return (
      <output className="rv-empty" style={LOADING_STATE_STYLE}>
        {t("gitClientWindow.ui.loadingChanges")}
      </output>
    );
  }
  if (status === null) {
    return (
      <div style={EMPTY_STATE_STYLE} role="status" aria-live="polite">
        <GitIcon size={20} />
        <p style={SUBTLE_TEXT_STYLE}>{t("gitClientWindow.ui.selectRepoForChanges")}</p>
      </div>
    );
  }
  if (!status.available) {
    // The server's message for an ordinary folder only says that the status is unavailable.
    const ordinaryFolder = status.reason === "not-a-repository";
    const message = ordinaryFolder ? undefined : status.message;
    return (
      <div style={EMPTY_STATE_STYLE} role="status" aria-live="polite">
        <GitIcon size={20} />
        <p style={SUBTLE_TEXT_STYLE}>{message ?? t("gitClientWindow.ui.notGitRepo")}</p>
        {ordinaryFolder ? initializeAction : null}
      </div>
    );
  }
  return null;
}

const STAGE_INPUT_STYLE: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  margin: 0,
  opacity: 0,
  cursor: "pointer",
};

function ChangeRow({
  change,
  selected,
  stagingBlocked,
  onSelect,
  onToggleStage,
}: {
  readonly change: GitChangedFile;
  readonly selected: boolean;
  readonly stagingBlocked: boolean;
  readonly onSelect: () => void;
  readonly onToggleStage: () => void;
}): ReactNode {
  const statusLabel = gitChangeStatusLabel(change);
  const statusLetter = gitChangeLabel(change);
  const staged = change.staged && !change.conflicted;
  const toggleLabel = `${staged ? "Unstage" : "Stage"} ${change.path}`;
  const { dir, name } = splitPath(change.path);
  // The native checkbox is a transparent overlay over an aria-hidden visual box, so the
  // browser's focus ring lands on the invisible input. Mirror the input focus onto the box with
  // an inline ring so keyboard users can see which stage toggle is focused (#GEN-UI-FOCUS-007).
  const [stageFocused, setStageFocused] = useState(false);
  const boxStyle = stageBoxStyle(staged);
  // On focus, layer a 2px focus ring on top of the box's own outline/border (keeping the unchecked
  // box's inset border) so the visible ring reads clearly without dropping the existing indicator.
  const focusedBoxStyle: CSSProperties = stageFocused
    ? {
        ...boxStyle,
        boxShadow:
          boxStyle.boxShadow !== undefined && boxStyle.boxShadow !== "none"
            ? `${boxStyle.boxShadow as string}, 0 0 0 2px var(--focus-ring)`
            : "0 0 0 2px var(--focus-ring)",
      }
    : boxStyle;
  return (
    <li style={{ padding: "0 0 2px" }}>
      <div style={fileRowStyle(selected)}>
        <label
          style={{ position: "relative", display: "inline-flex", flex: "none", cursor: "pointer" }}
        >
          <input
            type="checkbox"
            checked={staged}
            disabled={stagingBlocked}
            onChange={onToggleStage}
            onFocus={() => setStageFocused(true)}
            onBlur={() => setStageFocused(false)}
            aria-label={toggleLabel}
            title={toggleLabel}
            style={STAGE_INPUT_STYLE}
          />
          <span
            aria-hidden="true"
            data-focus-visible={stageFocused ? "true" : undefined}
            style={focusedBoxStyle}
          >
            {staged ? <CheckIcon size={11} /> : null}
          </span>
        </label>
        <button
          type="button"
          title={change.path}
          aria-label={`${change.path}, ${statusLabel}`}
          aria-current={selected ? "true" : undefined}
          onClick={onSelect}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minWidth: 0,
            flex: 1,
            border: 0,
            background: "transparent",
            cursor: "pointer",
            textAlign: "left",
            padding: 0,
          }}
        >
          {dir !== "" ? <span style={FILE_PATH_STYLE}>{dir}</span> : null}
          <span style={FILE_NAME_STYLE}>
            <span className="rv-sr-only">{statusLabel} </span>
            {name}
          </span>
        </button>
        <span aria-hidden="true" style={statusSquareStyle(statusLetter)}>
          {statusLetter}
        </span>
      </div>
    </li>
  );
}
