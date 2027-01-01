"use client";

import { FileTypeIcon } from "../../../files/FileTypeIcon";
import { isGitEditorReadAvailable } from "@/lib/api";
import { isGitReadTimeout } from "@/lib/http";
import {
  beginGitReadRetry,
  settleGitReadRetry,
  type GitReadRetryReport,
} from "./git-client-operation-diagnostics";
import { GitReadNotice } from "./git-client-ui";
import { formatMediumDateTime } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  GitEditorDiffFile,
  GitEditorDiffResponse,
  GitEditorDiffScope,
} from "@oscharko-dev/keiko-contracts";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";

import type { GitDiffScope, GitHistoryEntry } from "@/lib/types";
import { DiffFileSection } from "../shared/diffView";
import type { GitClientSeam } from "./git-client-seam";
import { formatGitError } from "./git-client-seam";
import { CommitDetailMeta } from "./HistoryPane";
import styles from "./GitClient.module.css";

interface DiffState {
  readonly timedOut?: boolean;
  readonly unavailable?: boolean;
  readonly loading: boolean;
  readonly response: GitEditorDiffResponse | null;
  readonly error: string | null;
}

const EMPTY_DIFF: DiffState = { loading: false, response: null, error: null };

const SCOPES = [
  { id: "worktree", label: "gitClientWindow.diff.scopeWorktree" },
  { id: "staged", label: "gitClientWindow.diff.scopeStaged" },
] as const satisfies readonly { readonly id: GitDiffScope; readonly label: string }[];

function structuredScope(scope: GitDiffScope): GitEditorDiffScope {
  return scope === "staged" ? "staged" : "unstaged";
}

function firstChangedLine(file: GitEditorDiffFile): number {
  const hunk = file.hunks[0];
  if (hunk === undefined) return 1;
  const changed = hunk.lines.find((line) => line.kind === "add" && line.newLine !== null);
  return changed?.newLine ?? Math.max(1, hunk.newStart);
}

// Split a repo-relative path into its directory (with trailing slash) and the file name.
function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

function authorInitials(author: string): string {
  return author.slice(0, 2).toUpperCase();
}

interface DiffPaneProps {
  readonly client: GitClientSeam;
  readonly repositoryRoot: string | null;
  readonly selectedChangePath: string | null;
  readonly selectedCommit: GitHistoryEntry | null;
  readonly scope: GitDiffScope;
  readonly onScopeChange: (scope: GitDiffScope) => void;
  readonly revealRequestId?: number | undefined;
  readonly onRevealFile?: ((path: string, line: number) => void) | undefined;
  /** Bumped after a staging/commit mutation so the visible diff reloads. */
  readonly revision: number;
  /** Whether the selected change is an unresolved conflict; an empty diff then says why. */
  readonly conflicted?: boolean | undefined;
}

function failedDiff(error: unknown): DiffState {
  return isGitReadTimeout(error)
    ? { ...EMPTY_DIFF, timedOut: true }
    : { ...EMPTY_DIFF, error: formatGitError(error) };
}

// The body of an unavailable read holds no files, which is not a change without content.
function answeredDiff(response: GitEditorDiffResponse): DiffState {
  return isGitEditorReadAvailable(response)
    ? { ...EMPTY_DIFF, response }
    : { ...EMPTY_DIFF, unavailable: true };
}

// A manual retry's id goes with its request, so the server's lines join its attempt.
function readStructuredDiff(
  client: GitClientSeam,
  input: Parameters<GitClientSeam["getStructuredDiff"]>[0],
  retried: GitReadRetryReport | null,
): ReturnType<GitClientSeam["getStructuredDiff"]> {
  if (retried === null) return client.getStructuredDiff(input);
  return client.getStructuredDiff(input, undefined, retried.correlationId);
}

export function DiffPane({
  client,
  repositoryRoot,
  selectedChangePath,
  selectedCommit,
  scope,
  onScopeChange,
  revealRequestId = 0,
  onRevealFile,
  revision,
  conflicted = false,
}: DiffPaneProps): ReactNode {
  const t = useTranslate();
  const [state, setState] = useState<DiffState>(EMPTY_DIFF);
  const redemptions = useCodingAppSessionRedemptions();
  // The effect starts after paint. A previous selection (including the initial
  // empty prompt) is never an answer for this file.
  const target =
    repositoryRoot !== null && selectedChangePath !== null && selectedCommit === null
      ? JSON.stringify([repositoryRoot, selectedChangePath, scope])
      : null;
  const [requested, setRequested] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const handledRevealRef = useRef(0);
  const failedTargetRef = useRef<string | null>(null);
  const retryReportRef = useRef<GitReadRetryReport | null>(null);
  useEffect(() => {
    setRequested(target);
    if (selectedCommit !== null) {
      setState(EMPTY_DIFF);
      return;
    }
    if (repositoryRoot === null || selectedChangePath === null) {
      setState(EMPTY_DIFF);
      return;
    }
    let cancelled = false;
    const retried = retryReportRef.current;
    retryReportRef.current = null;
    const failureKey = target;
    // A failed diff of this file keeps saying so while it is read again.
    const rereading = failedTargetRef.current === failureKey;
    setState((current) =>
      rereading ? { ...current, loading: true } : { loading: true, response: null, error: null },
    );
    const input = {
      root: repositoryRoot,
      path: selectedChangePath,
      scope: structuredScope(scope),
    };
    void readStructuredDiff(client, input, retried).then(
      (res) => {
        if (cancelled) return retried?.superseded();
        settleGitReadRetry(retried, { available: isGitEditorReadAvailable(res) });
        failedTargetRef.current = isGitEditorReadAvailable(res) ? null : failureKey;
        setState(answeredDiff(res));
        const file = res.files.find((entry) => entry.path === selectedChangePath) ?? res.files[0];
        if (
          file !== undefined &&
          onRevealFile !== undefined &&
          revealRequestId > handledRevealRef.current
        ) {
          handledRevealRef.current = revealRequestId;
          onRevealFile(file.path, firstChangedLine(file));
        }
      },
      (err: unknown) => {
        retried?.failed(err);
        if (cancelled) return;
        failedTargetRef.current = failureKey;
        setState(failedDiff(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    client,
    onRevealFile,
    redemptions,
    repositoryRoot,
    revealRequestId,
    retry,
    revision,
    scope,
    selectedChangePath,
    selectedCommit,
    target,
  ]);

  return (
    <div className={styles.cmpColumn}>
      {selectedCommit !== null && <CommitDetailHeader entry={selectedCommit} />}
      {selectedCommit === null && selectedChangePath !== null && (
        <div className={styles.cmpDiffHeader}>
          <DiffPathLabel path={selectedChangePath} />
          <fieldset
            aria-label={t("gitClientWindow.diff.scopeAriaLabel")}
            className={styles.cmpScope}
          >
            {SCOPES.map((entry) => {
              const active = entry.id === scope;
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={styles.cmpScopeButton}
                  aria-pressed={active}
                  onClick={() => onScopeChange(entry.id)}
                >
                  {t(entry.label)}
                </button>
              );
            })}
          </fieldset>
        </div>
      )}
      <section
        className={`review ${styles.cmpDiffRegion}`}
        aria-label={t("gitClientWindow.diff.regionAriaLabel")}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Long diffs need a named, keyboard-scrollable region.
        tabIndex={0}
      >
        <DiffBody
          conflicted={conflicted}
          selectedChangePath={selectedChangePath}
          selectedCommit={selectedCommit}
          state={requested === target ? state : { ...EMPTY_DIFF, loading: true }}
          onRetry={() => {
            retryReportRef.current = beginGitReadRetry("diff-read");
            setRetry((value) => value + 1);
          }}
        />
      </section>
    </div>
  );
}

function DiffPathLabel({ path }: { readonly path: string }): ReactNode {
  const { dir, name } = splitPath(path);
  return (
    <span className={styles.cmpDiffPath} title={path}>
      {dir === "" ? null : <span>{dir}</span>}
      <span>
        <FileTypeIcon name={path} size={14} inline />
        {name}
      </span>
    </span>
  );
}

// Commit-detail header (History view): subject as the pane heading + an author/hash/stats meta row.
function CommitDetailHeader({ entry }: { readonly entry: GitHistoryEntry }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  return (
    <div className={styles.cmpDetail}>
      <h2 tabIndex={-1} className={styles.cmpDetailTitle}>
        {entry.subject}
      </h2>
      <div className={styles.cmpMeta}>
        <span aria-hidden="true" className={`${styles.cmpAvatar} ${styles.cmpAvatarSmall}`}>
          {authorInitials(entry.author)}
        </span>
        <span className={styles.cmpMetaStrong}>{entry.author}</span>
        <span>{t("gitClientWindow.history.committed")}</span>
        <span className={styles.cmpHash}>{entry.shortSha}</span>
        <span>·</span>
        <span>{formatMediumDateTime(entry.date, locale)}</span>
        <span>·</span>
        <span>
          {t(
            entry.changedFileCount === 1
              ? "gitClientWindow.history.filesChangedOne"
              : "gitClientWindow.history.filesChangedMany",
            { count: entry.changedFileCount },
          )}
        </span>
      </div>
    </div>
  );
}

function DiffReadFailure({
  state,
  onRetry,
}: {
  readonly state: DiffState;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useTranslate();
  const unavailable = state.unavailable === true;
  return (
    <div className={styles.cmpState}>
      <GitReadNotice
        read="gitDiff"
        message={unavailable ? t("gitClientWindow.diff.unavailable") : (state.error ?? undefined)}
        note={unavailable ? t("gitClientWindow.diff.unavailableLine") : undefined}
        timedOut={state.timedOut === true}
        busy={state.loading}
        onRetry={onRetry}
      />
    </div>
  );
}

function NoDiff({ conflicted }: { readonly conflicted: boolean }): ReactNode {
  const t = useTranslate();
  return (
    <div className="rv-empty">
      <p className="rv-empty-p">
        {t(conflicted ? "gitClientWindow.ui.noConflictDiff" : "gitClientWindow.ui.noDiff")}
      </p>
    </div>
  );
}

function SelectDiffFile(): ReactNode {
  const t = useTranslate();
  return (
    <div className="rv-empty" aria-label={t("gitClientWindow.ui.diff")}>
      <h2 className="rv-empty-h">{t("gitClientWindow.ui.diff")}</h2>
      <p className="rv-empty-p">{t("gitClientWindow.ui.selectChange")}</p>
    </div>
  );
}

function hasPreview(
  response: DiffState["response"],
): response is NonNullable<DiffState["response"]> {
  return response !== null && (response.files.length > 0 || response.truncated);
}

function DiffBody({
  conflicted,
  selectedChangePath,
  selectedCommit,
  state,
  onRetry,
}: {
  readonly conflicted: boolean;
  readonly onRetry: () => void;
  readonly selectedChangePath: string | null;
  readonly selectedCommit: GitHistoryEntry | null;
  readonly state: DiffState;
}): ReactNode {
  const t = useTranslate();
  const number = new Intl.NumberFormat(useLocale());
  if (selectedCommit !== null) return <CommitDetailMeta entry={selectedCommit} />;
  if (selectedChangePath === null) return <SelectDiffFile />;
  if (state.timedOut === true || state.unavailable === true || state.error !== null) {
    return <DiffReadFailure state={state} onRetry={onRetry} />;
  }
  if (state.loading) {
    return (
      <output className={`${styles.cmpText} ${styles.cmpEmpty}`}>
        {t("gitClientWindow.ui.loadingDiff")}
      </output>
    );
  }
  if (!hasPreview(state.response)) return <NoDiff conflicted={conflicted} />;
  const { truncated, files } = state.response;
  return (
    <div className="rv-body">
      {truncated ? (
        <output className={`${styles.cmpText} ${styles.cmpTruncated}`}>
          {t("gitClientWindow.diff.truncated", {
            bytes: number.format(state.response.maxBytes),
            files: number.format(state.response.maxFiles),
          })}
        </output>
      ) : null}
      {files.map((file, index) => (
        <DiffFileSection
          showFileTruncated={!truncated}
          key={file.path}
          file={file}
          index={index}
          sectionRef={() => undefined}
        />
      ))}
    </div>
  );
}
