"use client";

import { useLocale } from "@/lib/i18n";
import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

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

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import Link from "next/link";
import type {
  MemoryWindowRecord as MemoryRecord,
  PersonalMemoryProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId, MemoryStatus } from "@oscharko-dev/keiko-contracts";
import {
  deleteMemory,
  fetchMemories,
  type MemoryListFilters,
  type MemoryListResponse,
} from "@/lib/memory-api";
import { learnedLabel } from "@/lib/memory-learned-label";
import { sourceKindLabel } from "@/lib/memory-source-label";
import {
  notifyMemoryVaultViewChange,
  subscribeMemoryVaultViewChanges,
} from "@/lib/memory-vault-view-changes";

import { helpTarget } from "../../components/desktop/help/helpTarget";
import { NATIVE_BLOCK_STYLE } from "../../components/desktop/native-element-styles";
import { explainMemoryFailure, isChangedElsewhere } from "./memory-failure";
import { MemoryProfile } from "./MemoryProfile";
import { DeleteAllMemories } from "./DeleteAllMemories";
import { MemoryEvidence } from "./MemoryEvidence";
import { MemorySearch } from "./MemorySearch";
import { useMemoryRowFocus, type MemoryRowFocus } from "./use-memory-row-focus";
import styles from "./MemoryList.module.css";

// What Keiko knows and what it holds back unused. Superseded, archived, forgotten and rejected
// records are history, not knowledge.
const LISTED_STATUSES = ["accepted", "proposed"] as const;
// Earlier records include historical values a question about the past can still retrieve.
const EARLIER_STATUSES = ["superseded", "archived", "conflicted", "expired", "rejected"] as const;
// One page of entries; "Show more" loads the next with the list route's limit and offset.
const PAGE_SIZE = 50;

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

interface DeletableMemoryRowProps {
  readonly record: MemoryRecord;
  readonly busyId: string | null;
  readonly onDelete: (record: MemoryRecord) => void;
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly t: I18nTranslate;
}

interface MemoryRowProps extends DeletableMemoryRowProps {
  readonly onOpenDetail?: ((id: string) => void) | undefined;
}

function DeleteButton({
  record,
  busyId,
  onDelete,
  t,
}: Pick<DeletableMemoryRowProps, "record" | "busyId" | "onDelete" | "t">): ReactNode {
  const disabled = busyId !== null;
  return (
    <button
      type="button"
      className="lk-btn lk-btn-danger mc-row-delete"
      aria-disabled={disabled}
      aria-busy={busyId === record.id}
      aria-label={t("memoria.deleteEntry", { preview: bodyPreview(record.body) })}
      {...helpTarget("memoria.deleteRecord")}
      onClick={() => {
        if (!disabled) onDelete(record);
      }}
    >
      {t("memoria.deleteRecord")}
    </button>
  );
}

function unusedNote(
  status: MemoryStatus,
): "memoria.unusedNote" | "memoria.replacedNote" | "memoria.earlierNote" {
  if (status === "proposed") return "memoria.unusedNote";
  return status === "superseded" ? "memoria.replacedNote" : "memoria.earlierNote";
}

// Held proposals and earlier entries keep their provenance and evidence. A person can delete them.
function UnusedRow({
  record,
  busyId,
  onDelete,
  registerRow,
  t,
}: DeletableMemoryRowProps): ReactNode {
  const locale = useLocale();
  return (
    <li className="mc-row-item mc-row-unused" data-status={record.status}>
      <div className="mc-row mc-row-static">
        <MemoryRowScaffold
          body={record.body}
          metadata={
            <>
              <span className="mc-row-learned">
                {learnedLabel(record.provenance, t, locale, record.sourceChatTitle)}
              </span>
              {record.status === "proposed" ? (
                <span>{t(`memoria.scope.${record.scope.kind}`)}</span>
              ) : null}
              <span className="mc-row-note">{t(unusedNote(record.status))}</span>
            </>
          }
          trailing={null}
        />
      </div>
      <MemoryEvidence
        evidence={record.provenance.evidenceSpan}
        preview={bodyPreview(record.body)}
      />
      <span ref={(node) => registerRow(record.id, node)}>
        <DeleteButton record={record} busyId={busyId} onDelete={onDelete} t={t} />
      </span>
    </li>
  );
}

function MemoryRow(props: MemoryRowProps): ReactNode {
  const { record, busyId, onOpenDetail, onDelete, registerRow, t } = props;
  const locale = useLocale();
  if (record.status !== "accepted") return <UnusedRow {...props} />;
  const row = (
    <MemoryRowScaffold
      body={record.body}
      metadata={
        <>
          <span className="mc-row-learned">
            {learnedLabel(record.provenance, t, locale, record.sourceChatTitle)}
          </span>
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
      <DeleteButton record={record} busyId={busyId} onDelete={onDelete} t={t} />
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
  readonly showEmpty: boolean;
  readonly busyId: string | null;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  readonly onDelete: (record: MemoryRecord) => void;
  readonly onRetry: () => void;
  readonly registerRow: (id: string, node: HTMLElement | null) => void;
  readonly t: I18nTranslate;
}

function MemoryRows({
  memories,
  proposals,
  ...props
}: MemoryListBodyProps & { readonly proposals: boolean }): ReactNode {
  const rows = memories.filter((record) => (record.status === "proposed") === proposals);
  if (rows.length === 0) return null;
  const label = props.t(proposals ? "memoria.notUsed" : "memoria.memoryList");
  return (
    <>
      {proposals && <h2 className="lk-section-head">{label}</h2>}
      <ul aria-label={label} className="mc-list" data-loading={props.loading ? "true" : "false"}>
        {rows.map((record) => (
          <MemoryRow
            key={record.id}
            record={record}
            busyId={props.busyId}
            onOpenDetail={props.onOpenDetail}
            onDelete={props.onDelete}
            registerRow={props.registerRow}
            t={props.t}
          />
        ))}
      </ul>
    </>
  );
}

function MemoryListBody(props: MemoryListBodyProps): ReactNode {
  const { loading, error, memories, hasQuery, showEmpty, t, onRetry } = props;
  return (
    <MemoryListState
      loading={loading}
      hasItems={memories.length > 0}
      error={error}
      loadingLabel={t("memoria.loadingMemories")}
      retryLabel={t("memoria.retry")}
      loadingIsStatus
      emptyState={showEmpty && <EmptyState hasQuery={hasQuery} t={t} />}
      onRetry={onRetry}
    >
      <MemoryRows {...props} proposals={false} />
      <MemoryRows {...props} proposals />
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

function listFocusTarget(
  row: HTMLElement | undefined,
  fallback: HTMLElement | null,
): HTMLElement | null {
  const focusable = row?.matches("button, a") === true ? row : row?.querySelector("button");
  return focusable ?? fallback;
}

export interface MemoryListContentProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly fetchMemoriesImpl?: typeof fetchMemories | undefined;
  readonly deleteMemoryImpl?: typeof deleteMemory | undefined;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  readonly onOpenJournal?: (() => void) | undefined;
  readonly showWorkspaceBackLink?: boolean;
  readonly memoryControl?: ReactNode;
}

// A row whose text is not vouched for shows neither its excerpt, its source quote nor its source
// chat's title: all are the vault's words, so they are hidden and shown again together (#4698 review). The row and its
// navigation stay.
function withoutShownText(record: MemoryRecord, contentUnavailable: string): MemoryRecord {
  const { evidenceSpan: _quote, ...provenance } = record.provenance;
  const { sourceChatTitle: _title, ...rest } = record;
  return { ...rest, body: contentUnavailable, provenance };
}

function hideAllContent(
  setMemories: Dispatch<SetStateAction<readonly MemoryRecord[]>>,
  setProfile: Dispatch<SetStateAction<ProfileEntries>>,
  contentUnavailable: string,
): void {
  setMemories((current) => current.map((record) => withoutShownText(record, contentUnavailable)));
  setProfile((current) => current.map((entry) => ({ ...entry, text: contentUnavailable })));
}

// What the vault says changed elsewhere (another window, a chat) shows here without a click: a
// removed entry leaves at once, an edited one hides its stale text, then the list reloads.
function useVaultViewSync(
  setMemories: Dispatch<SetStateAction<readonly MemoryRecord[]>>,
  setProfile: Dispatch<SetStateAction<ProfileEntries>>,
  reload: () => void,
  t: I18nTranslate,
): void {
  useEffect(
    () =>
      subscribeMemoryVaultViewChanges((change) => {
        if (change.kind === "cleared" || change.kind === "invalidated") {
          setMemories([]);
          setProfile([]);
          reload();
          return;
        }
        if (change.kind === "changed-elsewhere") {
          // Nothing is known gone: rows, focus and scroll stay, their text waits for the reload.
          hideAllContent(setMemories, setProfile, t("memoria.journal.contentUnavailable"));
          reload();
          return;
        }
        if (change.kind !== "updated") {
          setProfile((current) => current.filter((entry) => !change.ids.includes(entry.memoryId)));
        }
        if (change.kind === "removed") {
          setMemories((current) => current.filter((record) => !change.ids.includes(record.id)));
        } else if (change.kind === "edited") {
          const contentUnavailable = t("memoria.journal.contentUnavailable");
          setMemories((current) =>
            current.map((record) =>
              change.ids.includes(record.id)
                ? withoutShownText(record, contentUnavailable)
                : record,
            ),
          );
        }
        reload();
      }),
    [reload, setMemories, setProfile, t],
  );
}

type ProfileEntries = readonly PersonalMemoryProfileEntryWire[];

interface PagedMemories {
  readonly loadedQuery: string;
  readonly profile: ProfileEntries;
  readonly memories: readonly MemoryRecord[];
  readonly total: number;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly reload: () => void;
  // Loads the next page. `onLoaded` runs with the first new entry's id just before it is shown, so
  // the caller can hand it focus.
  readonly loadMore: (onLoaded: (firstNewId: string) => void) => void;
}

interface NextPageDeps {
  readonly query: string;
  readonly statuses: readonly MemoryStatus[];
  readonly fetchMemoriesImpl: typeof fetchMemories;
  readonly t: I18nTranslate;
  readonly requestSeqRef: RefObject<number>;
  readonly loadedRef: RefObject<number>;
  readonly setMemories: Dispatch<SetStateAction<readonly MemoryRecord[]>>;
  readonly setTotal: Dispatch<SetStateAction<number>>;
  readonly setLoadingMore: Dispatch<SetStateAction<boolean>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
}

function mergeMemoryPage(
  current: readonly MemoryRecord[],
  next: readonly MemoryRecord[],
): readonly MemoryRecord[] {
  const known = new Set(current.map(({ id }) => id));
  return [...current, ...next.filter(({ id }) => !known.has(id))];
}

// The next page, appended below the pages already shown. A newer load makes this one stale.
function useNextPage(deps: NextPageDeps): (onLoaded: (firstNewId: string) => void) => void {
  const { query, statuses, fetchMemoriesImpl, t, requestSeqRef, loadedRef } = deps;
  const { setMemories, setTotal, setLoadingMore, setError } = deps;
  return useCallback(
    (onLoaded: (firstNewId: string) => void): void => {
      const seq = requestSeqRef.current;
      setLoadingMore(true);
      fetchMemoriesImpl({ query, status: statuses, limit: PAGE_SIZE, offset: loadedRef.current })
        .then((res) => {
          if (seq !== requestSeqRef.current) return;
          const first = res.memories[0];
          if (first !== undefined) {
            reportMemoryWindowAction("page extended");
            onLoaded(first.id);
          }
          setMemories((current) => mergeMemoryPage(current, res.memories));
          setTotal(res.total);
        })
        .catch((err: unknown) => {
          if (seq === requestSeqRef.current) setError(explainMemoryFailure(err, "load", t));
        })
        .finally(() => {
          if (seq === requestSeqRef.current) setLoadingMore(false);
        });
    },
    [
      fetchMemoriesImpl,
      query,
      statuses,
      t,
      requestSeqRef,
      loadedRef,
      setMemories,
      setTotal,
      setLoadingMore,
      setError,
    ],
  );
}

interface PageSetters {
  readonly appliedQuery: RefObject<string>;
  readonly setProfile: Dispatch<SetStateAction<ProfileEntries>>;
  readonly setMemories: Dispatch<SetStateAction<readonly MemoryRecord[]>>;
  readonly setTotal: Dispatch<SetStateAction<number>>;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setLoadingMore: Dispatch<SetStateAction<boolean>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
}

// A reload can cover more rows than the route returns per request. Follow its actual offset
// while this is still the current request, retaining the number of entries the person opened.
async function reloadVisiblePages(
  fetchPage: typeof fetchMemories,
  filters: MemoryListFilters,
  current: () => boolean,
): Promise<MemoryListResponse> {
  const first = await fetchPage(filters);
  const target = Math.min(filters.limit ?? PAGE_SIZE, first.total);
  const rows = new Map(first.memories.map((record) => [record.id, record]));
  let offset = first.memories.length;
  let total = first.total;
  while (offset > 0 && offset < Math.min(total, target) && current()) {
    const next = await fetchPage({ ...filters, limit: target - offset, offset });
    if (next.offset !== offset || next.memories.length === 0) break;
    for (const record of next.memories) rows.set(record.id, record);
    offset += next.memories.length;
    total = next.total;
  }
  return { ...first, total, memories: [...rows.values()] };
}

// Monotonic request guard (GEN-PERF-WIDGET-003): the debounced query still lets a slower earlier
// request resolve after a newer one; drop any response that is not the latest so a stale,
// out-of-order result can never clobber the current list.
function useFirstPageLoader(
  fetchMemoriesImpl: typeof fetchMemories,
  t: I18nTranslate,
  requestSeqRef: RefObject<number>,
  setters: PageSetters,
): (filters: MemoryListFilters) => Promise<void> {
  const { appliedQuery, setProfile, setMemories, setTotal, setLoading, setLoadingMore, setError } =
    setters;
  return useCallback(
    async (filters: MemoryListFilters): Promise<void> => {
      const seq = (requestSeqRef.current += 1);
      setLoading(true);
      setLoadingMore(false);
      setError(null);
      try {
        const res = await reloadVisiblePages(
          fetchMemoriesImpl,
          filters,
          () => seq === requestSeqRef.current,
        );
        if (seq !== requestSeqRef.current) return;
        appliedQuery.current = filters.query ?? "";
        setProfile(res.profile ?? []);
        setMemories(res.memories);
        setTotal(res.total);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(explainMemoryFailure(err, "load", t));
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [
      appliedQuery,
      fetchMemoriesImpl,
      t,
      setProfile,
      requestSeqRef,
      setMemories,
      setTotal,
      setLoading,
      setLoadingMore,
      setError,
    ],
  );
}

function usePagedMemories(
  query: string,
  statuses: readonly MemoryStatus[],
  fetchMemoriesImpl: typeof fetchMemories,
  t: I18nTranslate,
): PagedMemories {
  const [profile, setProfile] = useState<ProfileEntries>([]);
  const [memories, setMemories] = useState<readonly MemoryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const appliedQuery = useRef(query);
  const loadedRef = useRef(0);
  loadedRef.current = memories.length;

  const requestSeqRef = useRef(0);
  const load = useFirstPageLoader(fetchMemoriesImpl, t, requestSeqRef, {
    appliedQuery,
    setProfile,
    setMemories,
    setTotal,
    setLoading,
    setLoadingMore,
    setError,
  });
  // A reload keeps the pages already shown, so a delete does not collapse the list to page one.
  const reload = useCallback((): void => {
    void load({
      query,
      status: statuses,
      limit: appliedQuery.current === query ? Math.max(PAGE_SIZE, loadedRef.current) : PAGE_SIZE,
      offset: 0,
    });
  }, [load, query, statuses]);
  const loadMore = useNextPage({
    query,
    statuses,
    fetchMemoriesImpl,
    t,
    requestSeqRef,
    loadedRef,
    setMemories,
    setTotal,
    setLoadingMore,
    setError,
  });

  useEffect(reload, [reload]);
  useVaultViewSync(setMemories, setProfile, reload, t);
  const page = { profile, memories, total, loading, loadingMore, error };
  return { ...page, loadedQuery: appliedQuery.current, reload, loadMore };
}

// Deleting is direct: no confirmation. The neighbour that takes focus is chosen before the row is
// gone; a failed delete keeps the row and says so in a plain sentence.
function useRowDelete(
  memories: readonly MemoryRecord[],
  deleteMemoryImpl: typeof deleteMemory,
  focus: MemoryRowFocus,
  t: I18nTranslate,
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
      deleteMemoryImpl(record.id as MemoryId, undefined, record.updatedAt)
        .catch((err: unknown) => {
          clearRequest();
          setDeleteError(explainMemoryFailure(err, "delete", t));
          // Changed elsewhere: show what is there now.
          if (isChangedElsewhere(err)) {
            notifyMemoryVaultViewChange({ kind: "updated", ids: [record.id] });
          }
        })
        .finally(() => {
          setBusyId(null);
        });
    },
    [busyId, clearRequest, deleteMemoryImpl, memories, requestFocus, t],
  );
  return { busyId, deleteError, onDelete };
}

interface MemoryEntriesProps {
  readonly showProfile?: boolean;
  readonly searchPending?: boolean;
  readonly query: string;
  readonly statuses: readonly MemoryStatus[];
  readonly fetchMemoriesImpl: typeof fetchMemories;
  readonly deleteMemoryImpl: typeof deleteMemory;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
  // Takes focus when the last entry of this list is deleted.
  readonly fallbackRef: RefObject<HTMLElement | null>;
  readonly label: string;
}

// The count line for screen readers and the one delete failure, kept out of the list itself.
function EntriesStatus({
  countText,
  deleteError,
}: {
  readonly countText: string | null;
  readonly deleteError: string | null;
}): ReactNode {
  return (
    <>
      {/* Compact live region instead of aria-live on the whole list section: announcing every
          inserted row flooded screen readers after each change (uiux-fix F035). <output> is the
          native status live region (S6819); NATIVE_BLOCK_STYLE restores the block box the <p>
          had, since `.visually-hidden` declares no display of its own (#2721). */}
      <output className="visually-hidden" style={NATIVE_BLOCK_STYLE}>
        {countText}
      </output>
      {deleteError === null ? null : (
        <p role="alert" className="lk-alert">
          {deleteError}
        </p>
      )}
    </>
  );
}

function ShowMore({
  countText,
  busy,
  onMore,
  t,
}: {
  readonly countText: string;
  readonly busy: boolean;
  readonly onMore: () => void;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="mc-more">
      <p className="mc-count">{countText}</p>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-disabled={busy}
        aria-busy={busy}
        onClick={() => {
          if (!busy) onMore();
        }}
      >
        {t("memoria.more")}
      </button>
    </div>
  );
}

function memoryCountLabel(
  shown: number,
  total: number,
  profileCount: number,
  t: I18nTranslate,
): string {
  const count = profileCount + shown;
  if (shown < total)
    return t("memoria.memoriesShown", { shown: count, total: total + profileCount });
  return count === 1 ? t("memoria.memoryFound") : t("memoria.memoriesFound", { count });
}

function MemoryEntriesPane({
  listRef,
  label,
  total,
  loadingMore,
  countText,
  onMore,
  ...body
}: MemoryListBodyProps & {
  readonly listRef: RefObject<HTMLElement | null>;
  readonly label: string;
  readonly total: number;
  readonly loadingMore: boolean;
  readonly countText: string;
  readonly onMore: () => void;
}): ReactNode {
  return (
    <section ref={listRef} aria-label={label} aria-busy={body.loading}>
      <MemoryListBody {...body} />
      {body.memories.length < total && !body.loading && (
        <ShowMore countText={countText} busy={loadingMore} onMore={onMore} t={body.t} />
      )}
    </section>
  );
}

function visibleMemoryPage(
  data: PagedMemories,
  query: string,
  searchPending: boolean,
): PagedMemories {
  if (searchPending || data.loadedQuery !== query) {
    return { ...data, memories: [], profile: [], total: 0, loading: data.error === null };
  }
  return data.error === null ? data : { ...data, profile: [] };
}

// One paged list of entries with its count line, delete and "Show more".
function MemoryEntries(props: MemoryEntriesProps): ReactNode {
  const {
    query,
    statuses,
    onOpenDetail,
    label,
    searchPending = false,
    showProfile = false,
  } = props;
  const { fetchMemoriesImpl, deleteMemoryImpl, fallbackRef } = props;
  const t = useTranslate();
  const data = usePagedMemories(query, statuses, fetchMemoriesImpl, t);
  const focus = useMemoryRowFocus(data.memories, fallbackRef, listFocusTarget);
  const { busyId, deleteError, onDelete } = useRowDelete(data.memories, deleteMemoryImpl, focus, t);
  const listRef = useRef<HTMLElement | null>(null);
  useReloadWhenShownAgain(listRef, data.reload);
  const page = visibleMemoryPage(data, query, searchPending);
  const profile = showProfile && query.trim() === "" ? page.profile : [];
  const countText = memoryCountLabel(page.memories.length, page.total, profile.length, t);

  return (
    <>
      {showProfile && (
        <MemoryProfile entries={profile} onOpenDetail={onOpenDetail} fallbackRef={fallbackRef} />
      )}
      <EntriesStatus
        countText={page.loading || page.error !== null ? null : countText}
        deleteError={deleteError}
      />
      <MemoryEntriesPane
        {...page}
        listRef={listRef}
        label={label}
        countText={countText}
        hasQuery={query.trim().length > 0}
        showEmpty={profile.length === 0}
        busyId={busyId}
        onOpenDetail={onOpenDetail}
        onDelete={onDelete}
        onRetry={data.reload}
        onMore={() => data.loadMore(focus.requestFocus)}
        registerRow={focus.registerRow}
        t={t}
      />
    </>
  );
}

// Earlier entries are collapsed and loaded only when opened, so a person can
// still see and delete everything Keiko stores about them without the list carrying history.
function EarlierEntries(
  props: Omit<MemoryEntriesProps, "statuses" | "fallbackRef" | "label">,
): ReactNode {
  const t = useTranslate();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const regionId = useId();
  return (
    <div className="mc-earlier">
      <button
        ref={toggleRef}
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => {
          if (!open) reportMemoryWindowAction("earlier entries opened");
          setOpen((current) => !current);
        }}
      >
        {t("memoria.earlier.title")}
      </button>
      <div id={regionId} hidden={!open}>
        {open ? (
          <MemoryEntries
            {...props}
            statuses={EARLIER_STATUSES}
            fallbackRef={toggleRef}
            label={t("memoria.earlier.title")}
          />
        ) : null}
      </div>
    </div>
  );
}

function MemoryListHeader({
  headingRef,
  showWorkspaceBackLink,
  onOpenJournal,
  memoryControl,
  t,
}: {
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly showWorkspaceBackLink: boolean;
  readonly onOpenJournal?: (() => void) | undefined;
  readonly memoryControl?: ReactNode;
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
        {memoryControl}
        {onOpenJournal === undefined ? (
          <Link
            href="/memoriaviva/journal"
            className="lk-btn lk-btn-ghost lk-btn-lg"
            {...helpTarget("memoria.journal.open")}
          >
            {t("memoria.journal.open")}
          </Link>
        ) : (
          <button
            type="button"
            className="lk-btn lk-btn-ghost lk-btn-lg"
            onClick={onOpenJournal}
            {...helpTarget("memoria.journal.open")}
          >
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
  memoryControl,
}: MemoryListContentProps): ReactNode {
  const t = useTranslate();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [searchPending, setSearchPending] = useState(false);
  const entries = { query, searchPending, fetchMemoriesImpl, deleteMemoryImpl, onOpenDetail };
  return (
    <>
      <MemoryListHeader
        headingRef={headingRef}
        showWorkspaceBackLink={showWorkspaceBackLink}
        onOpenJournal={onOpenJournal}
        memoryControl={memoryControl}
        t={t}
      />
      <MemorySearch
        query={query}
        onDraftChange={(draft) => setSearchPending(draft.trim() !== query.trim())}
        onChange={(next) => {
          setSearchPending(false);
          onQueryChange(next);
        }}
      />
      <div className={styles.cmpEntries}>
        <MemoryEntries
          {...entries}
          statuses={LISTED_STATUSES}
          showProfile
          fallbackRef={headingRef}
          label={t("memoria.memoryRecords")}
        />
        <EarlierEntries {...entries} />
      </div>
      <DeleteAllMemories />
    </>
  );
}
