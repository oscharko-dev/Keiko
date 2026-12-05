"use client";

import { ApiError } from "@/lib/api-shared-primitives";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

// Issue #211, #4214 — the form a person corrects what Keiko knows with. It edits the text only:
// tags and sensitivity are Keiko's own bookkeeping and no longer a person's concern. Controlled:
// the caller owns the record; this dialog saves a correction and reports its successor.
//
// WCAG: focus is trapped while open, first field receives focus on open, Escape closes.
// focus-visible rings on all interactive elements. aria-modal on the dialog.

import { useCallback, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import type { MemoryRecord } from "@oscharko-dev/keiko-contracts";
import { correctMemory } from "@/lib/memory-api";

import { useDialogTabTrap } from "../../components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "../../components/desktop/native-element-styles";
import { explainMemoryFailure } from "./memory-failure";

interface EditMemoryDialogProps {
  readonly record: MemoryRecord;
  readonly onSave: (updated: MemoryRecord) => void;
  readonly onClose: () => void;
  readonly correctMemoryImpl?: typeof correctMemory;
}

function bodyChanged(
  original: MemoryRecord,
  current: MemoryRecord,
  versionConflict: boolean,
): boolean {
  return versionConflict || original.body !== current.body;
}

export function EditMemoryDialog({
  record,
  onSave,
  onClose,
  correctMemoryImpl = correctMemory,
}: EditMemoryDialogProps): ReactNode {
  const t = useTranslate();
  const [original] = useState(record);
  const [versionConflict, setVersionConflict] = useState(false);
  const contentChanged = bodyChanged(original, record, versionConflict);
  const [body, setBody] = useState(record.body);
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
      const saved =
        trimmedBody === original.body.trim()
          ? record
          : (
              await correctMemoryImpl(record.id, {
                body: trimmedBody,
                expectedUpdatedAt: record.updatedAt,
              })
            ).memory;
      onSave(saved);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setVersionConflict(true);
      else setError(explainMemoryFailure(err, "edit", t));
    } finally {
      setSaving(false);
    }
  }, [contentChanged, body, original, record, correctMemoryImpl, onSave, t]);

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
