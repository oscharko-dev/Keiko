"use client";

// Issue #189 Slice 4 — "beschriften": inline rename of a capsule's display name and
// description. Renders a quiet pencil beside the pod's name in the page header
// (knowledge-pods.html#pod); the open form takes the name's line; on save it
// PATCHes /capsules/:id and asks the parent to reload so every section reflects the new
// label. Metadata editing is intentionally not exposed yet (no store migration).

import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { useEffect, useRef, useState, type ReactNode, type Ref, type SubmitEvent } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { Icons } from "@/app/components/desktop/Icons";
import { renameCapsule, type RenameCapsulePatch } from "@/lib/local-knowledge-api";
import { useLocalKnowledgeTranslate as useTranslate } from "../local-knowledge-i18n";
import { formatError } from "../format-error";
import podRowStyles from "../pod-row.module.css";

// PascalCase names for the shared glyphs used as JSX components here.
const { edit: EditIcon } = Icons;

// Minimal patch: only fields that actually changed. Returns null when nothing changed so
// the caller can close the editor without a no-op request (the BFF rejects empty patches).
function buildPatch(
  name: string,
  description: string,
  originalName: string,
  originalDescription: string | undefined,
): RenameCapsulePatch | null {
  const patch: { displayName?: string; description?: string } = {};
  if (name !== originalName) patch.displayName = name;
  const trimmedDescription = description.trim();
  if (trimmedDescription !== (originalDescription ?? "")) patch.description = trimmedDescription;
  if (patch.displayName === undefined && patch.description === undefined) return null;
  return patch;
}

interface RenameFieldsProps {
  readonly name: string;
  readonly description: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly nameInputRef: Ref<HTMLInputElement>;
  readonly onNameChange: (value: string) => void;
  readonly onDescriptionChange: (value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
}

function RenameFields({
  name,
  description,
  busy,
  error,
  nameInputRef,
  onNameChange,
  onDescriptionChange,
  onCancel,
  onSubmit,
}: RenameFieldsProps): ReactNode {
  const t = useTranslate();
  const formRef = useRef<HTMLFormElement>(null);
  // Escape cancels the inline edit (#712 pattern): a document keydown listener scoped to this
  // form's lifetime — not a JSX handler on the non-interactive <form> (jsx-a11y). Only cancels
  // while focus is inside the form, and never mid-save, so a stray Escape can't tear the form
  // down under an in-flight PATCH.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || busy) return;
      const form = formRef.current;
      if (form?.contains(document.activeElement) === true) onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [busy, onCancel]);
  return (
    <form
      className="lkd-rename-form"
      aria-label={t("localKnowledge.detail.rename.formLabel")}
      onSubmit={onSubmit}
      ref={formRef}
    >
      <div className="dlg-field">
        <label htmlFor="lkd-rename-name" className="dlg-label">
          {t("localKnowledge.detail.rename.displayName")}
        </label>
        <input
          id="lkd-rename-name"
          type="text"
          className="dlg-input"
          ref={nameInputRef}
          value={name}
          disabled={busy}
          autoComplete="off"
          onChange={(event) => onNameChange(event.target.value)}
        />
      </div>
      <div className="dlg-field">
        <label htmlFor="lkd-rename-desc" className="dlg-label">
          {t("localKnowledge.detail.rename.description")}
        </label>
        <input
          id="lkd-rename-desc"
          type="text"
          className="dlg-input"
          value={description}
          disabled={busy}
          autoComplete="off"
          onChange={(event) => onDescriptionChange(event.target.value)}
        />
      </div>
      {error !== null ? (
        <div role="alert" aria-live="assertive" className="lk-alert">
          {error}
        </div>
      ) : null}
      <div className="lkd-rename-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
          {busy ? t("common.saving") : t("common.save")}
        </Button>
      </div>
    </form>
  );
}

export interface CapsuleRenameProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly displayName: string;
  readonly description?: string;
  readonly onRenamed: () => void;
  readonly renameImpl?: typeof renameCapsule;
}

export function CapsuleRename({
  capsuleId,
  displayName,
  description,
  onRenamed,
  renameImpl = renameCapsule,
}: CapsuleRenameProps): ReactNode {
  const t = useTranslate();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(displayName);
  const [draftDescription, setDraftDescription] = useState(description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const renameButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasEditingRef = useRef(false);

  // Focus management (WCAG 2.4.3, #712 pattern): opening replaces the focused Rename button
  // with the form — move focus into the first field; closing (cancel OR successful save)
  // unmounts the form — return focus to the re-mounted Rename button.
  useEffect(() => {
    if (editing) {
      nameInputRef.current?.focus();
    } else if (wasEditingRef.current) {
      renameButtonRef.current?.focus();
    }
    wasEditingRef.current = editing;
  }, [editing]);

  function open(): void {
    setName(displayName);
    setDraftDescription(description ?? "");
    setError(null);
    setEditing(true);
  }

  function cancel(): void {
    if (busy) return;
    setEditing(false);
    setError(null);
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setError(t("localKnowledge.detail.rename.nameRequired"));
      return;
    }
    const patch = buildPatch(trimmedName, draftDescription, displayName, description);
    if (patch === null) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await renameImpl(capsuleId, patch);
      setEditing(false);
      onRenamed();
    } catch (err) {
      setError(formatError(err, t));
    } finally {
      setBusy(false);
    }
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={podRowStyles.cmpIconButton}
        aria-label={t("localKnowledge.detail.rename.buttonFor", { name: displayName })}
        title={t("localKnowledge.detail.rename.button")}
        ref={renameButtonRef}
        onClick={open}
      >
        <EditIcon size={14} />
      </button>
    );
  }

  return (
    <RenameFields
      name={name}
      description={draftDescription}
      busy={busy}
      error={error}
      nameInputRef={nameInputRef}
      onNameChange={setName}
      onDescriptionChange={setDraftDescription}
      onCancel={cancel}
      onSubmit={(event) => void handleSubmit(event)}
    />
  );
}
