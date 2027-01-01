"use client";

import { FileTypeIcon } from "../../../files/FileTypeIcon";
import { useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type {
  GitChangedFile,
  GitHistoryEntry,
  GitHistoryResponse,
  GitRepositoryStatusResponse,
} from "@/lib/types";

import {
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import { Icons } from "../../../Icons";
import type { GitMutationOutcome } from "./git-client-seam";
import {
  GitReadNotice,
  hasRepositoryConflicts,
  MutationOutcome,
  type BranchReadFailure,
} from "./git-client-ui";
import { HistoryPane } from "./HistoryPane";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";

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

const STATUS_CODE_KEY: ReadonlyMap<string, WidgetMessageKey> = new Map([
  ["A", "gitClientWindow.changes.status.added"],
  ["C", "gitClientWindow.changes.status.copied"],
  ["D", "gitClientWindow.changes.status.deleted"],
  ["M", "gitClientWindow.changes.status.modified"],
  ["R", "gitClientWindow.changes.status.renamed"],
  ["T", "gitClientWindow.changes.status.typeChanged"],
  ["U", "gitClientWindow.changes.status.unmerged"],
]);

function gitStatusCodeLabel(status: string, t: OptionalWidgetTranslate): string | null {
  if (status === " ") return null;
  return t(STATUS_CODE_KEY.get(status) ?? "gitClientWindow.changes.status.other", { code: status });
}

// Spoken status for the changed-file row (carried from the #1574 audit-gap repair). Conveys the
// staged/worktree state to assistive tech without relying on the single-char glyph alone.
function gitChangeStatusLabel(change: GitChangedFile, t: OptionalWidgetTranslate): string {
  if (change.conflicted) return t("gitClientWindow.changes.status.conflicted");
  if (change.untracked) return t("gitClientWindow.changes.status.untracked");
  const staged = gitStatusCodeLabel(change.indexStatus, t);
  const worktree = gitStatusCodeLabel(change.worktreeStatus, t);
  if (staged !== null && worktree !== null) {
    return t("gitClientWindow.changes.status.stagedAndWorktree", { staged, worktree });
  }
  if (staged !== null) return t("gitClientWindow.changes.status.staged", { staged });
  return worktree ?? t("gitClientWindow.changes.status.changed");
}

// Split a repo-relative path into its directory (with trailing slash) and the file name.
function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

interface ChangesPaneProps {
  readonly onToggleKeikoFiles?: () => void;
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
  onToggleKeikoFiles,
  tab,
  onTabChange,
  status,
  statusLoading,
  stagingBusy,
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
  ...listProps
}: ChangesPaneProps): ReactNode {
  const t = useTranslate();
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId();
  const changeCount = status?.available === true ? status.changes.length : undefined;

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
    <div className={styles.cmpColumn}>
      <div
        ref={tablistRef}
        role="tablist"
        aria-label={t("gitClientWindow.ui.changesAndHistory")}
        className={styles.cmpTabs}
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
              className={styles.cmpTab}
              onClick={() => onTabChange(entry.id)}
              onKeyDown={onTabKeyDown}
            >
              {t(entry.label)}
              {entry.id === "changes" && changeCount !== undefined ? (
                <span aria-hidden="true" className={styles.cmpBadge}>
                  {changeCount}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-changes`}
        aria-labelledby={`${baseId}-tab-changes`}
        hidden={tab !== "changes"}
        // A window too low for both scrolls as a whole instead of hiding the files.
        className={`${styles.cmpColumn} ${styles.cmpChangesPanel}`}
      >
        <KeikoFilesControl
          status={status}
          disabled={statusLoading || stagingBusy}
          onToggle={onToggleKeikoFiles}
        />
        <ChangesList
          status={status}
          statusLoading={statusLoading}
          stagingBusy={stagingBusy}
          {...listProps}
        />
        {commitComposer}
      </div>
      <div
        role="tabpanel"
        id={`${baseId}-panel-history`}
        aria-labelledby={`${baseId}-tab-history`}
        hidden={tab !== "history"}
        className={styles.cmpColumn}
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

function KeikoFilesControl({
  status,
  disabled,
  onToggle,
}: {
  readonly status: GitRepositoryStatusResponse | null;
  readonly disabled: boolean;
  readonly onToggle: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  if (!status?.available || !onToggle || status.hiddenKeikoCount === 0) return null;
  // A refresh retains the old rows. Describe that answer until the new selection arrives.
  const count = status.hiddenKeikoCount;
  const hint =
    status.totalChanges === undefined
      ? "gitClientWindow.changes.keikoAtLeast"
      : "gitClientWindow.changes.keikoHidden";
  return (
    <div className={styles.cmpSummary}>
      <span className={styles.cmpStagedCount}>
        {count === undefined ? t("gitClientWindow.changes.keikoShown") : t(hint, { count })}
      </span>
      <Button disabled={disabled} onClick={onToggle}>
        {t(
          count === undefined
            ? "gitClientWindow.changes.hideKeiko"
            : "gitClientWindow.changes.showKeiko",
        )}
      </Button>
    </div>
  );
}

function listsChanges(status: GitRepositoryStatusResponse): boolean {
  return !status.clean && status.changes.length > 0;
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

  const hasChanges = listsChanges(status);
  const hasConflicts = hasRepositoryConflicts(status);
  const stagingBlocked = stagingBusy || hasConflicts;
  const changeCountLabel = changeCountText(status, t);

  return (
    // With changes the column is never lower than what stands above the list plus the list's own
    // minimum; the tab panel scrolls then.
    <div className={hasChanges ? styles.cmpChanges : styles.cmpColumn}>
      <ChangesBanner
        message={
          headStateMessage(status, optionalT) ??
          (hasConflicts ? t("gitClientWindow.ui.resolveConflicts") : undefined)
        }
        danger={hasConflicts}
      />

      {hasChanges ? (
        <ChangesSummary
          status={status}
          stagingBlocked={stagingBlocked}
          onStageAll={onStageAll}
          onUnstageAll={onUnstageAll}
        />
      ) : null}

      {!hasConflicts && (stagingError !== null || stagingOutcome !== null) ? (
        <div className={styles.cmpInset}>
          <MutationOutcome
            outcome={stagingOutcome}
            error={stagingError}
            testid="git-staging-outcome"
          />
        </div>
      ) : null}

      {status.truncated ? (
        <output className={`${styles.cmpText} ${styles.cmpTextSmall} ${styles.cmpInset}`}>
          {t("gitClientWindow.changes.truncated", { shown: changeCountLabel })}
        </output>
      ) : null}

      <div
        className={hasChanges ? `${styles.cmpFiles} ${styles.cmpChangedFiles}` : styles.cmpFiles}
      >
        {!hasChanges ? (
          <div className="rv-empty">
            <p className="rv-empty-p">
              {t(
                status.hiddenKeikoCount
                  ? "gitClientWindow.changes.noVisible"
                  : "gitClientWindow.ui.noChanges",
              )}
            </p>
          </div>
        ) : (
          <nav aria-label={t("gitClientWindow.ui.changedFiles")}>
            <ul className={styles.cmpList}>
              {status.changes.map((change) => (
                <ChangeRow
                  key={change.path}
                  change={change}
                  selected={change.path === selectedChangePath}
                  stagingBlocked={stagingBlocked || change.containsHiddenKeikoFiles === true}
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

function changeCountText(
  status: GitRepositoryStatusResponse,
  t: ReturnType<typeof useTranslate>,
): string {
  const count = status.changes.length;
  return t(count === 1 ? "gitClientWindow.changes.countOne" : "gitClientWindow.changes.countMany", {
    count,
  });
}

function ChangesSummary({
  status,
  stagingBlocked,
  onStageAll,
  onUnstageAll,
}: {
  readonly status: GitRepositoryStatusResponse;
  readonly stagingBlocked: boolean;
  readonly onStageAll: () => void;
  readonly onUnstageAll: () => void;
}): ReactNode {
  const t = useTranslate();
  const stagedCount = status.changes.filter((change) => change.staged && !change.conflicted).length;
  const recursive = status.changes.some((change) => change.containsHiddenKeikoFiles);
  const bulkActionsBlocked = stagingBlocked || status.truncated;
  const hasStaged = stagedCount > 0;
  const hasUnstaged = status.unstagedCount > 0 || status.untrackedCount > 0;
  return (
    <>
      <div className={styles.cmpSummary}>
        <span className={styles.cmpCount}>{changeCountText(status, t)}</span>
        {hasStaged ? (
          <span className={styles.cmpStagedCount}>
            {t("gitClientWindow.changes.stagedCount", { count: stagedCount })}
          </span>
        ) : null}
        <span className={styles.cmpBulk}>
          <Button disabled={bulkActionsBlocked || recursive || !hasUnstaged} onClick={onStageAll}>
            <CheckIcon size={11} /> {t("gitClientWindow.ui.stageAll")}
          </Button>
          <Button disabled={bulkActionsBlocked || !hasStaged} onClick={onUnstageAll}>
            <ResetIcon size={11} /> {t("gitClientWindow.ui.unstageAll")}
          </Button>
        </span>
      </div>
      <p className={styles.cmpHint}>
        {t(
          recursive
            ? "gitClientWindow.changes.keikoDirectory"
            : "gitClientWindow.changes.stagingScopeHint",
        )}
      </p>
    </>
  );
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
    <div role="alert" className={styles.cmpBanner} data-tone={danger ? "danger" : "warning"}>
      {danger ? <InfoIcon size={14} /> : <BranchIcon size={14} />}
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
    // #3653: a failed status read always offers a way back.
    return (
      <div className={styles.cmpState}>
        <GitReadNotice
          read="gitStatus"
          message={statusFailure.message}
          timedOut={statusFailure.timedOut}
          busy={statusFailure.busy}
          onRetry={onRetryStatus}
        />
      </div>
    );
  }
  if (statusLoading && status === null) {
    return (
      <output className={`${styles.cmpText} ${styles.cmpEmpty}`}>
        {t("gitClientWindow.ui.loadingChanges")}
      </output>
    );
  }
  if (status === null) {
    return (
      <div className={styles.cmpEmpty} role="status" aria-live="polite">
        <GitIcon size={20} />
        <p className={styles.cmpText}>{t("gitClientWindow.ui.selectRepoForChanges")}</p>
      </div>
    );
  }
  if (!status.available) {
    // The server's message for an ordinary folder only says that the status is unavailable.
    const ordinaryFolder = status.reason === "not-a-repository";
    const message = ordinaryFolder ? undefined : status.message;
    return (
      <div className={styles.cmpEmpty} role="status" aria-live="polite">
        <GitIcon size={20} />
        <p className={styles.cmpText}>{message ?? t("gitClientWindow.ui.notGitRepo")}</p>
        {ordinaryFolder ? initializeAction : null}
      </div>
    );
  }
  return null;
}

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
  const t = useOptionalWidgetTranslate();
  const statusLabel = gitChangeStatusLabel(change, t);
  const statusLetter = gitChangeLabel(change);
  const staged = change.staged && !change.conflicted;
  const toggleLabel = t(
    staged ? "gitClientWindow.changes.unstageFile" : "gitClientWindow.changes.stageFile",
    { path: change.path },
  );
  const { dir, name } = splitPath(change.path);
  // The name starts with what the row shows, in that order (WCAG 2.5.3): file name, then folder.
  const shownPath = dir === "" ? name : `${name} ${dir}`;
  // The native checkbox is a transparent overlay over an aria-hidden visual box, so the browser's
  // focus ring lands on the invisible input. The box mirrors the input's focus instead, so keyboard
  // users can see which stage toggle is focused (#GEN-UI-FOCUS-007).
  const [stageFocused, setStageFocused] = useState(false);
  return (
    <li>
      <div className={styles.cmpFile} data-selected={selected}>
        <label className={styles.cmpStage}>
          <input
            type="checkbox"
            checked={staged}
            disabled={stagingBlocked}
            onChange={onToggleStage}
            onFocus={() => setStageFocused(true)}
            onBlur={() => setStageFocused(false)}
            aria-label={toggleLabel}
            title={toggleLabel}
          />
          <span
            aria-hidden="true"
            data-focus-visible={stageFocused ? "true" : undefined}
            className={styles.cmpStageBox}
          >
            {staged ? <CheckIcon size={11} /> : null}
          </span>
        </label>
        <button
          type="button"
          title={change.path}
          aria-label={`${shownPath}, ${statusLabel}`}
          aria-current={selected ? "true" : undefined}
          onClick={onSelect}
          className={styles.cmpFileButton}
        >
          <span className={styles.cmpFileName}>
            <FileTypeIcon name={change.path} size={14} inline />
            {name}
            {/* Text nodes are read joined: without this space the two lines become one word. */}
            {dir !== "" ? " " : null}
          </span>
          {dir !== "" ? <span className={styles.cmpFileFolder}>{dir}</span> : null}
        </button>
        <span aria-hidden="true" className={styles.cmpStatus} data-status={statusLetter}>
          {statusLetter}
        </span>
      </div>
    </li>
  );
}
