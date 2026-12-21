"use client";

import { helpTarget } from "../../components/desktop/help/helpTarget";
import { NATIVE_FIELDSET_RESET_STYLE } from "../../components/desktop/native-element-styles";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

// Issue #211, #4214 — what a person can do with one memory: correct it, pin or unpin it, delete it.
// Nobody approves a memory, so there is no accept, reject, archive or forget step. Deleting is
// direct and needs no confirmation: the memory is gone and Keiko does not learn it again.
//
// A record Keiko does not use (an old `proposed` one) offers delete only; it is never accepted here.
//
// WCAG: every button >= 24px target size (lk-btn height is 30px). focus-visible rings via
// .lk-btn:focus-visible. aria-busy on in-flight buttons. aria-pressed is NOT used: these are action
// buttons, not toggles.

import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import { deleteMemory, pinMemory, unpinMemory } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import type { LiveCodingSessionMemoryHold } from "@/lib/live-coding-session";

import { explainMemoryFailure, isChangedElsewhere } from "./memory-failure";
import { EditMemoryDialog } from "./EditMemoryDialog";

type BusyAction = "pin" | "unpin" | "delete" | "refresh" | null;

interface MemoryActionsProps {
  readonly contentPending?: boolean;
  /** The shown text is not vouched for (changed elsewhere, not read again yet): no control shows or edits it. */
  readonly textHidden?: boolean;
  readonly record: MemoryRecord;
  /** `liveCodingSessionKeeps`: a running Coding task holds, or may hold, a deleted memory's text. */
  readonly onRecordChange: (
    updated: MemoryRecord | null,
    liveCodingSessionKeeps?: LiveCodingSessionMemoryHold,
    startedEpoch?: number,
  ) => void;
  /** The view's invalidation count; a write hands back the count it started under (#4698 review). */
  readonly viewEpoch?: () => number;
  readonly viewOrigin?: symbol | undefined;
  readonly confirmedDraftRead?: number | undefined;
  readonly onRetryDraftRead?: (() => void) | undefined;
  readonly pinImpl?: typeof pinMemory;
  readonly unpinImpl?: typeof unpinMemory;
  readonly deleteImpl?: typeof deleteMemory;
}

function PinToggleButton({
  body,
  textHidden,
  pinned,
  busy,
  onPin,
  onUnpin,
}: {
  readonly body: string;
  readonly textHidden: boolean;
  readonly pinned: boolean;
  readonly busy: BusyAction;
  readonly onPin: () => void;
  readonly onUnpin: () => void;
}): ReactNode {
  const t = useTranslate();
  const current = pinned ? "unpin" : "pin";
  const entryLabel = pinned ? "memoria.actions.unpinEntry" : "memoria.actions.pinEntry";
  // Hidden text is named by no label either; the visible "Pin"/"Unpin" names the button then.
  const label = textHidden ? undefined : t(entryLabel, { entry: body.slice(0, 60) });
  return (
    <button
      type="button"
      className="lk-btn lk-btn-ghost"
      aria-disabled={busy !== null}
      aria-busy={busy === current}
      onClick={pinned ? onUnpin : onPin}
      aria-label={label}
      {...helpTarget("memoria.actions.pin")}
    >
      {t(pinned ? "memoria.actions.unpin" : "memoria.actions.pin")}
    </button>
  );
}

// A written record, with the invalidation count its write started under when the view counts them.
function publishChange(
  onRecordChange: MemoryActionsProps["onRecordChange"],
  updated: MemoryRecord,
  startedEpoch: number | undefined,
): void {
  if (startedEpoch === undefined) onRecordChange(updated);
  else onRecordChange(updated, undefined, startedEpoch);
}

function changePinForView(
  mutate: typeof pinMemory,
  id: MemoryId,
  origin: symbol | undefined,
): ReturnType<typeof pinMemory> {
  return origin === undefined ? mutate(id) : mutate(id, undefined, origin);
}

function useMemoryActionRunner(
  contentPending: boolean,
  recordId: string,
): readonly [BusyAction, string | null, (action: BusyAction, fn: () => Promise<void>) => void] {
  const t = useTranslate();
  const [actionInFlight, setActionInFlight] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  // The dialog's trigger stays mounted and focusable while the canonical record reloads.
  const busy = contentPending ? "refresh" : actionInFlight;
  // Buttons use aria-disabled plus this guard instead of native disabled so the pressed button keeps
  // keyboard focus while busy (uiux-fix F005, PR #823 pattern).
  const run = useCallback(
    (action: BusyAction, fn: () => Promise<void>): void => {
      if (busy !== null) return;
      setActionInFlight(action);
      setError(null);
      fn()
        .catch((err: unknown) => {
          setError(explainMemoryFailure(err, action === "delete" ? "delete" : "pin", t));
          // Changed elsewhere: show what is there now.
          if (isChangedElsewhere(err)) {
            notifyMemoryVaultViewChange({ kind: "updated", ids: [recordId] });
          }
        })
        .finally(() => {
          setActionInFlight(null);
        });
    },
    [busy, recordId, t],
  );
  return [busy, error, run];
}

export function MemoryActions({
  record,
  contentPending = false,
  textHidden = false,
  onRecordChange,
  viewEpoch,
  viewOrigin,
  confirmedDraftRead,
  onRetryDraftRead,
  pinImpl = pinMemory,
  unpinImpl = unpinMemory,
  deleteImpl = deleteMemory,
}: MemoryActionsProps): ReactNode {
  const t = useTranslate();
  const [busy, error, run] = useMemoryActionRunner(contentPending, record.id);
  const [showCorrect, setShowCorrect] = useState(false);
  const id = record.id as MemoryId;
  const unused = record.status !== "accepted";

  const correctBlocked = busy !== null || textHidden;
  const handleOpenCorrect = useCallback((): void => {
    if (!correctBlocked) setShowCorrect(true);
  }, [correctBlocked]);
  const handleDelete = useCallback((): void => {
    run("delete", async () => {
      const deleted = await deleteImpl(id, undefined, record.updatedAt);
      onRecordChange(null, deleted?.liveCodingSessionKeeps);
    });
  }, [deleteImpl, id, onRecordChange, record.updatedAt, run]);
  const handlePin = useCallback((): void => {
    run("pin", async () => {
      const startedEpoch = viewEpoch?.();
      publishChange(
        onRecordChange,
        (await changePinForView(pinImpl, id, viewOrigin)).memory,
        startedEpoch,
      );
    });
  }, [id, onRecordChange, pinImpl, run, viewEpoch, viewOrigin]);
  const handleUnpin = useCallback((): void => {
    run("unpin", async () => {
      const startedEpoch = viewEpoch?.();
      publishChange(
        onRecordChange,
        (await changePinForView(unpinImpl, id, viewOrigin)).memory,
        startedEpoch,
      );
    });
  }, [id, onRecordChange, run, unpinImpl, viewEpoch, viewOrigin]);

  return (
    <fieldset
      className="mc-actions"
      aria-label={t("memoria.actions")}
      style={NATIVE_FIELDSET_RESET_STYLE}
    >
      {unused ? null : (
        <>
          <button
            type="button"
            className="lk-btn lk-btn-ghost"
            aria-disabled={correctBlocked}
            onClick={handleOpenCorrect}
            aria-label={t("memoria.actions.correctLabel")}
            {...helpTarget("memoria.actions.correct")}
          >
            {t("memoria.actions.correct")}
          </button>
          <PinToggleButton
            body={record.body}
            textHidden={textHidden}
            pinned={record.pinned}
            busy={busy}
            onPin={handlePin}
            onUnpin={handleUnpin}
          />
        </>
      )}
      <button
        type="button"
        className="lk-btn lk-btn-danger"
        aria-disabled={busy !== null}
        aria-busy={busy === "delete"}
        onClick={handleDelete}
        aria-label={t("memoria.actions.deleteLabel")}
        {...helpTarget("memoria.deleteRecord")}
      >
        {t("memoria.deleteRecord")}
      </button>

      {error === null ? null : (
        <p role="alert" aria-live="assertive" className="mc-action-error">
          {error}
        </p>
      )}

      {showCorrect ? (
        <EditMemoryDialog
          record={record}
          textHidden={textHidden}
          textReading={contentPending}
          viewEpoch={viewEpoch}
          viewOrigin={viewOrigin}
          confirmedDraftRead={confirmedDraftRead}
          onRetryDraftRead={onRetryDraftRead}
          onSave={(updated, startedEpoch) => {
            setShowCorrect(false);
            publishChange(onRecordChange, updated, startedEpoch);
          }}
          onClose={() => {
            setShowCorrect(false);
          }}
        />
      ) : null}
    </fieldset>
  );
}
