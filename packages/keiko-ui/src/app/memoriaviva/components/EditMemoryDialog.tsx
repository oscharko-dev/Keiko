"use client";

import { ApiError } from "@/lib/api-shared-primitives";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

// A change to the wording saves a successor. Tags and sensitivity can be updated on the same entry.
// WCAG: focus is trapped while open, first field receives focus on open, Escape closes.
// focus-visible rings on all interactive elements. aria-modal on the dialog.

import { useCallback, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChangeEvent, KeyboardEvent, ReactNode, RefObject } from "react";
import type { MemoryRecord, MemorySensitivity } from "@oscharko-dev/keiko-contracts";
import {
  MEMORY_SENSITIVITIES,
  personMemoryTags,
} from "@oscharko-dev/keiko-contracts/runtime/memory";
import { correctMemory, editMemory, type EditMemoryInput } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";

import { useDialogTabTrap } from "../../components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "../../components/desktop/native-element-styles";
import { explainMemoryFailure } from "./memory-failure";

interface EditMemoryDialogProps {
  readonly record: MemoryRecord;
  /**
   * The record's text is not vouched for now (changed elsewhere, not read again yet): the dialog
   * masks the entire draft and saves nothing until the record is confirmed (#4698 review).
   */
  readonly textHidden?: boolean;
  /** The hidden text is being read again (rather than unavailable after a failed read). */
  readonly textReading?: boolean;
  /** The view's invalidation count, read when a save starts, handed back with the saved record. */
  readonly viewEpoch?: (() => number) | undefined;
  readonly viewOrigin?: symbol | undefined;
  /** Successful detail reads advance this generation even when the revision stays unchanged. */
  readonly confirmedDraftRead?: number | undefined;
  readonly onRetryDraftRead?: (() => void) | undefined;
  readonly onSave: (updated: MemoryRecord, startedEpoch?: number) => void;
  readonly onClose: () => void;
  readonly correctMemoryImpl?: typeof correctMemory;
  readonly editMemoryImpl?: typeof editMemory;
}

function editableFieldsChanged(original: MemoryRecord, current: MemoryRecord): boolean {
  return (
    original.id !== current.id ||
    original.status !== current.status ||
    original.body !== current.body ||
    original.provenance.sensitivity !== current.provenance.sensitivity ||
    JSON.stringify(personMemoryTags(original.tags)) !==
      JSON.stringify(personMemoryTags(current.tags))
  );
}

interface ConflictReadState {
  readonly conflictAtRead: number | null;
  readonly confirmedDraftRead: number;
}

function readConfirmsRefusal({ conflictAtRead, confirmedDraftRead }: ConflictReadState): boolean {
  return conflictAtRead !== null && confirmedDraftRead > conflictAtRead;
}

function editBaseView(
  original: MemoryRecord,
  current: MemoryRecord,
  textHidden: boolean,
  conflict: ConflictReadState,
): {
  readonly contentChanged: boolean;
  readonly confirmedChange: boolean;
  readonly versionConflict: boolean;
  readonly refusedAfterConfirmation: boolean;
  readonly canReload: boolean;
  readonly masked: boolean;
} {
  const contentChanged = editableFieldsChanged(original, current);
  const confirmedChange =
    !textHidden && (contentChanged || original.updatedAt !== current.updatedAt);
  const accepted = current.status === "accepted";
  const canReload = confirmedChange && accepted;
  const versionConflict = conflict.conflictAtRead !== null;
  return {
    contentChanged,
    confirmedChange,
    versionConflict,
    // A confirmed view of the same record does not overturn its write refusal.
    refusedAfterConfirmation: !textHidden && !canReload && readConfirmsRefusal(conflict),
    canReload,
    masked: textHidden || versionConflict || confirmedChange || !accepted,
  };
}

interface MetadataDraft {
  readonly tags: string;
  readonly sensitivity: MemorySensitivity;
}

function metadataDraft(record: MemoryRecord): MetadataDraft {
  return {
    tags: personMemoryTags(record.tags).join(", "),
    sensitivity: record.provenance.sensitivity,
  };
}

function metadataPatch(
  original: MemoryRecord,
  draft: MetadataDraft,
): Pick<EditMemoryInput, "tags" | "sensitivity"> {
  const before = personMemoryTags(original.tags);
  const tags =
    draft.tags === before.join(", ")
      ? before
      : draft.tags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean);
  return {
    ...(JSON.stringify(tags) === JSON.stringify(before) ? {} : { tags }),
    ...(draft.sensitivity === original.provenance.sensitivity
      ? {}
      : { sensitivity: draft.sensitivity }),
  };
}

function reloadMemoryDraftLabel(
  t: ReturnType<typeof useTranslate>,
  contentChanged: boolean,
  original: MemoryRecord,
  body: string,
  draft: MetadataDraft,
): string {
  const dirty = body !== original.body || Object.keys(metadataPatch(original, draft)).length !== 0;
  return t(contentChanged && dirty ? "editor.ui.discardReload" : "editor.actions.reload");
}

interface EditMetadataProps {
  readonly draft: MetadataDraft;
  /** The opened record is not vouched for: its tags and sensitivity are neither shown nor edited. */
  readonly masked: boolean;
  readonly saving: boolean;
  readonly onChange: (draft: MetadataDraft) => void;
}

function EditMetadata({ draft, masked, saving, onChange }: EditMetadataProps): ReactNode {
  const t = useTranslate();
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="mc-dialog-metadata"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary tabIndex={0}>{t("memoria.dialog.metadata")}</summary>
      {expanded && (
        <div className="mc-dialog-metadata-fields">
          <label className="mc-dialog-field">
            <span className="mc-dialog-label">{t("memoria.dialog.tags")}</span>
            <input
              className="mc-dialog-textarea"
              value={masked ? "" : draft.tags}
              readOnly={masked}
              disabled={saving}
              onChange={(event) => onChange({ ...draft, tags: event.currentTarget.value })}
            />
          </label>
          <label className="mc-dialog-field">
            <span className="mc-dialog-label">{t("memoria.dialog.sensitivity")}</span>
            <select
              className="mc-dialog-textarea"
              value={masked ? "" : draft.sensitivity}
              disabled={saving || masked}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const sensitivity = MEMORY_SENSITIVITIES.find((known) => known === value);
                if (sensitivity !== undefined) onChange({ ...draft, sensitivity });
              }}
            >
              {masked ? (
                <option value="" />
              ) : (
                MEMORY_SENSITIVITIES.map((value) => (
                  <option key={value} value={value}>
                    {t(`memoria.dialog.sensitivity.${value}`)}
                  </option>
                ))
              )}
            </select>
          </label>
        </div>
      )}
    </details>
  );
}

function maskedPlaceholder(
  seedMasked: boolean,
  reading: boolean,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (!seedMasked) return undefined;
  return reading ? t("memoria.loadingMemory") : t("memoria.journal.contentUnavailable");
}

interface BodyFieldProps {
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
  readonly body: string;
  /** The draft's base is unverified or obsolete, so show none of it. */
  readonly seedMasked: boolean;
  readonly reading: boolean;
  readonly saving: boolean;
  readonly invalid: boolean;
  readonly errorId: string;
  readonly onType: (value: string) => void;
}

function BodyField({
  fieldRef,
  body,
  seedMasked,
  reading,
  saving,
  invalid,
  errorId,
  onType,
}: BodyFieldProps): ReactNode {
  const t = useTranslate();
  return (
    <div className="mc-dialog-field">
      <label htmlFor="edit-body" className="mc-dialog-label">
        {t("memoria.dialog.body")}
      </label>
      <textarea
        id="edit-body"
        ref={fieldRef}
        className="mc-dialog-textarea"
        value={seedMasked ? "" : body}
        placeholder={maskedPlaceholder(seedMasked, reading, t)}
        readOnly={seedMasked}
        rows={5}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
          onType(e.target.value);
        }}
        disabled={saving}
        aria-required="true"
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
      />
    </div>
  );
}

// The saved record, with the invalidation count it was saved under when the view counts them.
function publishSaved(
  onSave: EditMemoryDialogProps["onSave"],
  saved: MemoryRecord,
  startedEpoch: number | undefined,
): void {
  if (startedEpoch === undefined) onSave(saved);
  else onSave(saved, startedEpoch);
}

async function saveMemoryDraft(
  original: MemoryRecord,
  body: string,
  draft: MetadataDraft,
  write: { readonly correct: typeof correctMemory; readonly edit: typeof editMemory },
  origin: symbol | undefined,
): Promise<MemoryRecord | null> {
  const patch = metadataPatch(original, draft);
  const input = {
    ...patch,
    expectedUpdatedAt: original.updatedAt,
    expectedStatus: "accepted",
  } as const;
  if (body !== original.body.trim()) {
    const correction = { ...input, body };
    const response =
      origin === undefined
        ? write.correct(original.id, correction)
        : write.correct(original.id, correction, undefined, origin);
    return (await response).memory;
  }
  // Nothing changed: no write, and no record to publish as newer than what the view holds.
  if (Object.keys(patch).length === 0) return null;
  const response =
    origin === undefined
      ? write.edit(original.id, input)
      : write.edit(original.id, input, undefined, origin);
  return (await response).memory;
}

function editBaseMustBeReadAgain(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 409 || error.status === 404 || error.status === 403)
  );
}

function DraftRecoveryButton({
  canReload,
  reload,
  reloadLabel,
  retryRead,
  saving,
  fieldRef,
}: {
  readonly canReload: boolean;
  readonly reload: () => void;
  readonly reloadLabel: string;
  readonly retryRead: (() => void) | undefined;
  readonly saving: boolean;
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
}): ReactNode {
  const t = useTranslate();
  if (retryRead === undefined && !canReload) return null;
  return (
    <button
      type="button"
      className="lk-btn lk-btn-ghost"
      onClick={() => {
        if (retryRead === undefined) reload();
        else {
          fieldRef.current?.focus();
          retryRead();
        }
      }}
      disabled={saving}
    >
      {retryRead === undefined ? reloadLabel : t("memoria.retry")}
    </button>
  );
}

function EditMemoryCloseButton({
  onClose,
  saving,
  refusedAfterConfirmation,
  errorId,
}: Pick<EditMemoryDialogProps, "onClose"> & {
  readonly saving: boolean;
  readonly refusedAfterConfirmation: boolean;
  readonly errorId: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className="lk-btn lk-btn-ghost"
      onClick={onClose}
      disabled={saving}
      aria-describedby={refusedAfterConfirmation ? errorId : undefined}
    >
      {t(refusedAfterConfirmation ? "memoria.dialog.returnToMemory" : "memoria.cancel")}
    </button>
  );
}

export function EditMemoryDialog({
  record,
  textHidden = false,
  textReading = false,
  viewEpoch,
  viewOrigin,
  confirmedDraftRead = 0,
  onRetryDraftRead,
  onSave,
  onClose,
  correctMemoryImpl = correctMemory,
  editMemoryImpl = editMemory,
}: EditMemoryDialogProps): ReactNode {
  const t = useTranslate();
  const [original, setOriginal] = useState(record);
  const [conflictAtRead, setConflictAtRead] = useState<number | null>(null);
  const latestConfirmedRead = useRef(confirmedDraftRead);
  latestConfirmedRead.current = confirmedDraftRead;
  const {
    contentChanged,
    confirmedChange,
    canReload,
    masked,
    versionConflict,
    refusedAfterConfirmation,
  } = editBaseView(original, record, textHidden, { conflictAtRead, confirmedDraftRead });
  const [typed, setTyped] = useState<string | undefined>();
  const body = typed ?? original.body;
  const [draft, setDraft] = useState<MetadataDraft>(() => metadataDraft(record));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True while the body field itself failed validation — drives aria-invalid +
  // aria-describedby on the textarea so SR users find the offending field
  // (uiux-fix F005, WCAG 3.3.1; pattern from PR #823).
  const [bodyInvalid, setBodyInvalid] = useState(false);

  const firstRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const errorId = useId();

  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: firstRef });

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDialogElement>): void => {
      if (e.key === "Escape" && !saving) {
        e.stopPropagation();
        onClose();
      }
    },
    [onClose, saving],
  );

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>): void => {
      if (!saving && e.target === backdropRef.current) onClose();
    },
    [onClose, saving],
  );

  const handleSave = useCallback(async (): Promise<void> => {
    if (masked) return;
    const trimmedBody = body.trim();
    if (trimmedBody.length === 0) {
      setError(t("memoria.dialog.bodyRequired"));
      setBodyInvalid(true);
      // Return focus to the offending field instead of leaving it on Save.
      firstRef.current?.focus();
      return;
    }

    setSaving(true);
    setError(null);
    const startedEpoch = viewEpoch?.();
    try {
      const saved = await saveMemoryDraft(
        original,
        trimmedBody,
        draft,
        { correct: correctMemoryImpl, edit: editMemoryImpl },
        viewOrigin,
      );
      if (saved === null) onClose();
      else publishSaved(onSave, saved, startedEpoch);
    } catch (err) {
      if (editBaseMustBeReadAgain(err)) {
        setConflictAtRead(latestConfirmedRead.current);
        notifyMemoryVaultViewChange({ kind: "edited", ids: [original.id] });
      } else setError(explainMemoryFailure(err, "edit", t));
    } finally {
      setSaving(false);
    }
  }, [
    masked,
    body,
    original,
    draft,
    viewEpoch,
    viewOrigin,
    correctMemoryImpl,
    editMemoryImpl,
    onSave,
    onClose,
    t,
  ]);

  function reloadConfirmedRecord(): void {
    setOriginal(record);
    setConflictAtRead(null);
    if (contentChanged) {
      setTyped(undefined);
      setDraft(metadataDraft(record));
    }
    setError(null);
    setBodyInvalid(false);
    firstRef.current?.focus();
  }
  function saveErrorMessage(): string | null {
    if (refusedAfterConfirmation) return t("memoria.dialog.confirmedCorrectionRefused");
    if (confirmedChange) return t("memoria.error.changed");
    if (versionConflict) return t("memoria.journal.contentUnavailable");
    return error;
  }
  const errorMessage = saveErrorMessage();

  return createPortal(
    <>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer-only backdrop dismissal is additive; Escape and explicit Close provide keyboard dismissal. */}
      <div ref={backdropRef} className="mc-dialog-backdrop" onClick={handleBackdropClick}>
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- native dialog owns the modal semantics and receives the established Escape handler. */}
        <dialog
          ref={dialogRef}
          open
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="mc-dialog"
          style={NATIVE_DIALOG_STYLE}
          onKeyDown={handleKeyDown}
        >
          <h2 id={titleId} className="mc-dialog-title">
            {t("memoria.dialog.correctTitle")}
          </h2>

          <BodyField
            fieldRef={firstRef}
            body={body}
            seedMasked={masked}
            reading={textReading}
            saving={saving}
            invalid={bodyInvalid}
            errorId={errorId}
            onType={(value) => {
              setTyped(value);
              // Typing clears the field-level validation state.
              if (bodyInvalid) {
                setBodyInvalid(false);
                setError(null);
              }
            }}
          />

          <EditMetadata draft={draft} masked={masked} saving={saving} onChange={setDraft} />

          {errorMessage !== null ? (
            <p id={errorId} role="alert" className="mc-dialog-error">
              {errorMessage}
            </p>
          ) : null}

          <div className="mc-dialog-actions">
            <DraftRecoveryButton
              canReload={canReload}
              reload={reloadConfirmedRecord}
              reloadLabel={reloadMemoryDraftLabel(t, contentChanged, original, body, draft)}
              retryRead={onRetryDraftRead}
              saving={saving}
              fieldRef={firstRef}
            />
            <EditMemoryCloseButton
              onClose={onClose}
              saving={saving}
              refusedAfterConfirmation={refusedAfterConfirmation}
              errorId={errorId}
            />
            <button
              type="button"
              className="lk-btn lk-btn-primary"
              onClick={() => {
                void handleSave();
              }}
              disabled={saving || masked}
              aria-busy={saving}
            >
              {saving ? t("memoria.dialog.saving") : t("memoria.dialog.save")}
            </button>
          </div>
        </dialog>
      </div>
    </>,
    document.body,
  );
}
