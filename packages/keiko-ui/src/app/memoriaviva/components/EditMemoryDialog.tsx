"use client";

import { ApiError } from "@/lib/api-shared-primitives";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

// A change to the wording saves a successor. Tags and sensitivity can be updated on the same entry.
// WCAG: focus is trapped while open, first field receives focus on open, Escape closes.
// focus-visible rings on all interactive elements. aria-modal on the dialog.

import { useCallback, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import type { MemoryRecord, MemorySensitivity } from "@oscharko-dev/keiko-contracts";
import {
  MEMORY_SENSITIVITIES,
  personMemoryTags,
} from "@oscharko-dev/keiko-contracts/runtime/memory";
import { correctMemory, editMemory, type EditMemoryInput } from "@/lib/memory-api";

import { useDialogTabTrap } from "../../components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "../../components/desktop/native-element-styles";
import { explainMemoryFailure } from "./memory-failure";

interface EditMemoryDialogProps {
  readonly record: MemoryRecord;
  readonly onSave: (updated: MemoryRecord) => void;
  readonly onClose: () => void;
  readonly correctMemoryImpl?: typeof correctMemory;
  readonly editMemoryImpl?: typeof editMemory;
}

function editableFieldsChanged(original: MemoryRecord, current: MemoryRecord): boolean {
  return (
    original.body !== current.body ||
    original.provenance.sensitivity !== current.provenance.sensitivity ||
    JSON.stringify(personMemoryTags(original.tags)) !==
      JSON.stringify(personMemoryTags(current.tags))
  );
}

interface MetadataDraft {
  readonly tags: string;
  readonly sensitivity: MemorySensitivity;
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

interface EditMetadataProps {
  readonly draft: MetadataDraft;
  readonly saving: boolean;
  readonly onChange: (draft: MetadataDraft) => void;
}

function EditMetadata({ draft, saving, onChange }: EditMetadataProps): ReactNode {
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
              value={draft.tags}
              disabled={saving}
              onChange={(event) => onChange({ ...draft, tags: event.currentTarget.value })}
            />
          </label>
          <label className="mc-dialog-field">
            <span className="mc-dialog-label">{t("memoria.dialog.sensitivity")}</span>
            <select
              className="mc-dialog-textarea"
              value={draft.sensitivity}
              disabled={saving}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const sensitivity = MEMORY_SENSITIVITIES.find((known) => known === value);
                if (sensitivity !== undefined) onChange({ ...draft, sensitivity });
              }}
            >
              {MEMORY_SENSITIVITIES.map((value) => (
                <option key={value} value={value}>
                  {t(`memoria.dialog.sensitivity.${value}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
    </details>
  );
}

async function saveMemoryDraft(
  original: MemoryRecord,
  record: MemoryRecord,
  body: string,
  draft: MetadataDraft,
  write: { readonly correct: typeof correctMemory; readonly edit: typeof editMemory },
): Promise<MemoryRecord> {
  const patch = metadataPatch(original, draft);
  const revision = { expectedUpdatedAt: record.updatedAt };
  if (body !== original.body.trim())
    return (await write.correct(record.id, { ...patch, ...revision, body })).memory;
  if (Object.keys(patch).length === 0) return record;
  return (await write.edit(record.id, { ...patch, ...revision })).memory;
}

export function EditMemoryDialog({
  record,
  onSave,
  onClose,
  correctMemoryImpl = correctMemory,
  editMemoryImpl = editMemory,
}: EditMemoryDialogProps): ReactNode {
  const t = useTranslate();
  const [original] = useState(record);
  const [versionConflict, setVersionConflict] = useState(false);
  const contentChanged = versionConflict || editableFieldsChanged(original, record);
  const [body, setBody] = useState(record.body);
  const [draft, setDraft] = useState<MetadataDraft>(() => ({
    tags: personMemoryTags(record.tags).join(", "),
    sensitivity: record.provenance.sensitivity,
  }));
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
    if (contentChanged) return;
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
    try {
      onSave(
        await saveMemoryDraft(original, record, trimmedBody, draft, {
          correct: correctMemoryImpl,
          edit: editMemoryImpl,
        }),
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === "CONFLICT") setVersionConflict(true);
      else setError(explainMemoryFailure(err, "edit", t));
    } finally {
      setSaving(false);
    }
  }, [contentChanged, body, original, record, draft, correctMemoryImpl, editMemoryImpl, onSave, t]);

  function saveErrorMessage(): string | null {
    return contentChanged ? t("memoria.dialog.editConflict") : error;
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

          <div className="mc-dialog-field">
            <label htmlFor="edit-body" className="mc-dialog-label">
              {t("memoria.dialog.body")}
            </label>
            <textarea
              id="edit-body"
              ref={firstRef}
              className="mc-dialog-textarea"
              value={body}
              rows={5}
              onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
                setBody(e.target.value);
                // Typing clears the field-level validation state.
                if (bodyInvalid) {
                  setBodyInvalid(false);
                  setError(null);
                }
              }}
              disabled={saving}
              aria-required="true"
              aria-invalid={bodyInvalid}
              aria-describedby={bodyInvalid ? errorId : undefined}
            />
          </div>

          <EditMetadata draft={draft} saving={saving} onChange={setDraft} />

          {errorMessage !== null ? (
            <p id={errorId} role="alert" className="mc-dialog-error">
              {errorMessage}
            </p>
          ) : null}

          <div className="mc-dialog-actions">
            <button
              type="button"
              className="lk-btn lk-btn-ghost"
              onClick={onClose}
              disabled={saving}
            >
              {t("memoria.cancel")}
            </button>
            <button
              type="button"
              className="lk-btn lk-btn-primary"
              onClick={() => {
                void handleSave();
              }}
              disabled={saving || contentChanged}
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
