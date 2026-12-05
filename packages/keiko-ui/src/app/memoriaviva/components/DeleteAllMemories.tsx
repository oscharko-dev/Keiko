"use client";

import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogTabTrap } from "../../components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../components/desktop/hooks/useModalInteractionLock";
import { deleteAllWindowMemories } from "@/lib/memory-api";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { explainMemoryFailure } from "./memory-failure";

function ConfirmDeleteAll({
  onCancel,
  onConfirm,
}: {
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  useDialogTabTrap(dialog);
  useModalInteractionLock({ initialFocusRef: cancel });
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
  return createPortal(
    <div className="mc-dialog-backdrop">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title}
        className="mc-dialog"
        ref={dialog}
        tabIndex={-1}
      >
        <h2 id={title} className="mc-dialog-title">
          {t("memoria.confirmDeleteAll")}
        </h2>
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

export function DeleteAllMemories(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [state, setState] = useState<"idle" | "confirming" | "deleting" | "deleted">("idle");
  const [error, setError] = useState<string | null>(null);
  async function clear(): Promise<void> {
    setState("deleting");
    setError(null);
    try {
      await deleteAllWindowMemories();
      setState("deleted");
    } catch (cause) {
      setError(explainMemoryFailure(cause, "delete", t));
      setState("idle");
    }
  }
  return (
    <div className="mc-view-actions">
      <button
        type="button"
        className="lk-btn lk-btn-danger"
        aria-busy={state === "deleting"}
        disabled={state === "deleting"}
        onClick={() => {
          reportMemoryWindowAction("clear requested");
          setState("confirming");
        }}
      >
        {t("memoria.deleteAll")}
      </button>
      {state === "confirming" && (
        <ConfirmDeleteAll
          onCancel={() => {
            reportMemoryWindowAction("clear cancelled");
            setState("idle");
          }}
          onConfirm={() => {
            void clear();
          }}
        />
      )}
      {error !== null && (
        <p role="alert" className="lk-alert">
          {error}
        </p>
      )}
      {state === "deleted" && <output>{t("memoria.deletedAll")}</output>}
    </div>
  );
}
