"use client";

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

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import type { MemoryRecord, MemoryId } from "@oscharko-dev/keiko-contracts";
import { fetchMemory, type MemoryDetailResponse } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";

import { explainMemoryFailure } from "./memory-failure";
import { MemoryActions } from "./MemoryActions";
import { learnedLabel } from "@/lib/memory-learned-label";
import { sourceKindLabel } from "@/lib/memory-source-label";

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
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const evidence = record.provenance.evidenceSpan;
  const evidenceId = useId();
  return (
    <section aria-label={t("memoria.learned.title")} className="mc-section">
      <h2 className="lk-section-head">{t("memoria.learned.title")}</h2>
      <p className="mc-learned">{learnedLabel(record.provenance, t)}</p>
      <p className="mc-learned">{sourceKindLabel(record.provenance.sourceKind, t)}</p>
      {evidence === undefined ? null : (
        <>
          <button
            type="button"
            className="lk-btn lk-btn-ghost"
            aria-expanded={evidenceOpen}
            aria-controls={evidenceId}
            onClick={() => {
              setEvidenceOpen((open) => !open);
            }}
          >
            {evidenceOpen ? t("memoria.evidence.hide") : t("memoria.evidence.show")}
          </button>
          <blockquote id={evidenceId} className="mc-evidence" hidden={!evidenceOpen}>
            {evidence}
          </blockquote>
        </>
      )}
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
  record,
  onBack,
  t,
}: {
  readonly record: MemoryRecord;
  readonly onBack?: (() => void) | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <header className="mc-detail-header">
      <div className="mc-detail-title-row">
        <h1 className="lk-title mc-detail-title">{t("memoria.detailTitle")}</h1>
        {record.pinned ? (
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
  onBack,
  t,
}: {
  readonly record: MemoryRecord;
  readonly onBack: MemoryDetailProps["onBack"];
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <RecordHeader record={record} onBack={onBack} t={t} />

      <section aria-label={t("memoria.memoryBody")} className="mc-section">
        <h2 className="lk-section-head">{t("memoria.content")}</h2>
        <p className="mc-body-text">{record.body}</p>
      </section>

      {record.status === "proposed" ? (
        <p className="mc-unused-note">{t("memoria.unusedNote")}</p>
      ) : null}

      <LearnedSection record={record} t={t} />
    </>
  );
}

export function MemoryDetail({
  id,
  fetchMemoryImpl = fetchMemory,
  onBack,
}: MemoryDetailProps): ReactNode {
  const t = useTranslate();
  const [record, setRecord] = useState<MemoryRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [contentPending, setContentPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const removedIdRef = useRef<string | undefined>(undefined);
  // True after a destructive action (forget/delete) cleared the record — the
  // empty state then confirms the removal and offers a way back instead of a
  // dead-end "Memory not found" (uiux-fix F005).
  const [removed, setRemoved] = useState(false);
  const articleRef = useRef<HTMLElement>(null);
  const restoreRemovedFocus = useRef(false);
  const removedBackControlRef = useRef<BackControlElement>(null);
  const setRemovedBackControlRef = useCallback((node: BackControlElement): void => {
    removedBackControlRef.current = node;
  }, []);

  const showRemovedRecord = useCallback((): void => {
    if (articleRef.current?.contains(document.activeElement)) restoreRemovedFocus.current = true;
    requestSeqRef.current += 1;
    removedIdRef.current = id;
    setRemoved(true);
    setRecord(null);
    setError(null);
    setLoading(false);
  }, [id]);

  const handleRecordChange = useCallback(
    (updated: MemoryRecord | null): void => {
      if (updated === null) showRemovedRecord();
      else if (removedIdRef.current !== id) setRecord(updated);
    },
    [id, showRemovedRecord],
  );

  // The forget/delete dialog tries to restore focus to its (now unmounted)
  // trigger button; move focus to the back link so keyboard users keep an
  // anchor after the destructive action.
  useEffect(() => {
    if (removed && record === null && restoreRemovedFocus.current) {
      restoreRemovedFocus.current = false;
      if (document.activeElement === document.body) removedBackControlRef.current?.focus();
    }
  }, [removed, record]);

  const load = useCallback(
    async (change?: "updated" | "edited"): Promise<void> => {
      if (removedIdRef.current === id) {
        showRemovedRecord();
        return;
      }
      const seq = (requestSeqRef.current += 1);
      if (change === undefined) setLoading(true);
      if (change === "edited") setContentPending(true);
      setError(null);
      setRemoved(false);
      try {
        const res: MemoryDetailResponse = await fetchMemoryImpl(id as MemoryId);
        if (seq === requestSeqRef.current) {
          setRecord(res.memory);
          setContentPending(false);
        }
      } catch (err) {
        if (seq === requestSeqRef.current) setError(explainMemoryFailure(err, "load", t));
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [id, fetchMemoryImpl, showRemovedRecord, t],
  );

  useEffect(() => {
    void load();
    return (): void => {
      requestSeqRef.current += 1;
    };
  }, [load]);

  useEffect(
    () =>
      subscribeMemoryVaultViewChanges((change) => {
        if (!change.ids.includes(id)) return;
        if (change.kind === "removed") showRemovedRecord();
        else void load(change.kind);
      }),
    [id, load, showRemovedRecord],
  );

  function articleLabelFor(current: MemoryRecord): string {
    return contentPending
      ? t("memoria.loadingMemory")
      : t("memoria.articleLabel", { preview: current.body.slice(0, 60) });
  }

  if (loading) {
    return (
      <p role="status" aria-live="polite" className="lk-loading">
        {t("memoria.loadingMemory")}
      </p>
    );
  }

  function renderLoadError(): ReactNode {
    if (error === null) return null;
    return (
      <div role="alert" aria-live="assertive" className="lk-alert">
        {error}
        <button
          type="button"
          className="lk-alert-retry"
          onClick={() => {
            if (record?.id === id) void load(contentPending ? "edited" : "updated");
            else void load();
          }}
        >
          {t("memoria.retry")}
        </button>
      </div>
    );
  }
  const loadError = renderLoadError();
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

  if (record === null) {
    return (
      <div className="lk-empty">
        <div>
          <p className="lk-empty-title">
            {removed ? t("memoria.removedTitle") : t("memoria.notFoundTitle")}
          </p>
          <p role="status" aria-live="polite" className="lk-empty-body">
            {removed ? t("memoria.removedBody") : t("memoria.notFoundBody")}
          </p>
          <p>
            <BackToMemoriaControl onBack={onBack} controlRef={setRemovedBackControlRef} t={t} />
          </p>
        </div>
      </div>
    );
  }

  return (
    <article ref={articleRef} aria-label={articleLabelFor(record)} className="mc-detail">
      {loadError}
      {contentPending ? (
        <output className="lk-loading">{t("memoria.loadingMemory")}</output>
      ) : (
        <RecordContent record={record} onBack={onBack} t={t} />
      )}
      <section aria-label={t("memoria.actions")} className="mc-section">
        <h2 className="lk-section-head">{t("memoria.actions")}</h2>
        <MemoryActions
          key={record.id}
          record={record}
          onRecordChange={handleRecordChange}
          contentPending={contentPending}
        />
      </section>
    </article>
  );
}
