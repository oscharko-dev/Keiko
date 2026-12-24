"use client";

import { useLocale } from "@/lib/i18n";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";

// Issue #211, #4214 — one memory in plain words: what Keiko knows, when and where it learned it, the
// person's own words behind it on request, and what can be done with it. No ids, scopes, confidence
// or model details: those are Keiko's bookkeeping.
//
// WCAG: role="status" aria-live="polite" for loading/error regions, aria-expanded on the evidence
// disclosure, focus-visible rings on action links.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FocusEvent, ReactNode } from "react";
import Link from "next/link";
import type { MemoryWindowRecord as MemoryRecord } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import { fetchMemory, type MemoryDetailResponse } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";
import { ApiError } from "@/lib/api-shared-primitives";

import { explainMemoryFailure } from "./memory-failure";
import { MemoryEvidence } from "./MemoryEvidence";
import { MemoryActions } from "./MemoryActions";
import { learnedLabel } from "@/lib/memory-learned-label";
import { sourceKindLabel } from "@/lib/memory-source-label";
import type { LiveCodingSessionMemoryHold } from "@/lib/live-coding-session";
import { LiveCodingSessionWarning } from "@/app/components/desktop/LiveCodingSessionWarning";
import statusStyles from "@/app/components/desktop/MemoryDeletionStatus.module.css";

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

// ---------------------------------------------------------------------------
// Provenance, in words
// ---------------------------------------------------------------------------

function LearnedSection({
  record,
  t,
}: {
  readonly record: MemoryRecord;
  readonly t: I18nTranslate;
}): ReactNode {
  const locale = useLocale();
  return (
    <section aria-label={t("memoria.learned.title")} className="mc-section">
      <h2 className="lk-section-head">{t("memoria.learned.title")}</h2>
      <p className="mc-learned">
        {learnedLabel(record.provenance, t, locale, record.sourceChatTitle)}
      </p>
      <p className="mc-learned">{sourceKindLabel(record.provenance.sourceKind, t)}</p>
      <MemoryEvidence evidence={record.provenance.evidenceSpan} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// RecordHeader
// ---------------------------------------------------------------------------

// The back control renders as either a <button> (when the caller supplies `onBack`) or a
// <Link> (the default `/memoriaviva` anchor) — its ref target spans both element types.
type BackControlElement = HTMLAnchorElement | HTMLButtonElement | null;

function BackToMemoriaControl({
  onBack,
  controlRef,
  children,
  t,
}: {
  readonly onBack?: (() => void) | undefined;
  readonly controlRef?: ((node: BackControlElement) => void) | undefined;
  readonly children?: ReactNode;
  readonly t: I18nTranslate;
}): ReactNode {
  const label = children ?? t("memoria.backToMemoria");
  if (onBack !== undefined) {
    return (
      <button
        ref={controlRef}
        type="button"
        className="mc-back-link lk-btn lk-btn-ghost"
        onClick={onBack}
      >
        {label}
      </button>
    );
  }
  return (
    <Link
      ref={controlRef}
      href="/memoriaviva"
      className="mc-back-link lk-btn lk-btn-ghost"
      aria-label={t("memoria.backToMemoria")}
    >
      {label}
    </Link>
  );
}

function RecordHeader({
  pinned,
  onBack,
  t,
}: {
  readonly pinned: boolean;
  readonly onBack?: (() => void) | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <header className="mc-detail-header">
      <div className="mc-detail-title-row">
        <h1 className="lk-title mc-detail-title">{t("memoria.detailTitle")}</h1>
        {pinned ? (
          <span aria-label={t("memoria.pinned")} className="mc-badge mc-badge-pinned">
            {t("memoria.pinned")}
          </span>
        ) : null}
      </div>
      <BackToMemoriaControl onBack={onBack} t={t}>
        {t("memoria.back")}
      </BackToMemoriaControl>
    </header>
  );
}

// ---------------------------------------------------------------------------
// MemoryDetail
// ---------------------------------------------------------------------------

interface MemoryDetailProps {
  readonly id: string;
  readonly fetchMemoryImpl?: typeof fetchMemory;
  readonly onBack?: (() => void) | undefined;
}

function RecordContent({
  record,
  t,
}: {
  readonly record: MemoryRecord;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <section aria-label={t("memoria.memoryBody")} className="mc-section">
        <h2 className="lk-section-head">{t("memoria.content")}</h2>
        <p className="mc-body-text">{record.body}</p>
      </section>

      {record.status === "proposed" ? (
        <p className="mc-unused-note">
          <span>{t(`memoria.scope.${record.scope.kind}`)}</span> · {t("memoria.unusedNote")}
        </p>
      ) : null}

      <LearnedSection record={record} t={t} />
    </>
  );
}

function RemovedRecordStatus({
  hold,
  t,
}: {
  readonly hold: LiveCodingSessionMemoryHold | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <p className={statusStyles.cmpText}>{t("memoria.removedBody")}</p>
      <LiveCodingSessionWarning hold={hold} translate={t} />
    </>
  );
}

/** A record that was not found; a removed one shows in the detail's lasting status region. */
function EmptyMemoryDetail({
  onBack,
  t,
}: {
  readonly onBack: MemoryDetailProps["onBack"];
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="lk-empty">
      <div>
        <p className="lk-empty-title">{t("memoria.notFoundTitle")}</p>
        <p role="status" aria-live="polite" className="lk-empty-body">
          {t("memoria.notFoundBody")}
        </p>
        <p>
          <BackToMemoriaControl onBack={onBack} t={t} />
        </p>
      </div>
    </div>
  );
}

function LoadErrorAlert({
  error,
  onRetry,
  t,
}: {
  readonly error: string;
  readonly onRetry: () => void;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div role="alert" aria-live="assertive" className="lk-alert">
      {error}
      <button type="button" className="lk-alert-retry" onClick={onRetry}>
        {t("memoria.retry")}
      </button>
    </div>
  );
}

/** The record's text, or one line while it is hidden: being read, or unavailable after a failure. */
function ShownRecordContent({
  record,
  textHidden,
  reading,
  t,
}: {
  readonly record: MemoryRecord;
  readonly textHidden: boolean;
  readonly reading: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!textHidden) return <RecordContent record={record} t={t} />;
  return (
    <output className="lk-loading">
      {t(reading ? "memoria.loadingMemory" : "memoria.journal.contentUnavailable")}
    </output>
  );
}

/**
 * The detail's lasting status region: mounted before any deletion, so the confirmation and the
 * warning after it are announced when they arrive (#4698 review); the back control follows them.
 */
function RemovalStatusRegion({
  removed,
  hold,
  onBack,
  controlRef,
  t,
}: {
  readonly removed: boolean;
  readonly hold: LiveCodingSessionMemoryHold | undefined;
  readonly onBack: MemoryDetailProps["onBack"];
  readonly controlRef: (node: BackControlElement) => void;
  readonly t: I18nTranslate;
}): ReactNode {
  // The same nodes stay mounted; only the removed state gives them the empty-state card.
  return (
    <div className={removed ? "lk-empty" : undefined}>
      <div>
        <div role="status" aria-live="polite">
          {removed ? (
            <>
              <p className="lk-empty-title">{t("memoria.removedTitle")}</p>
              <RemovedRecordStatus hold={hold} t={t} />
            </>
          ) : null}
        </div>
        {removed ? (
          <p>
            <BackToMemoriaControl onBack={onBack} controlRef={controlRef} t={t} />
          </p>
        ) : null}
      </div>
    </div>
  );
}

function useRemovalFocus(removed: boolean): {
  readonly captureDetailFocus: (event: FocusEvent<HTMLElement>) => void;
  readonly retainFocusForRemoval: () => void;
  readonly setRemovedBackControlRef: (node: BackControlElement) => void;
} {
  const lastDetailFocus = useRef<EventTarget | null>(null);
  const restoreRemovedFocus = useRef(false);
  const removedBackControlRef = useRef<BackControlElement>(null);
  const setRemovedBackControlRef = useCallback((node: BackControlElement): void => {
    removedBackControlRef.current = node;
  }, []);
  const retainFocusForRemoval = useCallback((): void => {
    if (lastDetailFocus.current !== null && lastDetailFocus.current === document.activeElement) {
      restoreRemovedFocus.current = true;
    }
  }, []);
  const captureDetailFocus = (event: FocusEvent<HTMLElement>): void => {
    // React focus events follow this owner through its portaled editor.
    lastDetailFocus.current = event.target;
  };
  useEffect(() => {
    if (removed && restoreRemovedFocus.current) {
      restoreRemovedFocus.current = false;
      if (document.activeElement === document.body) removedBackControlRef.current?.focus();
    }
  }, [removed]);
  return { captureDetailFocus, retainFocusForRemoval, setRemovedBackControlRef };
}

export function MemoryDetail({
  id: requestedId,
  fetchMemoryImpl = fetchMemory,
  onBack,
}: MemoryDetailProps): ReactNode {
  const t = useTranslate();
  const [successor, setSuccessor] = useState<{ readonly original: string; readonly id: string }>();
  const id = successor?.original === requestedId ? successor.id : requestedId;
  const [record, setRecord] = useState<MemoryRecord | null>(null);
  const [loading, setLoading] = useState(true);
  // Two separate facts: the shown text is hidden until a read succeeds (`textHidden`), and a read
  // of the record is under way (`readingContent`, which also holds the actions). A failed read ends
  // only the second: the text stays hidden behind the error and its Retry (#4698 review).
  const [textHidden, setTextHidden] = useState(false);
  const [readingContent, setReadingContent] = useState(false);
  const [confirmedDraftRead, setConfirmedDraftRead] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  // Counts invalidations from outside this view, including writes from another local view. A write
  // that started under an older count is not the newest truth; the record is read again instead.
  const viewEpochRef = useRef(0);
  const viewEpoch = useCallback((): number => viewEpochRef.current, []);
  const [viewOrigin] = useState(() => Symbol("memory-detail"));
  const shownRecordRef = useRef<MemoryRecord | null>(null);
  // The current reader, for a write result that a newer invalidation superseded.
  const loadRef = useRef<(change?: "updated" | "edited") => Promise<void>>(() => Promise.resolve());
  // Set with the commit: a change that arrives as soon as the record is shown must already see it.
  useLayoutEffect(() => {
    shownRecordRef.current = record;
  }, [record]);
  const savedSuccessor = useRef<string | undefined>(undefined);
  const removedIdRef = useRef<string | undefined>(undefined);
  // True after a destructive action (forget/delete) cleared the record — the
  // empty state then confirms the removal and offers a way back instead of a
  // dead-end "Memory not found" (uiux-fix F005).
  const [removed, setRemoved] = useState(false);
  const [liveSessionKeeps, setLiveSessionKeeps] = useState<LiveCodingSessionMemoryHold>();
  const { captureDetailFocus, retainFocusForRemoval, setRemovedBackControlRef } = useRemovalFocus(
    removed && record === null,
  );

  const showRemovedRecord = useCallback((): void => {
    retainFocusForRemoval();
    requestSeqRef.current += 1;
    removedIdRef.current = id;
    setRemoved(true);
    setRecord(null);
    setError(null);
    setLoading(false);
  }, [id, retainFocusForRemoval]);

  const handleRecordChange = useCallback(
    (
      updated: MemoryRecord | null,
      liveCodingSessionKeeps?: LiveCodingSessionMemoryHold,
      startedEpoch?: number,
    ): void => {
      setLiveSessionKeeps(updated === null ? liveCodingSessionKeeps : undefined);
      if (updated === null) showRemovedRecord();
      else if (startedEpoch !== undefined && startedEpoch !== viewEpochRef.current) {
        // Superseded by a newer invalidation: read again, the text hidden until the read succeeds.
        if (updated.id === id) void loadRef.current("edited");
        else setSuccessor({ original: requestedId, id: updated.id });
      } else if (removedIdRef.current !== id) {
        // The result of this view's own write is current. Cancel reads that began before it.
        requestSeqRef.current += 1;
        setLoading(false);
        if (updated.id !== id) {
          savedSuccessor.current = updated.id;
          setSuccessor({ original: requestedId, id: updated.id });
        }
        setRecord(updated);
        setTextHidden(false);
        setReadingContent(false);
      }
    },
    [id, requestedId, showRemovedRecord],
  );

  const load = useCallback(
    async (change?: "updated" | "edited"): Promise<void> => {
      if (removedIdRef.current === id) {
        showRemovedRecord();
        return;
      }
      const seq = (requestSeqRef.current += 1);
      if (change === undefined) setLoading(true);
      else {
        setTextHidden(true);
        setReadingContent(true);
      }
      setError(null);
      setRemoved(false);
      // A hold belongs to the deletion it was reported for, never to a record read afterwards.
      setLiveSessionKeeps(undefined);
      try {
        const res: MemoryDetailResponse = await fetchMemoryImpl(id as MemoryId);
        if (seq === requestSeqRef.current) {
          setConfirmedDraftRead(seq);
          setRecord(res.memory);
          setTextHidden(false);
          setReadingContent(false);
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        // A shown record that is gone when read again was removed elsewhere, not a failed load.
        if (change !== undefined && isNotFound(err)) showRemovedRecord();
        else {
          setReadingContent(false);
          setError(explainMemoryFailure(err, "load", t));
        }
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [id, fetchMemoryImpl, showRemovedRecord, t],
  );

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    if (savedSuccessor.current === id) savedSuccessor.current = undefined;
    else void load();
    return (): void => {
      requestSeqRef.current += 1;
    };
  }, [id, load]);

  useEffect(
    () =>
      subscribeMemoryVaultViewChanges((change) => {
        // Another tab changed something: hide the text, keep the actions and any open dialog.
        if (change.kind === "changed-elsewhere") {
          viewEpochRef.current += 1;
          void load("edited");
          return;
        }
        if (change.kind === "cleared" || change.kind === "invalidated") {
          viewEpochRef.current += 1;
          if (change.ids.includes(id)) showRemovedRecord();
          // A shown record is verified again with its text hidden, so a failed read keeps it hidden.
          else void load(shownRecordRef.current?.id === id ? "edited" : undefined);
          return;
        }
        if (!change.ids.includes(id) || change.origin === viewOrigin) return;
        viewEpochRef.current += 1;
        if (change.kind === "removed") showRemovedRecord();
        else void load(change.kind);
      }),
    [id, load, showRemovedRecord, viewOrigin],
  );

  function articleLabelFor(current: MemoryRecord): string {
    if (textHidden && !readingContent) return t("memoria.journal.contentUnavailable");
    return textHidden
      ? t("memoria.loadingMemory")
      : t("memoria.articleLabel", { preview: current.body.slice(0, 60) });
  }

  const retryLoad = (): void => {
    if (record?.id === id) void load(textHidden ? "edited" : "updated");
    else void load();
  };
  const draftReadRetry = textHidden && !readingContent && error !== null ? retryLoad : undefined;
  const loadError =
    error === null ? null : <LoadErrorAlert error={error} onRetry={retryLoad} t={t} />;

  function renderBody(): ReactNode {
    if (loading) {
      return (
        <p role="status" aria-live="polite" className="lk-loading">
          {t("memoria.loadingMemory")}
        </p>
      );
    }
    if (loadError !== null && record?.id !== id) {
      return (
        <>
          {loadError}
          <p>
            <BackToMemoriaControl onBack={onBack} t={t} />
          </p>
        </>
      );
    }
    if (record === null) return removed ? null : <EmptyMemoryDetail onBack={onBack} t={t} />;
    return (
      <article
        aria-label={articleLabelFor(record)}
        className="mc-detail"
        onFocusCapture={captureDetailFocus}
      >
        <RecordHeader pinned={!textHidden && record.pinned} onBack={onBack} t={t} />
        {loadError}
        <ShownRecordContent
          record={record}
          textHidden={textHidden}
          reading={readingContent}
          t={t}
        />
        <section aria-label={t("memoria.actions")} className="mc-section">
          <h2 className="lk-section-head">{t("memoria.actions")}</h2>
          <MemoryActions
            key={requestedId}
            record={record}
            onRecordChange={handleRecordChange}
            viewEpoch={viewEpoch}
            viewOrigin={viewOrigin}
            confirmedDraftRead={confirmedDraftRead}
            onRetryDraftRead={draftReadRetry}
            contentPending={readingContent}
            textHidden={textHidden}
          />
        </section>
      </article>
    );
  }

  return (
    <>
      {renderBody()}
      <RemovalStatusRegion
        removed={removed && record === null}
        hold={liveSessionKeeps}
        onBack={onBack}
        controlRef={setRemovedBackControlRef}
        t={t}
      />
    </>
  );
}
