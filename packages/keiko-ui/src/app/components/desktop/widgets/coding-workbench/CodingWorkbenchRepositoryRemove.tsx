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
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";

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

/**
 * Why the last attempt failed: a Coding run still holds the runtime slot (its history must not
 * vanish under it), or any other failure, which only offers a retry.
 */
type RemovalFailure = "run-active" | "other";

interface RemovalState {
  /** The registered repository the dialog removes. */
  readonly target: string;
  readonly stage: RemovalStage;
  readonly busy: boolean;
  readonly failure?: RemovalFailure;
}

export interface RepositoryRemoval {
  readonly open: boolean;
  readonly state: RemovalState | null;
  /** Opens the confirmation for the chosen repository when `value` is the remove action. */
  readonly start: (value: string) => boolean;
  /** Opens the confirmation for a registration that can no longer be chosen (its folder is gone). */
  readonly startFor: (path: string) => void;
  readonly cancel: () => void;
  readonly confirm: () => void;
}

const firstConfirmation = (target: string): RemovalState => ({
  target,
  stage: "confirm",
  busy: false,
});

const FAILURE_TEXT: Readonly<Record<RemovalFailure, CodingWorkbenchMessageKey>> = {
  "run-active": "codingWorkbench.repository.removeRunActive",
  other: "codingWorkbench.repository.removeFailed",
};

function removalAnswer(error: unknown, state: RemovalState): RemovalState {
  const { target, stage } = state;
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "PROJECT_HAS_CODING_TASKS")
    return { target, stage: "confirm-with-tasks", busy: false };
  const failure = code === "ACTIVE_RUN_CONFLICT" ? "run-active" : "other";
  return { target, stage, busy: false, failure };
}

// The server refuses a repository that still holds Coding tasks until the person confirmed removing
// them too, so that answer asks the second, explicit question instead of failing.
export function useRepositoryRemoval(
  root: string | null,
  onRemoved: (path: string) => void,
): RepositoryRemoval {
  const [state, setState] = useState<RemovalState | null>(null);
  const start = useCallback(
    (value: string): boolean => {
      if (value !== REMOVE_REPOSITORY_ACTION) return false;
      if (root !== null) setState(firstConfirmation(root));
      return true;
    },
    [root],
  );
  const startFor = useCallback((path: string): void => {
    setState(firstConfirmation(path));
  }, []);
  const cancel = useCallback((): void => {
    setState(null);
  }, []);
  const confirm = useCallback((): void => {
    if (state === null || state.busy) return;
    setState({ target: state.target, stage: state.stage, busy: true });
    const removeCodingHistory = state.stage === "confirm-with-tasks";
    deleteProject(state.target, { removeCodingHistory })
      .then(() => {
        setState(null);
        // An open Coding History still lists the tasks that went with the repository.
        window.dispatchEvent(new Event(CODING_HISTORY_CHANGED));
        onRemoved(state.target);
      })
      .catch((error: unknown) => {
        const answer = removalAnswer(error, state);
        // The confirmation question is the expected answer; any other failure leaves its cause.
        if (answer.failure !== undefined) reportRemovalFailure(error);
        setState(answer);
      });
  }, [onRemoved, state]);
  return { open: state !== null, state, start, startFor, cancel, confirm };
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
  state,
  removal,
  t,
}: {
  readonly state: RemovalState;
  readonly removal: RepositoryRemoval;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { cancel, confirm } = removal;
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

// The title and the body share one size, so the question never reads smaller than its explanation.
const DIALOG_TEXT: CSSProperties = { margin: 0, font: "var(--text-body) / 1.5 var(--font-ui)" };

export function RepositoryRemoveDialog({
  removal,
  nameOf,
  t,
}: {
  readonly removal: RepositoryRemoval;
  /** The name the dialog shows for the repository at a path. */
  readonly nameOf: (path: string) => string;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { open, state, cancel } = removal;
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef, active: open });
  useEscapeToCancel(open, state?.busy === true, cancel);
  const descriptionId = useId();
  if (state === null) return null;
  const title = t("codingWorkbench.repository.removeTitle", { name: nameOf(state.target) });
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
        <h2 style={{ ...DIALOG_TEXT, fontWeight: "var(--weight-semibold)" }}>{title}</h2>
        <p id={descriptionId} style={{ ...DIALOG_TEXT, color: "var(--fg-muted)" }}>
          {t(bodyKey)}
        </p>
        {state.failure === undefined ? null : (
          <p role="alert" style={{ ...DIALOG_TEXT, color: "var(--fg-muted)" }}>
            {t(FAILURE_TEXT[state.failure])}
          </p>
        )}
        <RemoveDialogActions state={state} removal={removal} t={t} />
      </section>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
