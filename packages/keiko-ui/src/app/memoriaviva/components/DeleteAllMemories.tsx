"use client";

import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { MemoryWindowClearPreviewWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { helpTarget } from "../../components/desktop/help/helpTarget";
import { useDialogTabTrap } from "../../components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../components/desktop/hooks/useModalInteractionLock";
import { deleteAllWindowMemories, fetchMemoryClearPreview } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import type { LiveCodingSessionMemoryHold } from "@/lib/live-coding-session";
import { LiveCodingSessionWarning } from "@/app/components/desktop/LiveCodingSessionWarning";
import statusStyles from "@/app/components/desktop/MemoryDeletionStatus.module.css";
import { explainMemoryFailure, isChangedElsewhere } from "./memory-failure";

interface ConfirmDeleteAllProps {
  readonly count: number;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

// Escape cancels the confirmation before any other window handler sees the key.
function useEscapeToCancel(onCancel: () => void): void {
  useEffect(() => {
    const escape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener("keydown", escape, true);
    return (): void => document.removeEventListener("keydown", escape, true);
  }, [onCancel]);
}

function ConfirmDeleteAll({ count, onCancel, onConfirm }: ConfirmDeleteAllProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  const description = useId();
  const runningTasks = useId();
  useDialogTabTrap(dialog);
  useModalInteractionLock({ initialFocusRef: cancel });
  useEscapeToCancel(onCancel);
  return createPortal(
    <div className="mc-dialog-backdrop">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title}
        aria-describedby={`${description} ${runningTasks}`}
        className="mc-dialog"
        ref={dialog}
        tabIndex={-1}
      >
        <h2 id={title} className="mc-dialog-title">
          {t("memoria.confirmDeleteAll")}
        </h2>
        <p id={description} className="mc-dialog-body">
          {count === 1 ? t("memoria.clearOneEntry") : t("memoria.clearEntryCount", { count })}
        </p>
        <p id={runningTasks} className="mc-dialog-body">
          {t("memoria.clearRunningTasks")}
        </p>
        <div className="mc-dialog-actions">
          <button ref={cancel} type="button" className="lk-btn lk-btn-ghost" onClick={onCancel}>
            {t("memoria.cancel")}
          </button>
          <button type="button" className="lk-btn lk-btn-danger" onClick={onConfirm}>
            {t("memoria.deleteAll")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type ClearState =
  "idle" | "loading" | "deleting" | "deleted" | "deleted-held" | "deleted-maybe-held" | "empty";

const DELETED_STATES: Readonly<Record<LiveCodingSessionMemoryHold, ClearState>> = {
  certain: "deleted-held",
  possible: "deleted-maybe-held",
};

/** A running Coding task holds, or may hold, what it already received: the confirmation says so. */
function deletedState(hold: LiveCodingSessionMemoryHold | undefined): ClearState {
  return hold === undefined ? "deleted" : DELETED_STATES[hold];
}

function liveSessionHoldOf(state: ClearState): LiveCodingSessionMemoryHold | undefined {
  if (state === "deleted-held") return "certain";
  return state === "deleted-maybe-held" ? "possible" : undefined;
}

interface ClearControls {
  readonly state: ClearState;
  readonly preview: MemoryWindowClearPreviewWire | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly requestPreview: () => Promise<void>;
  readonly clear: (revision: string) => Promise<void>;
  readonly cancel: () => void;
}

function useClearMemoryWindow(t: ReturnType<typeof useOptionalWidgetTranslate>): ClearControls {
  const [state, setState] = useState<ClearState>("idle");
  const [preview, setPreview] = useState<MemoryWindowClearPreviewWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = state === "loading" || state === "deleting";
  async function requestPreview(): Promise<void> {
    if (busy) return;
    reportMemoryWindowAction("clear requested");
    setState("loading");
    setError(null);
    try {
      const shown = await fetchMemoryClearPreview();
      if (shown.count === 0) {
        notifyMemoryVaultViewChange({ kind: "cleared", ids: [] });
      }
      setPreview(shown.count === 0 ? null : shown);
      setState(shown.count === 0 ? "empty" : "idle");
    } catch (cause) {
      setError(explainMemoryFailure(cause, "load", t));
      setState("idle");
    }
  }
  async function clear(revision: string): Promise<void> {
    setPreview(null);
    setState("deleting");
    setError(null);
    try {
      const cleared = await deleteAllWindowMemories(revision);
      setState(deletedState(cleared.liveCodingSessionKeeps));
    } catch (cause) {
      setError(explainMemoryFailure(cause, "delete", t));
      setState("idle");
      if (isChangedElsewhere(cause)) {
        notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
      }
    }
  }
  return {
    state,
    preview,
    error,
    busy,
    requestPreview,
    clear,
    cancel: (): void => {
      reportMemoryWindowAction("clear cancelled");
      setPreview(null);
    },
  };
}

export function DeleteAllMemories(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { state, preview, error, busy, requestPreview, clear, cancel } = useClearMemoryWindow(t);
  const deleted = state === "deleted" || liveSessionHoldOf(state) !== undefined;
  return (
    <>
      <div className="mc-view-actions">
        <button
          type="button"
          className="lk-btn lk-btn-danger"
          aria-busy={busy}
          aria-disabled={busy}
          onClick={() => void requestPreview()}
          {...helpTarget("memoria.deleteAll")}
        >
          {t("memoria.deleteAll")}
        </button>
        {preview !== null && (
          <ConfirmDeleteAll
            count={preview.count}
            onCancel={cancel}
            onConfirm={() => void clear(preview.revision)}
          />
        )}
        {error !== null && (
          <p role="alert" className="lk-alert">
            {error}
          </p>
        )}
      </div>
      {/* Mounted before any deletion, below the action strip, so the outcome is announced and
        enlarged text wraps without moving the controls (#4698 review). */}
      <div role="status" aria-live="polite" className={statusStyles.cmpRegion}>
        {deleted ? <DeletedAllOutput hold={liveSessionHoldOf(state)} t={t} /> : null}
        {state === "empty" ? (
          <p className={statusStyles.cmpText}>{t("memoria.nothingToDelete")}</p>
        ) : null}
      </div>
    </>
  );
}

function DeletedAllOutput({
  hold,
  t,
}: {
  readonly hold: LiveCodingSessionMemoryHold | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  return (
    <>
      <p className={statusStyles.cmpText}>{t("memoria.deletedAll")}</p>
      <LiveCodingSessionWarning hold={hold} many translate={t} />
    </>
  );
}
