"use client";

import { isGitReadTimeout } from "@/lib/http";
import { GitReadNotice } from "./git-client-ui";
import { InlineMessage } from "../../shared/InlineMessage";
import { formatMediumDateTime } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useRef } from "react";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { GitHistoryEntry, GitHistoryResponse } from "@/lib/types";
import { Icons } from "../../../Icons";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ActivityIcon = Icons.activity;

interface HistoryPaneProps {
  readonly history: GitHistoryResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly loadingMore: boolean;
  readonly loadMoreError: "timeout" | "failed" | null;
  readonly onRetry: () => void;
  // #3650: the server clamps `skip` to a bounded ceiling; once a Load-more request comes back
  // clamped there, the same final page repeats forever and `history.truncated` cannot say so on
  // its own (a full page is a legitimate signal that more commits exist beyond it).
  readonly limitReached: boolean;
  readonly onLoadMore: () => void;
  readonly selectedSha: string | null;
  readonly onSelect: (entry: GitHistoryEntry) => void;
}

function authorInitials(author: string): string {
  return author.slice(0, 2).toUpperCase();
}

// The decoration list carries "HEAD" / "HEAD -> branch" when the commit is the current tip.
function isHeadCommit(entry: GitHistoryEntry): boolean {
  return entry.refs.some((ref) => ref === "HEAD" || ref.startsWith("HEAD"));
}

function loadMoreLabel(
  loadingMore: boolean,
  loadMoreError: string | null,
  t: OptionalWidgetTranslate,
): string {
  if (loadingMore) return t("gitClientWindow.history.loadingMore");
  if (loadMoreError === null) return t("gitClientWindow.history.loadMore");
  return t("gitClientWindow.history.retryLoadMore");
}

const InfoIcon = Icons.info;

/** A history answer that says the read itself failed, so it can be asked for again. */
export function isFailedHistory(history: GitHistoryResponse | null): boolean {
  return (
    history?.available === false && (history.reason === "git-error" || isGitReadTimeout(history))
  );
}

function historyPageNotice(
  error: HistoryPaneProps["loadMoreError"],
  t: OptionalWidgetTranslate,
): ReactNode {
  if (error === null) return null;
  if (error === "timeout") return <output>{t("chat.git.reason.timedOut")}</output>;
  return (
    <p role="alert" className={`${styles.cmpText} ${styles.cmpTextDanger}`}>
      {t("gitClientWindow.history.loadMoreFailed")}
    </p>
  );
}

type HistoryRead = Pick<HistoryPaneProps, "history" | "loading" | "error" | "onRetry">;

// What a failed read has to say: its message, or that it ran out of time.
function historyReadProblem(
  { history, error }: HistoryRead,
  t: OptionalWidgetTranslate,
): { readonly message?: string; readonly timedOut: boolean } | null {
  // A failed read takes the list's place. A read that worked can still miss the commit asked for;
  // that is said above the list, as a hint.
  if (error !== null && history?.available !== true) return { message: error, timedOut: false };
  if (history === null) return null;
  if (isGitReadTimeout(history)) return { timedOut: true };
  return isFailedHistory(history)
    ? { message: t("gitClientWindow.history.loadFailed"), timedOut: false }
    : null;
}

function historyReadFailure(read: HistoryRead, t: OptionalWidgetTranslate): ReactNode | null {
  const problem = historyReadProblem(read, t);
  if (problem === null) return null;
  return (
    <div className={styles.cmpState}>
      <GitReadNotice read="gitHistory" {...problem} busy={read.loading} onRetry={read.onRetry} />
    </div>
  );
}

function emptyHistory(text: string): ReactNode {
  return (
    <div className={styles.cmpEmpty} role="status" aria-live="polite">
      <ActivityIcon size={20} />
      <p className={styles.cmpText}>{text}</p>
    </div>
  );
}

// What stands in the list's place while there is no commit to list.
function historyPlaceholder(read: HistoryRead, t: OptionalWidgetTranslate): ReactNode | null {
  const { history, loading } = read;
  const failure = historyReadFailure(read, t);
  if (failure !== null) return failure;
  if (history === null) {
    return loading ? (
      <output className={`${styles.cmpText} ${styles.cmpEmpty}`}>
        {t("gitClientWindow.ui.loadingHistory")}
      </output>
    ) : (
      emptyHistory(t("gitClientWindow.ui.historyAfterSelect"))
    );
  }
  if (!history.available) return emptyHistory(t("gitClientWindow.ui.historyUnavailable"));
  return history.entries.length === 0 ? emptyHistory(t("gitClientWindow.ui.noCommits")) : null;
}

export function HistoryPane({
  history,
  loading,
  error,
  loadingMore,
  loadMoreError,
  limitReached,
  onLoadMore,
  onRetry,
  selectedSha,
  onSelect,
}: HistoryPaneProps): ReactNode {
  const locale = useLocale();
  const t = useOptionalWidgetTranslate();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const entries = history?.entries ?? [];

  const moveFocus = (index: number): void => {
    const clamped = Math.max(0, Math.min(index, entries.length - 1));
    refs.current[clamped]?.focus();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(entries.length - 1);
    }
  };

  const placeholder = historyPlaceholder({ history, loading, error, onRetry }, t);
  if (placeholder !== null || history === null) return placeholder;

  return (
    <>
      {error === null ? null : (
        <InlineMessage compact announce tone="hint" icon={<InfoIcon size={16} />} title={error} />
      )}
      {/* The server reports when it capped the read. Without this the list silently claims to be the
          whole history — the same truncation the Changes and Diff panes already label. */}
      {history.truncated ? (
        <output
          className={`rv-truncated ${styles.cmpText} ${styles.cmpTextSmall} ${styles.cmpHistoryNote}`}
        >
          {t("gitClientWindow.history.truncated", { count: entries.length })}
        </output>
      ) : null}
      <ul
        aria-label={t("gitClientWindow.ui.commitHistory")}
        className={`${styles.cmpList} ${styles.cmpHistory}`}
      >
        {entries.map((entry, index) => {
          const selected = entry.sha === selectedSha;
          const head = isHeadCommit(entry);
          return (
            <li key={entry.sha}>
              <button
                ref={(node) => {
                  refs.current[index] = node;
                }}
                type="button"
                aria-current={selected ? "true" : undefined}
                className={styles.cmpCommitRow}
                onClick={() => onSelect(entry)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                <span aria-hidden="true" className={styles.cmpAvatar}>
                  {authorInitials(entry.author)}
                </span>
                <span className={styles.cmpCommitText}>
                  <span className={styles.cmpCommitSubject} title={entry.subject}>
                    {entry.subject}
                  </span>
                  <span className={styles.cmpMeta}>
                    <span className="mono">{entry.shortSha}</span>
                    <span aria-hidden="true">·</span>
                    <span>{entry.author}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatMediumDateTime(entry.date, locale)}</span>
                    {head ? <span className={styles.cmpHead}>HEAD</span> : null}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className={styles.cmpHistoryEnd}>
        {history.truncated && !limitReached ? (
          <>
            {historyPageNotice(loadMoreError, t)}
            <Button
              aria-disabled={loadingMore || undefined}
              aria-busy={loadingMore || undefined}
              onClick={loadingMore ? undefined : onLoadMore}
            >
              {loadMoreLabel(loadingMore, loadMoreError, t)}
            </Button>
          </>
        ) : (
          <p
            role="status"
            aria-live="polite"
            aria-label={t("gitClientWindow.history.paginationStatusAria")}
            className={styles.cmpText}
          >
            {limitReached
              ? t("gitClientWindow.history.limitReached")
              : t("gitClientWindow.history.end", { count: entries.length })}
          </p>
        )}
      </div>
    </>
  );
}

// Commit-detail metadata block rendered in the diff pane body (the subject + author/hash/stats live
// in the diff-pane header). Exposes the full sha, parents, changed-file count and refs.
export function CommitDetailMeta({ entry }: { readonly entry: GitHistoryEntry }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <section
      className={styles.cmpState}
      aria-label={t("gitClientWindow.history.commitDetailsAria")}
    >
      <dl className={styles.cmpFacts}>
        <dt>{t("gitClientWindow.ui.commit")}</dt>
        <dd className="mono">{entry.sha}</dd>
        <dt>{t("gitClientWindow.ui.shortSha")}</dt>
        <dd className="mono">{entry.shortSha}</dd>
        <dt>{t("gitClientWindow.ui.parents")}</dt>
        <dd>{entry.parentCount}</dd>
        <dt>{t("gitClientWindow.ui.changedFilesCount")}</dt>
        <dd>{entry.changedFileCount}</dd>
        <dt>{t("gitClientWindow.ui.refs")}</dt>
        <dd>{entry.refs.length === 0 ? t("gitClientWindow.ui.none") : entry.refs.join(", ")}</dd>
      </dl>
    </section>
  );
}
