"use client";

import { measureMemoryWindowAction } from "@/lib/memory-window-diagnostics";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import { fetchRecentCaptures, forgetMemory, type MemoryRecentCapture } from "@/lib/memory-api";

import { MemoryListState, MemoryRowScaffold } from "./MemoryList";
import { explainMemoryFailure, isChangedElsewhere } from "./memory-failure";
import { sourceKindLabel } from "@/lib/memory-source-label";
import {
  notifyMemoryVaultViewChange,
  subscribeMemoryVaultViewChanges,
} from "@/lib/memory-vault-view-changes";
import styles from "./MemoryJournal.module.css";

// A refusal and a forget name no record: nothing was kept, or it is gone.
type RecordFreeOutcome = "rejected" | "forgotten";

interface PersistedJournalCapture extends MemoryRecentCapture {
  readonly outcome: Exclude<MemoryRecentCapture["outcome"], RecordFreeOutcome>;
  readonly memoryId: MemoryId;
}

type RecordFreeJournalCapture = MemoryRecentCapture & { readonly outcome: RecordFreeOutcome };
type JournalCapture = PersistedJournalCapture | RecordFreeJournalCapture;

function isRecordFree(capture: JournalCapture): capture is RecordFreeJournalCapture {
  return capture.outcome === "rejected" || capture.outcome === "forgotten";
}

interface JournalRowState {
  readonly capture: JournalCapture;
}

interface JournalLoadState {
  readonly rows: readonly JournalRowState[];
  readonly loading: boolean;
  readonly error: string | null;
}

// Mirrors memory-consolidation-handlers.ts's DEFAULT_MAX_AGE_MS: bounding the query keeps the
// server's audit-ledger replay (memory-capture-projection.ts) from growing with total ledger size
// on every Journal load instead of with the visible history window.
const JOURNAL_HISTORY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

interface MemoryJournalProps {
  readonly onBack: () => void;
  readonly fetchRecentCapturesImpl?: typeof fetchRecentCaptures | undefined;
  readonly forgetMemoryImpl?: typeof forgetMemory | undefined;
}

function isJournalCapture(capture: MemoryRecentCapture): capture is JournalCapture {
  return (
    capture.outcome === "rejected" ||
    capture.outcome === "forgotten" ||
    capture.memoryId !== undefined
  );
}

// Non-rejected rows key by memoryId, matching JournalRow's own registerRow/key usage below.
// Rejected captures have no memoryId; eventId is the server-minted per-decision UUID (present on
// every projected decision, see memory-capture-projection.ts) and is the only value guaranteed
// unique across two rejected decisions that share the same turn occurredAt/mode/reason — the
// previous occurredAt/mode/reason-derived fallback could collide.
function journalCaptureKey(capture: JournalCapture): string {
  return capture.memoryId ?? capture.eventId;
}

export function orderJournalCaptures(
  captures: readonly MemoryRecentCapture[],
): readonly JournalCapture[] {
  return captures
    .filter(isJournalCapture)
    .slice()
    .sort((left, right) => right.occurredAt - left.occurredAt);
}

// A person reads why Keiko kept, refused or forgot something, not a policy code (#4206). Unknown
// codes, such as one a newer server adds, read as Keiko's rules.
const REASON_KEYS: Readonly<Record<string, WidgetMessageKey>> = {
  "credential-shape": "memoria.journal.why.credential",
  "private-credential-path": "memoria.journal.why.credential",
  "provider-base-url": "memoria.journal.why.credential",
  "customer-identifier": "memoria.journal.why.identifier",
  "personal-identifier": "memoria.journal.why.identifier",
  "sensitive-memory-requires-approval": "memoria.journal.why.confidential",
  "restricted-sensitivity": "memoria.journal.why.confidential",
  "third-party": "memoria.journal.why.thirdParty",
  "denied-category": "memoria.journal.why.protectedTopic",
  "denied-content": "memoria.journal.why.protectedTopic",
  "instruction-override": "memoria.journal.why.instruction",
  "suppressed-by-forget": "memoria.journal.why.forgottenBefore",
  "suppressed-by-rejection": "memoria.journal.why.forgottenBefore",
  "forgotten-by-person": "memoria.journal.why.forgotten",
  "governance-auto-accepted": "memoria.journal.why.kept",
  "captured-by-policy": "memoria.journal.why.kept",
  "governance-promotion-deferred": "memoria.journal.why.unsure",
  "operator-restriction": "memoria.journal.why.operatorRestriction",
  "mode-restriction": "memoria.journal.why.modeRestriction",
  "unattested-recap": "memoria.journal.why.unverifiedVoice",
};

function reasonLabel(capture: JournalCapture, t: I18nTranslate): string {
  return t(REASON_KEYS[capture.reason] ?? "memoria.journal.why.rules");
}

function surfaceLabel(capture: JournalCapture, t: I18nTranslate): string {
  const { provenance } = capture;
  if (provenance.forgetterSurface === "memory-center")
    return t("memoria.journal.surface.memoryWindow");
  if (provenance.forgetterSurface === "chat-statement") return t("memoria.surface.plain");
  if (provenance.sourceSurface !== undefined)
    return t(`memoria.surface.${provenance.sourceSurface}`);
  return provenance.initiatorSurface === "voice" ? t("memoria.journal.surface.voice") : "";
}

// A capture whose record still waits as `proposed` is one Keiko does not use: nobody approves a
// memory any more, so the Journal marks it as unused and offers delete only.
function isUnused(capture: JournalCapture): boolean {
  if (isRecordFree(capture)) return false;
  return (capture.currentStatus ?? capture.outcome) === "proposed";
}

function captureTime(occurredAt: number): string {
  const date = new Date(occurredAt);
  return Number.isNaN(date.getTime()) ? "—" : date.toISOString();
}

function JournalMetadata({
  capture,
  t,
}: {
  readonly capture: JournalCapture;
  readonly t: I18nTranslate;
}): ReactNode {
  const surface = surfaceLabel(capture, t);
  return (
    <>
      {isUnused(capture) ? <span>{t("memoria.unusedNote")}</span> : null}
      <span>
        {surface.length === 0
          ? t("memoria.journal.surface.unknown")
          : t("memoria.journal.surface", { surface })}
      </span>
      {capture.outcome === "forgotten" ? null : (
        <span>
          {t("memoria.journal.source", {
            source: sourceKindLabel(capture.provenance.sourceKind, t),
          })}
        </span>
      )}
      {isUnused(capture) ? null : (
        <span data-reason={capture.reason}>
          {t("memoria.journal.reason", { reason: reasonLabel(capture, t) })}
        </span>
      )}
      <time dateTime={captureTime(capture.occurredAt)}>
        {t("memoria.journal.capturedAt", { time: captureTime(capture.occurredAt) })}
      </time>
    </>
  );
}

interface JournalActionsProps {
  readonly capture: PersistedJournalCapture;
  readonly busyId: string | null;
  readonly onForget: (capture: PersistedJournalCapture) => void;
  readonly t: I18nTranslate;
}

function JournalActions({ capture, busyId, onForget, t }: JournalActionsProps): ReactNode {
  if (capture.currentUpdatedAt === undefined) return null;
  return (
    <div className={styles.mvJournalTrailing}>
      <div className={styles.mvJournalActions}>
        <button
          type="button"
          className="lk-btn lk-btn-danger"
          aria-disabled={busyId !== null}
          onClick={() => {
            if (busyId === null) onForget(capture);
          }}
        >
          {busyId === capture.memoryId
            ? t("memoria.journal.forgetting")
            : t("memoria.journal.forget")}
        </button>
      </div>
    </div>
  );
}

interface JournalRowProps extends JournalActionsProps {
  readonly registerRow: (id: string, node: HTMLLIElement | null) => void;
}

interface RecordFreeJournalRowProps {
  readonly capture: RecordFreeJournalCapture;
  readonly registerRow: (id: string, node: HTMLLIElement | null) => void;
  readonly t: I18nTranslate;
}

function RecordFreeJournalRow({ capture, registerRow, t }: RecordFreeJournalRowProps): ReactNode {
  const key = journalCaptureKey(capture);
  const forgotten = capture.outcome === "forgotten";
  return (
    <li
      ref={(node) => registerRow(key, node)}
      className={`mc-row ${styles.mvJournalRow}`}
      data-testid="memory-journal-row"
      data-outcome={capture.outcome}
      data-created-at={String(capture.occurredAt)}
      tabIndex={-1}
    >
      <MemoryRowScaffold
        body={t(forgotten ? "memoria.journal.forgottenBody" : "memoria.journal.refusedBody")}
        metadata={<JournalMetadata capture={capture} t={t} />}
        trailing={
          <div className={styles.mvJournalTrailing}>
            <span className={styles.mvJournalIndicator}>
              {t(
                forgotten
                  ? "memoria.journal.indicator.forgotten"
                  : "memoria.journal.indicator.refused",
              )}
            </span>
          </div>
        }
      />
    </li>
  );
}

function JournalRow({ capture, busyId, onForget, registerRow, t }: JournalRowProps): ReactNode {
  const body = capture.bodyExcerpt ?? t("memoria.journal.contentUnavailable");
  return (
    <li
      ref={(node) => registerRow(capture.memoryId, node)}
      className={`mc-row ${styles.mvJournalRow}${isUnused(capture) ? " mc-row-unused" : ""}`}
      data-testid="memory-journal-row"
      data-memory-id={capture.memoryId}
      data-outcome={capture.outcome}
      data-unused={String(isUnused(capture))}
      data-created-at={String(capture.occurredAt)}
      tabIndex={-1}
    >
      <MemoryRowScaffold
        body={body}
        metadata={<JournalMetadata capture={capture} t={t} />}
        trailing={<JournalActions capture={capture} busyId={busyId} onForget={onForget} t={t} />}
      />
    </li>
  );
}

interface JournalBodyProps {
  readonly state: JournalLoadState;
  readonly forgetBusyId: string | null;
  readonly onRetry: () => void;
  readonly onForget: (capture: PersistedJournalCapture) => void;
  readonly registerRow: (id: string, node: HTMLLIElement | null) => void;
  readonly t: I18nTranslate;
}

function JournalBody(props: JournalBodyProps): ReactNode {
  const { state, onRetry, t } = props;
  return (
    <MemoryListState
      loading={state.loading}
      hasItems={state.rows.length > 0}
      error={state.error}
      loadingLabel={t("memoria.journal.loading")}
      retryLabel={t("memoria.retry")}
      emptyState={
        <div data-testid="memory-journal-empty" className="lk-empty">
          <div>
            <p className="lk-empty-title">{t("memoria.journal.emptyTitle")}</p>
            <p className="lk-empty-body">{t("memoria.journal.emptyBody")}</p>
          </div>
        </div>
      }
      onRetry={onRetry}
    >
      <JournalRows {...props} />
    </MemoryListState>
  );
}

type JournalRowsProps = Omit<JournalBodyProps, "onRetry">;

function JournalRows({
  state,
  forgetBusyId,
  onForget,
  registerRow,
  t,
}: JournalRowsProps): ReactNode {
  return (
    <ul className={styles.mvJournalList} aria-label={t("memoria.journal.list")}>
      {state.rows.map((row) =>
        isRecordFree(row.capture) ? (
          <RecordFreeJournalRow
            key={journalCaptureKey(row.capture)}
            capture={row.capture}
            registerRow={registerRow}
            t={t}
          />
        ) : (
          <JournalRow
            key={row.capture.memoryId}
            capture={row.capture}
            busyId={forgetBusyId}
            onForget={onForget}
            registerRow={registerRow}
            t={t}
          />
        ),
      )}
    </ul>
  );
}

function useJournalVaultChanges(
  load: () => void,
  setState: Dispatch<SetStateAction<JournalLoadState>>,
  contentUnavailable: string,
): void {
  useEffect(
    () =>
      subscribeMemoryVaultViewChanges((change) => {
        if (change.kind === "cleared") {
          setState((current) => ({
            ...current,
            rows: current.rows.filter(({ capture }) => isRecordFree(capture)),
          }));
        } else if (change.kind === "removed") {
          setState((current) => ({
            ...current,
            rows: current.rows.filter(
              ({ capture }) =>
                capture.memoryId === undefined || !change.ids.includes(capture.memoryId),
            ),
          }));
        } else if (change.kind === "edited") {
          setState((current) => ({
            ...current,
            rows: current.rows.map((row) =>
              row.capture.memoryId !== undefined && change.ids.includes(row.capture.memoryId)
                ? { ...row, capture: { ...row.capture, bodyExcerpt: contentUnavailable } }
                : row,
            ),
          }));
        }
        load();
      }),
    [contentUnavailable, load, setState],
  );
}

function useJournalRows(
  fetchImpl: typeof fetchRecentCaptures,
  forgottenIds: RefObject<Set<string>>,
  actionAnnouncements: RefObject<number>,
  setAnnouncement: Dispatch<SetStateAction<string>>,
  t: I18nTranslate,
): readonly [JournalLoadState, () => void, Dispatch<SetStateAction<readonly JournalRowState[]>>] {
  const [state, setState] = useState<JournalLoadState>({ rows: [], loading: true, error: null });
  const requestSeqRef = useRef(0);
  const sinceRef = useRef(Date.now() - JOURNAL_HISTORY_WINDOW_MS);
  const load = useCallback((): void => {
    const seq = (requestSeqRef.current += 1);
    const actionsAtStart = actionAnnouncements.current;
    setState((current) => ({ ...current, loading: true, error: null }));
    void fetchImpl({ since: sinceRef.current })
      .then((response) => {
        if (seq !== requestSeqRef.current) return;
        const rows = orderJournalCaptures(response.captures)
          .filter(({ memoryId }) => memoryId === undefined || !forgottenIds.current.has(memoryId))
          .map((capture) => ({
            capture,
          }));
        setState({ rows, loading: false, error: null });
        // A vault change can start this load before the action announces its success.
        if (actionsAtStart === actionAnnouncements.current) {
          setAnnouncement(t("memoria.journal.loaded", { count: rows.length }));
        }
      })
      .catch((error: unknown) => {
        if (seq !== requestSeqRef.current) return;
        setState((current) => ({
          ...current,
          loading: false,
          error: explainMemoryFailure(error, "load", t),
        }));
      });
  }, [actionAnnouncements, fetchImpl, forgottenIds, setAnnouncement, t]);
  useEffect(load, [load]);
  useJournalVaultChanges(load, setState, t("memoria.journal.contentUnavailable"));
  const setRows = useCallback((next: SetStateAction<readonly JournalRowState[]>): void => {
    setState((current) => ({
      ...current,
      rows: typeof next === "function" ? next(current.rows) : next,
    }));
  }, []);
  return [state, load, setRows];
}

function useJournalFocus(
  rows: readonly JournalRowState[],
  headingRef: RefObject<HTMLHeadingElement | null>,
): readonly [(id: string, node: HTMLLIElement | null) => void, (targetId: string | null) => void] {
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const pendingTarget = useRef<string | null | undefined>(undefined);
  const registerRow = useCallback((id: string, node: HTMLLIElement | null): void => {
    if (node === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, node);
  }, []);
  const requestFocus = useCallback((targetId: string | null): void => {
    pendingTarget.current = targetId;
  }, []);
  useEffect(() => {
    const target = pendingTarget.current;
    if (target === undefined) return;
    pendingTarget.current = undefined;
    if (target === null) headingRef.current?.focus();
    else rowRefs.current.get(target)?.focus();
  }, [headingRef, rows]);
  return [registerRow, requestFocus];
}

interface ActionHookOptions {
  readonly rows: readonly JournalRowState[];
  readonly setRows: Dispatch<SetStateAction<readonly JournalRowState[]>>;
  readonly setActionError: Dispatch<SetStateAction<string | null>>;
  readonly announceAction: (message: string) => void;
  readonly t: I18nTranslate;
}

function focusTargetAfterRemoval(
  rows: readonly JournalRowState[],
  memoryId: string,
): string | null {
  const index = rows.findIndex((row) => row.capture.memoryId === memoryId);
  const remaining = rows.filter((row) => row.capture.memoryId !== memoryId);
  if (remaining.length === 0) return null;
  const target = remaining[Math.min(Math.max(index, 0), remaining.length - 1)]?.capture;
  return target === undefined ? null : journalCaptureKey(target);
}

function removeRow(rows: readonly JournalRowState[], memoryId: string): readonly JournalRowState[] {
  return rows.filter((row) => row.capture.memoryId !== memoryId);
}

function useForgetAction(
  options: ActionHookOptions,
  forgottenIds: RefObject<Set<string>>,
  forgetImpl: typeof forgetMemory,
  requestFocus: (targetId: string | null) => void,
): readonly [string | null, (capture: PersistedJournalCapture) => void] {
  const [busyId, setBusyId] = useState<string | null>(null);
  const forget = useCallback(
    (capture: PersistedJournalCapture): void => {
      if (busyId !== null || forgottenIds.current.has(capture.memoryId)) return;
      setBusyId(capture.memoryId);
      options.setActionError(null);
      void measureMemoryWindowAction("entry deleted", () =>
        forgetImpl(capture.memoryId, undefined, capture.currentUpdatedAt),
      )
        .then(() => {
          const target = focusTargetAfterRemoval(options.rows, capture.memoryId);
          forgottenIds.current.add(capture.memoryId);
          requestFocus(target);
          options.setRows((rows) => removeRow(rows, capture.memoryId));
          options.announceAction(options.t("memoria.journal.forgotten"));
        })
        .catch((error: unknown) => {
          options.setActionError(explainMemoryFailure(error, "delete", options.t));
          if (isChangedElsewhere(error))
            notifyMemoryVaultViewChange({ kind: "updated", ids: [capture.memoryId] });
        })
        .finally(() => setBusyId(null));
    },
    [busyId, forgetImpl, forgottenIds, options, requestFocus],
  );
  return [busyId, forget];
}

export function MemoryJournal({
  onBack,
  fetchRecentCapturesImpl = fetchRecentCaptures,
  forgetMemoryImpl = forgetMemory,
}: MemoryJournalProps): ReactNode {
  const t = useTranslate();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const forgottenIds = useRef(new Set<string>());
  const actionAnnouncements = useRef(0);
  const [announcement, setAnnouncement] = useState(t("memoria.journal.loading"));
  const [actionError, setActionError] = useState<string | null>(null);
  const [state, retry, setRows] = useJournalRows(
    fetchRecentCapturesImpl,
    forgottenIds,
    actionAnnouncements,
    setAnnouncement,
    t,
  );
  const [registerRow, requestFocus] = useJournalFocus(state.rows, headingRef);
  const announceAction = (message: string): void => {
    actionAnnouncements.current += 1;
    setAnnouncement(message);
  };
  const actionOptions = { rows: state.rows, setRows, setActionError, announceAction, t };
  const [forgetBusyId, onForget] = useForgetAction(
    actionOptions,
    forgottenIds,
    forgetMemoryImpl,
    requestFocus,
  );
  return (
    <section className={styles.mvJournal} aria-labelledby="memory-journal-title">
      <header className={`lk-header ${styles.mvJournalHeader}`}>
        <div className={styles.mvJournalHeading}>
          <h1 id="memory-journal-title" className="lk-title" ref={headingRef} tabIndex={-1}>
            {t("memoria.journal.title")}
          </h1>
          <p className={styles.mvJournalDescription}>{t("memoria.journal.description")}</p>
        </div>
        <button type="button" className="lk-btn lk-btn-ghost lk-btn-lg" onClick={onBack}>
          {t("memoria.back")}
        </button>
      </header>
      <p role="status" aria-live="polite" className="visually-hidden">
        {announcement}
      </p>
      {actionError === null ? null : (
        <p role="alert" className="lk-alert">
          {actionError}
        </p>
      )}
      <div className={styles.mvJournalScroll} aria-busy={state.loading}>
        <JournalBody
          state={state}
          forgetBusyId={forgetBusyId}
          onRetry={retry}
          onForget={onForget}
          registerRow={registerRow}
          t={t}
        />
      </div>
    </section>
  );
}
