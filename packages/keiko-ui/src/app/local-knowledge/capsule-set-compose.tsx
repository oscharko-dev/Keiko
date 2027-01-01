"use client";

// Issue #189 Slice 4 — "zusammenlegen": non-destructive composition of existing capsules
// into a named CapsuleSet. The user picks a name and 1..CAPSULE_SET_MAX_MEMBERS capsules;
// POST /capsule-sets creates a set that references the members by id (no documents are
// moved or copied). Incompatible embedding identities across members are rejected
// server-side and surfaced here as a 400 — the UI cannot pre-validate identity.
// The refusal lives in `composeCapsules` (keiko-local-knowledge/src/composition.ts,
// CompositionError code `incompatible-embedding-identity`), which the capsule-set route maps to a
// 400; this comment described that gate for a release in which it did not exist (0.3.0 audit).

import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import { LevelGlyph } from "./level-glyph";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { useEffect, useId, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { CAPSULE_SET_MAX_MEMBERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { Dialog, dialogParts } from "@/app/components/desktop/widgets/shared/Dialog";
import {
  knowledgePodGuidanceText,
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
} from "./local-knowledge-i18n";
import { createCapsuleSet, type CapsuleListEntry } from "@/lib/local-knowledge-api";
import { STATUS_LABEL_KEYS } from "./connector-graph-types";
import { badgeState, shownLifecycleState } from "./failure-cause";
import { formatError } from "./format-error";
import podRowStyles from "./pod-row.module.css";
import { PodErrorNotice } from "./pod-error-notice";

function focusablesIn(root: HTMLElement): readonly HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])",
    ),
  );
}

function useComposeFocusTrap(
  dialogRef: React.RefObject<HTMLDialogElement | null>,
  busy: boolean,
  onCancel: () => void,
): void {
  // Capture the opener ONCE and restore focus to it when the dialog unmounts.
  // This must not depend on `busy`: the previous single effect re-ran on every
  // busy flip, and its cleanup refocused the trigger BEHIND the backdrop
  // mid-request (uiux-fix F033, C036).
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog !== null) focusablesIn(dialog)[0]?.focus();
    return () => trigger?.focus?.();
  }, [dialogRef]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const activeDialog: HTMLDialogElement = dialog;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = focusablesIn(activeDialog);
      if (focusables.length === 0) {
        // All controls are disabled while busy — keep Tab from escaping
        // behind the backdrop (uiux-fix F033, C036).
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
    activeDialog.addEventListener("keydown", handleKeyDown);
    return () => activeDialog.removeEventListener("keydown", handleKeyDown);
  }, [dialogRef, busy, onCancel]);

  // While busy every control is disabled, which blurs the focused element to
  // document.body. Park focus on the dialog container (tabIndex={-1}) instead;
  // when the request ends and the dialog is still open (error path), move it
  // back to the first control (uiux-fix F033, C036).
  const wasBusyRef = useRef(false);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (busy) {
      wasBusyRef.current = true;
      dialog.focus();
    } else if (wasBusyRef.current) {
      wasBusyRef.current = false;
      focusablesIn(dialog)[0]?.focus();
    }
  }, [dialogRef, busy]);
}

function MemberCheckbox({
  capsule,
  checked,
  disabled,
  onToggle,
}: {
  readonly capsule: CapsuleListEntry;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: (id: KnowledgeCapsuleId) => void;
}): ReactNode {
  const t = useTranslate();
  const guidance = capsule.knowledgePod?.guidance;
  const guidanceText = guidance === undefined ? undefined : knowledgePodGuidanceText(guidance, t);
  const guidanceId = useId();
  const describedBy = guidance === undefined ? undefined : guidanceId;
  return (
    <li className="lk-compose-member">
      <label className="lk-compose-member-label">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={describedBy}
          onChange={() => onToggle(capsule.id)}
        />
        <span className="lk-compose-member-name" title={capsule.displayName}>
          {capsule.displayName}
        </span>
        <span className="lk-badge" data-state={badgeState(shownLifecycleState(capsule))}>
          {t(STATUS_LABEL_KEYS[shownLifecycleState(capsule)])}
        </span>
        {guidance !== undefined && guidanceText !== undefined ? (
          <span className="lk-badge" data-state={guidance.tone === "danger" ? "error" : "stale"}>
            {guidanceText.label}
          </span>
        ) : null}
      </label>
      {guidanceText !== undefined ? (
        <small
          id={guidanceId}
          style={{ display: "block", marginLeft: 24, color: "var(--text-secondary)" }}
        >
          {guidanceText.description}
        </small>
      ) : null}
    </li>
  );
}

function validateSelection(name: string, count: number, t: I18nTranslate): string | null {
  if (name.trim().length === 0) return t("localKnowledge.set.validation.nameRequired");
  if (count === 0) return t("localKnowledge.set.validation.selectionRequired");
  if (count > CAPSULE_SET_MAX_MEMBERS) {
    return t("localKnowledge.set.validation.tooMany", { count: CAPSULE_SET_MAX_MEMBERS });
  }
  return null;
}

export interface CapsuleSetComposeDialogProps {
  readonly capsules: readonly CapsuleListEntry[];
  readonly onCancel: () => void;
  readonly onCreated: () => void;
  readonly createImpl?: typeof createCapsuleSet;
}

export function CapsuleSetComposeDialog({
  capsules,
  onCancel,
  onCreated,
  createImpl = createCapsuleSet,
}: CapsuleSetComposeDialogProps): ReactNode {
  const nameId = useId();
  const errorId = useId();
  const [failure, setFailure] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<KnowledgeCapsuleId>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useTranslate();
  useModalInteractionLock();
  useComposeFocusTrap(dialogRef, busy, onCancel);

  function toggle(id: KnowledgeCapsuleId): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (error !== null) setError(null);
    setFailure(null);
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const validation = validateSelection(name, selected.size, t);
    if (validation !== null) {
      setError(validation);
      return;
    }
    setBusy(true);
    setError(null);
    setFailure(null);
    try {
      await createImpl({ displayName: name.trim(), capsuleIds: [...selected] });
      onCreated();
    } catch (err) {
      setFailure(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  const nameInvalid = error === t("localKnowledge.set.validation.nameRequired");
  const selectionInvalid = error === t("localKnowledge.set.validation.selectionRequired");

  return (
    <Dialog dialogRef={dialogRef} title={t("localKnowledge.set.createTitle")}>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <label className={dialogParts.field} htmlFor={nameId}>
          <span className={dialogParts.label}>{t("localKnowledge.set.nameLabel")}</span>
          <input
            id={nameId}
            className={podRowStyles.cmpDialogInput}
            value={name}
            disabled={busy}
            autoComplete="off"
            aria-invalid={nameInvalid}
            aria-describedby={nameInvalid ? errorId : undefined}
            onChange={(event) => {
              setName(event.target.value);
              if (error !== null) setError(null);
              setFailure(null);
            }}
          />
        </label>
        <fieldset
          className="lk-compose-fieldset"
          disabled={busy}
          aria-invalid={selectionInvalid}
          aria-describedby={selectionInvalid ? errorId : undefined}
        >
          <legend className={dialogParts.label}>
            {t("localKnowledge.set.membersLegend", {
              selected: selected.size,
              max: CAPSULE_SET_MAX_MEMBERS,
            })}
          </legend>
          {capsules.length === 0 ? (
            <p className="lkd-empty-note">{t("localKnowledge.set.emptyMembers")}</p>
          ) : (
            <ul
              className="lk-compose-member-list"
              aria-label={t("localKnowledge.set.selectableMembers")}
            >
              {capsules.map((capsule) => (
                <MemberCheckbox
                  key={capsule.id}
                  capsule={capsule}
                  checked={selected.has(capsule.id)}
                  disabled={busy}
                  onToggle={toggle}
                />
              ))}
            </ul>
          )}
        </fieldset>
        {error !== null ? (
          <InlineMessage
            compact
            id={errorId}
            role="alert"
            tone="warn"
            title={error}
            icon={<LevelGlyph level="warn" />}
          />
        ) : null}
        {failure !== null ? <PodErrorNotice failed="createSet" message={failure} /> : null}
        <div className={dialogParts.actions}>
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
            {busy ? t("localKnowledge.create.creating") : t("localKnowledge.set.submit")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
