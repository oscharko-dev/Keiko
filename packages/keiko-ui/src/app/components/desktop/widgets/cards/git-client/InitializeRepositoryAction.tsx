"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { notifyGitRepositoryStateInvalidated } from "../git-repository-state-events";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatGitError, type GitClientSeam } from "./git-client-seam";
import { Button } from "../../shared/Button";
import { useRepositoryMessages } from "./git-repository-i18n";
import { SUBTLE_TEXT_STYLE } from "./git-client-styles";

interface InitializeRepositoryActionProps {
  readonly client: Pick<GitClientSeam, "initializeRepository">;
  readonly projectId: string;
}

type InitializationFailure = { readonly reason: string } | "detached";

interface InitializationFlow {
  readonly open: boolean;
  readonly busy: boolean;
  readonly error: InitializationFailure | null;
  /** True once an initialization was answered, with success or not. */
  readonly wasAnswered: () => boolean;
  readonly ask: () => void;
  readonly cancel: () => void;
  readonly confirm: () => void;
}

function useRepositoryInitialization({
  client,
  projectId,
}: InitializeRepositoryActionProps): InitializationFlow {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InitializationFailure | null>(null);

  // Dismissing a question only detaches its answer. The operation must still block
  // duplicate requests, record a failure and refresh the repository after settlement.
  const awaitingAnswer = useRef(false);
  const answered = useRef(false);
  const wasAnswered = useCallback((): boolean => answered.current, []);

  const confirm = (): void => {
    awaitingAnswer.current = true;
    setBusy(true);
    setError(null);
    void client
      .initializeRepository({ projectId, initialBranch: "main" })
      .then(
        (): void => setOpen(false),
        (cause: unknown): void => {
          setError(awaitingAnswer.current ? { reason: formatGitError(cause) } : "detached");
          reportClientDiagnostic(
            `[keiko] repository initialization failed: ${clientErrorSummary(cause)}`,
            { correlationId: correlationIdOf(cause) },
          );
        },
      )
      .finally((): void => {
        answered.current = true;
        setBusy(false);
        // Also after a failure: a timed-out `git init` can have created the repository, and a folder
        // another tool initialized meanwhile is refused. Either way the shown state is stale.
        notifyGitRepositoryStateInvalidated(projectId);
      });
  };

  const ask = (): void => {
    setError(null);
    setOpen(true);
  };
  const cancel = (): void => {
    awaitingAnswer.current = false;
    setOpen(false);
    setError(null);
  };
  return { open, busy, error, wasAnswered, ask, cancel, confirm };
}

/** Nothing outside the question holds the focus, so it would drop to the page body with the button. */
function focusLeavesWith(button: HTMLButtonElement): boolean {
  const focused = document.activeElement;
  return (
    focused === null ||
    focused === document.body ||
    focused === button ||
    focused.closest('[role="alertdialog"]') !== null
  );
}

/**
 * The button leaves the page once the folder is a repository. The focus then goes to the tab that
 * names the button's panel, unless the person already moved it elsewhere.
 */
function useFocusHandover(wasAnswered: () => boolean): RefObject<HTMLButtonElement | null> {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return (): void => {
      if (button === null || !wasAnswered() || !focusLeavesWith(button)) return;
      const tabId = button.closest('[role="tabpanel"]')?.getAttribute("aria-labelledby");
      if (tabId) document.getElementById(tabId)?.focus();
    };
  }, [wasAnswered]);
  return ref;
}

/**
 * Turns the selected ordinary folder into a local Git repository, only after the person confirms it
 * (ADR-0084, amendment of Issue #3494). Mount it keyed by `projectId`: an answer for one folder
 * never shows on another.
 */
export function InitializeRepositoryAction(props: InitializeRepositoryActionProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const messages = useRepositoryMessages();
  const { wasAnswered, ...flow } = useRepositoryInitialization(props);
  const { open, busy, error, ask, cancel, confirm } = flow;
  const actionRef = useFocusHandover(wasAnswered);
  return (
    <>
      <Button ref={actionRef} onClick={ask}>
        {t("gitClientWindow.initialize.action")}
      </Button>
      {open ? (
        <ConfirmDialog
          title={t("gitClientWindow.initialize.title")}
          body={t("gitClientWindow.initialize.body")}
          cancelLabel={t("gitClientWindow.confirm.cancel")}
          confirmLabel={
            busy ? t("gitClientWindow.initialize.busy") : t("gitClientWindow.initialize.action")
          }
          confirmBlocked={busy}
          onCancel={cancel}
          onConfirm={confirm}
        >
          <p style={{ ...SUBTLE_TEXT_STYLE, overflowWrap: "anywhere" }}>{props.projectId}</p>
          {error === "detached" ? (
            <output style={{ ...SUBTLE_TEXT_STYLE, display: "block" }}>
              {messages["gitClientWindow.ui.initializeIncomplete"]}
            </output>
          ) : null}
          {error === null || error === "detached" ? null : (
            <p role="alert" style={{ ...SUBTLE_TEXT_STYLE, color: "var(--feedback-danger)" }}>
              {t("gitClientWindow.initialize.failed", { reason: error.reason })}
            </p>
          )}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
