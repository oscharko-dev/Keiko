"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ApiError, deleteProject } from "@/lib/api";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../hooks/useModalInteractionLock";
import { PRIMARY_BTN, SECONDARY_BTN } from "../cards/git-client/git-client-styles";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

// The repository menu's entry that removes the chosen repository from Keiko. Like the add actions,
// its value can never name a folder: no path holds a NUL character.
const REMOVE_REPOSITORY_ACTION = "\u0000remove-repository";

export function repositoryRemoveOption(t: CodingWorkbenchTranslate): {
  readonly value: string;
  readonly label: string;
} {
  return { value: REMOVE_REPOSITORY_ACTION, label: t("codingWorkbench.repository.removeAction") };
}

function reportRemovalFailure(error: unknown): void {
  reportClientDiagnostic("[keiko] coding workbench repository removal failed", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
  });
}

type RemovalStage = "confirm" | "confirm-with-tasks";

interface RemovalState {
  readonly stage: RemovalStage;
  readonly busy: boolean;
  readonly failed: boolean;
}

export interface RepositoryRemoval {
  readonly open: boolean;
  readonly state: RemovalState;
  /** Opens the confirmation when `value` is the remove action and answers true, else false. */
  readonly start: (value: string) => boolean;
  readonly cancel: () => void;
  readonly confirm: () => void;
}

const FIRST_CONFIRMATION: RemovalState = { stage: "confirm", busy: false, failed: false };

// The server refuses a repository that still holds Coding tasks until the person confirmed removing
// them too, so that answer asks the second, explicit question instead of failing.
export function useRepositoryRemoval(
  root: string | null,
  onRemoved: () => void,
): RepositoryRemoval {
  const [state, setState] = useState<RemovalState | null>(null);
  const start = useCallback(
    (value: string): boolean => {
      if (value !== REMOVE_REPOSITORY_ACTION) return false;
      if (root !== null) setState(FIRST_CONFIRMATION);
      return true;
    },
    [root],
  );
  const cancel = useCallback((): void => {
    setState(null);
  }, []);
  const confirm = useCallback((): void => {
    if (root === null || state === null || state.busy) return;
    setState({ ...state, busy: true, failed: false });
    const removeCodingHistory = state.stage === "confirm-with-tasks";
    deleteProject(root, { removeCodingHistory })
      .then(() => {
        setState(null);
        // An open Coding History still lists the tasks that went with the repository.
        window.dispatchEvent(new Event(CODING_HISTORY_CHANGED));
        onRemoved();
      })
      .catch((error: unknown) => {
        const hasTasks = error instanceof ApiError && error.code === "PROJECT_HAS_CODING_TASKS";
        // The confirmation question is the expected answer; any other failure leaves its cause.
        if (!hasTasks) reportRemovalFailure(error);
        setState(
          hasTasks
            ? { stage: "confirm-with-tasks", busy: false, failed: false }
            : { stage: state.stage, busy: false, failed: true },
        );
      });
  }, [onRemoved, root, state]);
  return {
    open: state !== null,
    state: state ?? FIRST_CONFIRMATION,
    start,
    cancel,
    confirm,
  };
}

const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 100,
  display: "grid",
  placeItems: "center",
  background: "color-mix(in oklch, var(--surface-primary) 45%, transparent)",
};

const PANEL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-4)",
  width: "min(440px, calc(100vw - 48px))",
  padding: "var(--space-5)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-lg)",
  background: "var(--surface-primary)",
  boxShadow: "var(--shadow-pop)",
};

function RemoveDialogActions({
  removal,
  t,
}: {
  readonly removal: RepositoryRemoval;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { state, cancel, confirm } = removal;
  const confirmKey =
    state.stage === "confirm-with-tasks"
      ? "codingWorkbench.repository.removeWithTasksConfirm"
      : "codingWorkbench.repository.removeConfirm";
  return (
    <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-3)" }}>
      <button type="button" style={SECONDARY_BTN} onClick={cancel} disabled={state.busy}>
        {t("codingWorkbench.repository.removeCancel")}
      </button>
      <button type="button" style={PRIMARY_BTN} onClick={confirm} disabled={state.busy}>
        {state.busy ? t("codingWorkbench.repository.removing") : t(confirmKey)}
      </button>
    </div>
  );
}

function useEscapeToCancel(open: boolean, busy: boolean, cancel: () => void): void {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) cancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, busy, cancel]);
}

export function RepositoryRemoveDialog({
  removal,
  name,
  t,
}: {
  readonly removal: RepositoryRemoval;
  readonly name: string;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { open, state, cancel } = removal;
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef, active: open });
  useEscapeToCancel(open, state.busy, cancel);
  const descriptionId = useId();
  if (!open) return null;
  const title = t("codingWorkbench.repository.removeTitle", { name });
  const bodyKey =
    state.stage === "confirm-with-tasks"
      ? "codingWorkbench.repository.removeWithTasksBody"
      : "codingWorkbench.repository.removeBody";
  const dialog = (
    <div
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      aria-describedby={descriptionId}
      tabIndex={-1}
      style={OVERLAY_STYLE}
    >
      <section style={PANEL_STYLE}>
        <h2 style={{ margin: 0, font: "var(--weight-semibold) var(--text-body) var(--font-ui)" }}>
          {title}
        </h2>
        <p id={descriptionId} style={{ margin: 0, color: "var(--fg-muted)" }}>
          {t(bodyKey)}
        </p>
        {state.failed ? (
          <p role="alert" style={{ margin: 0, color: "var(--fg-muted)" }}>
            {t("codingWorkbench.repository.removeFailed")}
          </p>
        ) : null}
        <RemoveDialogActions removal={removal} t={t} />
      </section>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
