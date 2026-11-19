"use client";

import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";

// Issue #211, #4214 — the one place a person sees what Keiko knows. The query is owned by the
// caller (the desktop window holds it in local React state) and passed in as `query` /
// `onQueryChange`; this file has no URL-state sync of its own.
//
// Every entry can be opened (correct, pin, evidence) or deleted straight from the list, with no
// confirmation. An old `proposed` record is shown muted and as not used: it offers delete only and
// is never accepted here.
//
// WCAG: focus-visible rings, aria-live on status regions, role="status" on counters. A deleted row
// hands focus to its neighbour so a keyboard user keeps their place.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import Link from "next/link";
import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import {
  deleteMemory,
  fetchMemories,
  type MemoryListFilters,
  type MemoryListResponse,
} from "@/lib/memory-api";
import { learnedLabel } from "@/lib/memory-learned-label";
import { sourceKindLabel } from "@/lib/memory-source-label";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";

import { NATIVE_BLOCK_STYLE } from "../../components/desktop/native-element-styles";
import { formatError } from "./format-error";
import { MemorySearch } from "./MemorySearch";

// What Keiko knows and what it holds back unused. Superseded, archived, forgotten and rejected
// records are history, not knowledge.
const LISTED_STATUSES = ["accepted", "proposed"] as const;

// ---------------------------------------------------------------------------
// MemoryRow
// ---------------------------------------------------------------------------

export function MemoryRowScaffold({
  body,
  metadata,
  trailing,
}: {
  readonly body: string;
  readonly metadata: ReactNode;
  readonly trailing: ReactNode;
}): ReactNode {
  return (
    <>
      <div className="mc-row-main">
        <span className="mc-row-body" title={body}>
          {body}
        </span>
        <div className="mc-row-meta">{metadata}</div>
      </div>
      {trailing}
    </>
  );
}

function bodyPreview(body: string): string {
  return body.length > 60 ? `${body.slice(0, 60)}…` : body;
}

interface MemoryRowProps {
  readonly record: MemoryRecord;
  readonly busy: boolean;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  readonly onDelete: (record: MemoryRecord) => void;
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly t: I18nTranslate;
}

function DeleteButton({
  record,
  busy,
  onDelete,
  t,
}: Pick<MemoryRowProps, "record" | "busy" | "onDelete" | "t">): ReactNode {
  return (
    <button
      type="button"
      className="lk-btn lk-btn-danger mc-row-delete"
      aria-disabled={busy}
      aria-busy={busy}
      aria-label={t("memoria.deleteEntry", { preview: bodyPreview(record.body) })}
      onClick={() => {
        if (!busy) onDelete(record);
      }}
    >
      {t("memoria.deleteRecord")}
    </button>
  );
}

// An old proposed record: muted, labelled as not used, delete only. Nothing here opens it or
// accepts it.
function UnusedRow({ record, busy, onDelete, registerRow, t }: MemoryRowProps): ReactNode {
  return (
    <li className="mc-row-item mc-row-unused" data-status="proposed">
      <div className="mc-row mc-row-static">
        <MemoryRowScaffold
          body={record.body}
          metadata={<span className="mc-row-note">{t("memoria.unusedNote")}</span>}
          trailing={null}
        />
      </div>
      <span ref={(node) => registerRow(record.id, node)}>
        <DeleteButton record={record} busy={busy} onDelete={onDelete} t={t} />
      </span>
    </li>
  );
}

function MemoryRow(props: MemoryRowProps): ReactNode {
  const { record, busy, onOpenDetail, onDelete, registerRow, t } = props;
  if (record.status === "proposed") return <UnusedRow {...props} />;
  const row = (
    <MemoryRowScaffold
      body={record.body}
      metadata={
        <>
          <span className="mc-row-learned">{learnedLabel(record.provenance, t)}</span>
          <span className="mc-row-source">{sourceKindLabel(record.provenance.sourceKind, t)}</span>
          {record.pinned ? (
            <span className="mc-badge mc-badge-pinned">{t("memoria.pinned")}</span>
          ) : null}
        </>
      }
      trailing={null}
    />
  );
  return (
    <li className="mc-row-item" data-status={record.status}>
      {onOpenDetail === undefined ? (
        <Link
          href={`/memoriaviva/detail?id=${encodeURIComponent(record.id)}`}
          className="mc-row"
          ref={(node) => registerRow(record.id, node)}
        >
          {row}
        </Link>
      ) : (
        <button
          type="button"
          className="mc-row mc-row-button"
          ref={(node) => registerRow(record.id, node)}
          onClick={() => onOpenDetail(record.id)}
        >
          {row}
        </button>
      )}
      <DeleteButton record={record} busy={busy} onDelete={onDelete} t={t} />
    </li>
  );
}

// ---------------------------------------------------------------------------
// EmptyState
// ---------------------------------------------------------------------------

function EmptyState({
  hasQuery,
  t,
}: {
  readonly hasQuery: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div data-testid="memory-empty-state" className="lk-empty">
      <div>
        <p className="lk-empty-title">{t("memoria.noMemoriesFound")}</p>
        <p className="lk-empty-body">
          {hasQuery ? t("memoria.emptyFiltered") : t("memoria.emptyFresh")}
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MemoryListBody
// ---------------------------------------------------------------------------

export function MemoryListState({
  loading,
  hasItems,
  error,
  loadingLabel,
  retryLabel,
  loadingIsStatus = false,
  emptyState,
  onRetry,
  children,
}: {
  readonly loading: boolean;
  readonly hasItems: boolean;
  readonly error: string | null;
  readonly loadingLabel: string;
  readonly retryLabel: string;
  readonly loadingIsStatus?: boolean;
  readonly emptyState: ReactNode;
  readonly onRetry: () => void;
  readonly children: ReactNode;
}): ReactNode {
  if (loading && !hasItems) {
    return loadingIsStatus ? (
      <p role="status" aria-live="polite" className="lk-loading">
        {loadingLabel}
      </p>
    ) : (
      <p className="lk-loading">{loadingLabel}</p>
    );
  }
  if (error !== null) {
    return (
      <div role="alert" aria-live="assertive" className="lk-alert">
        {error}
        <button type="button" className="lk-alert-retry" onClick={onRetry}>
          {retryLabel}
        </button>
      </div>
    );
  }
  return hasItems ? children : emptyState;
}

interface MemoryListBodyProps {
  readonly loading: boolean;
  readonly error: string | null;
  readonly memories: readonly MemoryRecord[];
  readonly hasQuery: boolean;
  readonly busyId: string | null;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  readonly onDelete: (record: MemoryRecord) => void;
  readonly onRetry: () => void;
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly t: I18nTranslate;
}

function MemoryListBody({
  loading,
  error,
  memories,
  hasQuery,
  busyId,
  onOpenDetail,
  onDelete,
  onRetry,
  registerRow,
  t,
}: MemoryListBodyProps): ReactNode {
  return (
    <MemoryListState
      loading={loading}
      hasItems={memories.length > 0}
      error={error}
      loadingLabel={t("memoria.loadingMemories")}
      retryLabel={t("memoria.retry")}
      loadingIsStatus
      emptyState={<EmptyState hasQuery={hasQuery} t={t} />}
      onRetry={onRetry}
    >
      <ul
        aria-label={t("memoria.memoryList")}
        className="mc-list"
        data-loading={loading ? "true" : "false"}
      >
        {memories.map((record) => (
          <MemoryRow
            key={record.id}
            record={record}
            busy={busyId === record.id}
            onOpenDetail={onOpenDetail}
            onDelete={onDelete}
            registerRow={registerRow}
            t={t}
          />
        ))}
      </ul>
    </MemoryListState>
  );
}

// A minimized window stays mounted and hidden (`display: none`). What Keiko learned or forgot while
// it was hidden must show when it is shown again, so the list reloads when its size returns from
// zero (#4206). Ordinary resizing of a shown list does not reload it.
function useReloadWhenShownAgain(target: RefObject<HTMLElement | null>, reload: () => void): void {
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);
  useEffect(() => {
    const element = target.current;
    if (element === null || typeof ResizeObserver === "undefined") return undefined;
    let hidden = false;
    const observer = new ResizeObserver((entries) => {
      const shown = entries.some(
        (entry) => entry.contentRect.width > 0 || entry.contentRect.height > 0,
      );
      if (hidden && shown) reloadRef.current();
      hidden = !shown;
    });
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, [target]);
}

// The row to focus once a deleted row is gone: the next one, else the previous one, else nothing
// (the heading takes focus then).
function neighbourAfterRemoval(
  memories: readonly MemoryRecord[],
  removedId: string,
): string | null {
  const index = memories.findIndex((record) => record.id === removedId);
  const remaining = memories.filter((record) => record.id !== removedId);
  if (remaining.length === 0) return null;
  return remaining[Math.min(Math.max(index, 0), remaining.length - 1)]?.id ?? null;
}

interface ListFocus {
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly requestFocus: (targetId: string | null) => void;
  readonly clearRequest: () => void;
}

function useListFocus(
  memories: readonly MemoryRecord[],
  headingRef: RefObject<HTMLHeadingElement | null>,
): ListFocus {
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const pendingTarget = useRef<string | null | undefined>(undefined);
  const registerRow = useCallback((id: string, node: HTMLElement | null): void => {
    if (node === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, node);
  }, []);
  const requestFocus = useCallback((targetId: string | null): void => {
    pendingTarget.current = targetId;
  }, []);
  const clearRequest = useCallback((): void => {
    pendingTarget.current = undefined;
  }, []);
  useEffect(() => {
    const target = pendingTarget.current;
    if (target === undefined) return;
    pendingTarget.current = undefined;
    const node = target === null ? undefined : rowRefs.current.get(target);
    const focusable = node?.matches("button, a") === true ? node : node?.querySelector("button");
    (focusable ?? headingRef.current)?.focus();
  }, [headingRef, memories]);
  return { registerRow, requestFocus, clearRequest };
}

export interface MemoryListContentProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly fetchMemoriesImpl?: typeof fetchMemories;
  readonly deleteMemoryImpl?: typeof deleteMemory;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  readonly onOpenJournal?: (() => void) | undefined;
  readonly showWorkspaceBackLink?: boolean;
}

// What the vault says changed elsewhere (another window, a chat) shows here without a click: a
// removed entry leaves at once, an edited one hides its stale text, then the list reloads.
function useVaultViewSync(
  setMemories: Dispatch<SetStateAction<readonly MemoryRecord[]>>,
  reload: () => void,
  t: I18nTranslate,
): void {
  useEffect(
    () =>
      subscribeMemoryVaultViewChanges((change) => {
        if (change.kind === "removed") {
          setMemories((current) => current.filter((record) => !change.ids.includes(record.id)));
        } else if (change.kind === "edited") {
          const contentUnavailable = t("memoria.journal.contentUnavailable");
          setMemories((current) =>
            current.map((record) =>
              change.ids.includes(record.id) ? { ...record, body: contentUnavailable } : record,
            ),
          );
        }
        reload();
      }),
    [reload, setMemories, t],
  );
}

function useMemoryListData(
  query: string,
  fetchMemoriesImpl: typeof fetchMemories,
  t: I18nTranslate,
): {
  readonly memories: readonly MemoryRecord[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => void;
} {
  const [memories, setMemories] = useState<readonly MemoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Monotonic request guard (GEN-PERF-WIDGET-003): the debounced query still lets a slower earlier
  // request resolve after a newer one; drop any response that is not the latest so a stale,
  // out-of-order result can never clobber the current list.
  const requestSeqRef = useRef(0);
  const load = useCallback(
    async (filters: MemoryListFilters): Promise<void> => {
      const seq = (requestSeqRef.current += 1);
      setLoading(true);
      setError(null);
      try {
        const res: MemoryListResponse = await fetchMemoriesImpl(filters);
        if (seq !== requestSeqRef.current) return;
        setMemories(res.memories);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(formatError(err));
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [fetchMemoriesImpl],
  );
  const reload = useCallback((): void => {
    void load({ query, status: LISTED_STATUSES });
  }, [load, query]);

  useEffect(reload, [reload]);
  useVaultViewSync(setMemories, reload, t);
  return { memories, loading, error, reload };
}

// Deleting is direct: no confirmation. The neighbour that takes focus is chosen before the row is
// gone; a failed delete keeps the row and says so.
function useRowDelete(
  memories: readonly MemoryRecord[],
  deleteMemoryImpl: typeof deleteMemory,
  focus: ListFocus,
): {
  readonly busyId: string | null;
  readonly deleteError: string | null;
  readonly onDelete: (record: MemoryRecord) => void;
} {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const { requestFocus, clearRequest } = focus;
  const onDelete = useCallback(
    (record: MemoryRecord): void => {
      if (busyId !== null) return;
      setBusyId(record.id);
      setDeleteError(null);
      requestFocus(neighbourAfterRemoval(memories, record.id));
      deleteMemoryImpl(record.id as MemoryId)
        .catch((err: unknown) => {
          clearRequest();
          setDeleteError(formatError(err));
        })
        .finally(() => {
          setBusyId(null);
        });
    },
    [busyId, clearRequest, deleteMemoryImpl, memories, requestFocus],
  );
  return { busyId, deleteError, onDelete };
}

function MemoryListHeader({
  headingRef,
  showWorkspaceBackLink,
  onOpenJournal,
  t,
}: {
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly showWorkspaceBackLink: boolean;
  readonly onOpenJournal?: (() => void) | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <header className="lk-header">
      <h1 className="lk-title" ref={headingRef} tabIndex={-1}>
        MemoriaViva
      </h1>
      <div className="mc-view-actions">
        {/* Declared exit back to the desktop shell — the memoriaviva routes
            live outside the workspace and had no way back (uiux-fix F035). */}
        {showWorkspaceBackLink ? (
          <Link href="/" className="lk-btn lk-btn-ghost lk-btn-lg">
            {t("memoria.backToWorkspace")}
          </Link>
        ) : null}
        {onOpenJournal === undefined ? (
          <Link href="/memoriaviva/journal" className="lk-btn lk-btn-ghost lk-btn-lg">
            {t("memoria.journal.open")}
          </Link>
        ) : (
          <button type="button" className="lk-btn lk-btn-ghost lk-btn-lg" onClick={onOpenJournal}>
            {t("memoria.journal.open")}
          </button>
        )}
      </div>
    </header>
  );
}

export function MemoryListContent({
  query,
  onQueryChange,
  fetchMemoriesImpl = fetchMemories,
  deleteMemoryImpl = deleteMemory,
  onOpenDetail,
  onOpenJournal,
  showWorkspaceBackLink = true,
}: MemoryListContentProps): ReactNode {
  const t = useTranslate();
  const { memories, loading, error, reload } = useMemoryListData(query, fetchMemoriesImpl, t);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focus = useListFocus(memories, headingRef);
  const { busyId, deleteError, onDelete } = useRowDelete(memories, deleteMemoryImpl, focus);

  const listRef = useRef<HTMLElement | null>(null);
  useReloadWhenShownAgain(listRef, reload);

  return (
    <>
      <MemoryListHeader
        headingRef={headingRef}
        showWorkspaceBackLink={showWorkspaceBackLink}
        onOpenJournal={onOpenJournal}
        t={t}
      />

      <MemorySearch query={query} onChange={onQueryChange} />

      {/* Compact live region instead of aria-live on the whole list section —
          announcing every inserted row flooded screen readers after each
          change (uiux-fix F035). <output> is the native status live
          region (S6819); NATIVE_BLOCK_STYLE restores the block box the <p> had,
          since `.visually-hidden` declares no display of its own (#2721). */}
      <output className="visually-hidden" style={NATIVE_BLOCK_STYLE}>
        {!loading && error === null ? t("memoria.memoriesFound", { count: memories.length }) : null}
      </output>

      {deleteError === null ? null : (
        <p role="alert" className="lk-alert">
          {deleteError}
        </p>
      )}

      <section
        ref={listRef}
        aria-label={t("memoria.memoryRecords")}
        aria-busy={loading}
        className="mc-list-scroll"
      >
        <MemoryListBody
          loading={loading}
          error={error}
          memories={memories}
          hasQuery={query.trim().length > 0}
          busyId={busyId}
          onOpenDetail={onOpenDetail}
          onDelete={onDelete}
          onRetry={reload}
          registerRow={focus.registerRow}
          t={t}
        />
      </section>
    </>
  );
}
