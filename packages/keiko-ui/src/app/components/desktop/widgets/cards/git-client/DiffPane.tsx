"use client";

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
import {
  avatarStyle,
  COMMIT_DETAIL_HEADER_STYLE,
  DIFF_HEADER_STYLE,
  DIFF_PATH_STYLE,
  HASH_CHIP_STYLE,
  LOADING_STATE_STYLE,
  scopeButtonStyle,
  SCOPE_TOGGLE_STYLE,
  SUBTLE_TEXT_STYLE,
} from "./git-client-styles";
import { NATIVE_BLOCK_STYLE } from "../../../native-element-styles";

interface DiffState {
  readonly timedOut?: boolean;
  readonly unavailable?: boolean;
  readonly loading: boolean;
  readonly response: GitEditorDiffResponse | null;
  readonly error: string | null;
}

const EMPTY_DIFF: DiffState = { loading: false, response: null, error: null };

const SCOPES: readonly { readonly id: GitDiffScope; readonly label: string }[] = [
  { id: "worktree", label: "Worktree" },
  { id: "staged", label: "Staged" },
];

// The truncation notice is English copy, so its numbers use English grouping whatever the host's
// default locale is (#4068: a de-DE Windows host rendered "524.288 bytes").
const ENGLISH_NUMBER = new Intl.NumberFormat("en-US");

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
}: DiffPaneProps): ReactNode {
  const t = useTranslate();
  const [state, setState] = useState<DiffState>(EMPTY_DIFF);
  const [retry, setRetry] = useState(0);
  const handledRevealRef = useRef(0);
  const failedTargetRef = useRef<string | null>(null);
  const retryReportRef = useRef<GitReadRetryReport | null>(null);
  // A re-pair without a page load reads the diff again (F65).
  const redemptions = useCodingAppSessionRedemptions();

  useEffect(() => {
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
    const target = `${repositoryRoot}\u0000${selectedChangePath}\u0000${scope}`;
    // A failed diff of this file keeps saying so while it is read again.
    const rereading = failedTargetRef.current === target;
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
        failedTargetRef.current = isGitEditorReadAvailable(res) ? null : target;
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
        failedTargetRef.current = target;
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
  ]);

  return (
    <div style={{ display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, flex: 1 }}>
      {selectedCommit !== null && <CommitDetailHeader entry={selectedCommit} />}
      {selectedCommit === null && selectedChangePath !== null && (
        <div style={DIFF_HEADER_STYLE}>
          <DiffPathLabel path={selectedChangePath} />
          <span style={{ flex: 1 }} />
          <fieldset
            aria-label={t("gitClientWindow.diff.scopeAriaLabel")}
            style={{ ...SCOPE_TOGGLE_STYLE, border: 0, margin: 0, padding: 0, minWidth: 0 }}
          >
            {SCOPES.map((entry) => {
              const active = entry.id === scope;
              return (
                <button
                  key={entry.id}
                  type="button"
                  style={scopeButtonStyle(active)}
                  aria-pressed={active}
                  onClick={() => onScopeChange(entry.id)}
                >
                  {entry.label}
                </button>
              );
            })}
          </fieldset>
        </div>
      )}
      <section
        style={{ flex: 1, minHeight: 0, overflow: "auto" }}
        className="review"
        aria-label={t("gitClientWindow.diff.regionAriaLabel")}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Long diffs need a named, keyboard-scrollable region.
        tabIndex={0}
      >
        <DiffBody
          selectedChangePath={selectedChangePath}
          selectedCommit={selectedCommit}
          state={state}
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
    <span style={DIFF_PATH_STYLE} title={path}>
      {dir}
      <span style={{ color: "var(--fg)" }}>{name}</span>
    </span>
  );
}

// Commit-detail header (History view): subject as the pane heading + an author/hash/stats meta row.
function CommitDetailHeader({ entry }: { readonly entry: GitHistoryEntry }): ReactNode {
  const locale = useLocale();
  return (
    <div style={COMMIT_DETAIL_HEADER_STYLE}>
      <h2
        tabIndex={-1}
        style={{
          margin: 0,
          fontSize: 14,
          fontWeight: 600,
          color: "var(--fg)",
          overflowWrap: "anywhere",
        }}
      >
        {entry.subject}
      </h2>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 9,
          flexWrap: "wrap",
          fontSize: 11.5,
          color: "var(--fg-muted)",
        }}
      >
        <span aria-hidden="true" style={{ ...avatarStyle(22), fontSize: 9.5 }}>
          {authorInitials(entry.author)}
        </span>
        <span style={{ color: "var(--fg)" }}>{entry.author}</span>
        <span>committed</span>
        <span style={HASH_CHIP_STYLE}>{entry.shortSha}</span>
        <span>·</span>
        <span>{formatMediumDateTime(entry.date, locale)}</span>
        <span style={{ flex: 1 }} />
        <span style={{ color: "var(--fg-faint)" }}>
          {entry.changedFileCount} {entry.changedFileCount === 1 ? "file changed" : "files changed"}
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
    <div style={{ padding: 14 }}>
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

function DiffBody({
  selectedChangePath,
  selectedCommit,
  state,
  onRetry,
}: {
  readonly onRetry: () => void;
  readonly selectedChangePath: string | null;
  readonly selectedCommit: GitHistoryEntry | null;
  readonly state: DiffState;
}): ReactNode {
  const t = useTranslate();
  if (selectedCommit !== null) return <CommitDetailMeta entry={selectedCommit} />;
  if (selectedChangePath === null) {
    return (
      <div className="rv-empty" aria-label={t("gitClientWindow.ui.diff")}>
        <h2 className="rv-empty-h">{t("gitClientWindow.ui.diff")}</h2>
        <p className="rv-empty-p">{t("gitClientWindow.ui.selectChange")}</p>
      </div>
    );
  }
  if (state.timedOut === true || state.unavailable === true || state.error !== null) {
    return <DiffReadFailure state={state} onRetry={onRetry} />;
  }
  if (state.loading) {
    return (
      <output className="rv-empty" style={LOADING_STATE_STYLE}>
        {t("gitClientWindow.ui.loadingDiff")}
      </output>
    );
  }
  if (state.response === null || state.response.files.length === 0) {
    return (
      <div className="rv-empty">
        <p className="rv-empty-p" style={SUBTLE_TEXT_STYLE}>
          {t("gitClientWindow.ui.noDiff")}
        </p>
      </div>
    );
  }
  return (
    <div className="rv-body">
      {state.response.truncated ? (
        <output
          className="rv-truncated"
          style={{ ...NATIVE_BLOCK_STYLE, ...SUBTLE_TEXT_STYLE, padding: 14 }}
        >
          This diff is large and has been truncated at{" "}
          {ENGLISH_NUMBER.format(state.response.maxBytes)} bytes or{" "}
          {ENGLISH_NUMBER.format(state.response.maxFiles)} files.
        </output>
      ) : null}
      {state.response.files.map((file, index) => (
        <DiffFileSection key={file.path} file={file} index={index} sectionRef={() => undefined} />
      ))}
    </div>
  );
}
