"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { correlationIdOf } from "@/lib/client-error-summary";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind, newClientCorrelationId, responseCorrelationIdOf } from "@/lib/http";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import {
  nativeFileDialogSupported,
  pickWithNativeDialog,
  type NativeDialogPickOutcome,
} from "@/lib/native-file-dialog";
import type { ProjectWithAvailability } from "@/lib/types";
import type { ClientGitClientOperationKind } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { Icons } from "../../../Icons";
import { useNativeFileDialogCapability } from "../../../hooks/useNativeFileDialogCapability";
import { useDialogTabTrap } from "../../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../../hooks/useModalInteractionLock";
import { reportGitClientOperationDiagnostic } from "./git-client-operation-diagnostics";
import type { GitClientSeam } from "./git-client-seam";
import {
  repositoryAddFailureKey,
  repositoryAddRefusal,
  type RepositoryAddMode,
} from "./repository-add-refusal";
import {
  INPUT_STYLE,
  PRIMARY_BTN,
  SECONDARY_BTN,
  SUBTLE_TEXT_STYLE,
  disabledStyle,
} from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const CloseIcon = Icons.close;
const FolderIcon = Icons.folder;

const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "grid",
  placeItems: "center",
  padding: "var(--space-5)",
  background: "color-mix(in oklch, var(--surface-backdrop, #000) 55%, transparent)",
  zIndex: 1000,
};

const DIALOG_STYLE: CSSProperties = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-5)",
  width: "min(440px, 100%)",
  maxHeight: "100%",
  overflow: "auto",
  margin: 0,
  padding: "var(--space-6)",
  border: 0,
  borderRadius: "var(--radius)",
  background: "var(--card)",
  boxShadow: "var(--shadow-pop)",
};

// The form is the dialog's only child, so it carries the dialog's column layout.
const FORM_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-5)",
  margin: 0,
};

const FIELD_LABEL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-3)",
  font: "600 11px var(--font-ui)",
  textTransform: "uppercase",
  letterSpacing: "0.02em",
  color: "var(--fg-faint)",
};

const MODE_TAB_STYLE: CSSProperties = {
  ...SECONDARY_BTN,
  flex: 1,
};

const MODE_TAB_ACTIVE_STYLE: CSSProperties = {
  border: "1px solid var(--accent-line)",
  background: "var(--accent-dim)",
  color: "var(--accent-text)",
};

type AddMode = RepositoryAddMode;

interface AddRepositoryDialogProps {
  readonly client: GitClientSeam;
  readonly onAdded: (project: ProjectWithAvailability) => void;
  readonly onClose: () => void;
  readonly initialMode?: AddMode | undefined;
  /** A folder the person already chose in the system folder chooser (open mode only). */
  readonly initialLocalPath?: string | undefined;
  /** Opens `initialLocalPath` at once, so a chosen folder needs no second click (#4616). */
  readonly submitOnOpen?: boolean | undefined;
  /** What the system folder chooser answered before the dialog opened, such as a failure. */
  readonly initialPickerOutcome?: NativeDialogPickOutcome | undefined;
}

// `AddMode` is a UI-only label ("open" reads as "open local repository" in the mode tabs); the
// wire vocabulary (PR #3625 review) names the actual git-client seam method invoked instead, so a
// reader of the activity log never has to know this component's own internal mode naming.
// An example path in the form of the person's own operating system: a Windows browser shows a drive
// path, every other one a POSIX path (#4491, Windows 1.5.9 lab).
export function examplePath(
  folder: string,
  userAgent: string = globalThis.navigator.userAgent,
): string {
  return userAgent.includes("Windows")
    ? `C:\\Users\\me\\Work\\${folder}`
    : `/Users/me/Work/${folder}`;
}

function gitClientAddOperation(mode: AddMode): ClientGitClientOperationKind {
  return mode === "clone" ? "repository-clone" : "repository-register";
}

// Every failure reads as a localized sentence: its own, its class's, or a generic one. The server's
// English message and its internal code never reach the person (#4616).
function addFailureMessage(err: unknown, mode: AddMode, t: OptionalWidgetTranslate): string {
  return t(repositoryAddFailureKey(err, mode));
}

function pickerProblem(
  outcome: NativeDialogPickOutcome,
  t: OptionalWidgetTranslate,
): string | null {
  if (outcome.kind === "busy") return t("gitClientWindow.addRepository.pickerBusy");
  if (outcome.kind === "unsupported") return t("gitClientWindow.addRepository.pickerUnsupported");
  if (outcome.kind !== "error") return null;
  return outcome.denied === true
    ? t("gitClientWindow.addRepository.refusal.folder-denied")
    : t("gitClientWindow.addRepository.pickerFailed");
}

// A folder the system chooser handed over and Keiko refused is a refused addition, so the Activity
// Log records the same closed refusal a refused path would (#4616). Recorded once per dialog.
function useChooserRefusalDiagnostic(outcome: NativeDialogPickOutcome | undefined): void {
  const recorded = useRef(false);
  useEffect(() => {
    if (recorded.current || outcome?.kind !== "error" || outcome.denied !== true) return;
    recorded.current = true;
    const operation = "repository-register";
    const correlationId = newClientCorrelationId();
    reportGitClientOperationDiagnostic(
      `git-client: add-repository ${operation} started`,
      { operation, outcome: "started" },
      { correlationId },
    );
    reportGitClientOperationDiagnostic(
      `git-client: add-repository ${operation} failed`,
      { operation, outcome: "failed", refusal: "folder-denied" },
      { correlationId, errorKind: "permission-denied" },
    );
  }, [outcome]);
}

function submitButtonLabel(busy: boolean, mode: AddMode, t: OptionalWidgetTranslate): string {
  let label: string;
  if (busy) {
    label = t("gitClientWindow.addRepository.adding");
  } else if (mode === "clone") {
    label = t("gitClientWindow.addRepository.clone");
  } else {
    label = t("gitClientWindow.addRepository.open");
  }
  return label;
}

export function AddRepositoryDialog({
  client,
  onAdded,
  onClose,
  initialMode = "clone",
  initialLocalPath = "",
  submitOnOpen = false,
  initialPickerOutcome,
}: AddRepositoryDialogProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [mode, setMode] = useState<AddMode>(initialMode);
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [destinationPath, setDestinationPath] = useState("");
  const [localPath, setLocalPath] = useState(initialLocalPath);
  const [busy, setBusy] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    initialPickerOutcome === undefined ? null : pickerProblem(initialPickerOutcome, t),
  );
  useChooserRefusalDiagnostic(initialPickerOutcome);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  const nativeDialogSupported = useNativeFileDialogCapability();
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef });

  // #3646: Cancel/Escape/backdrop close this dialog while a clone/register request is still in
  // flight (`busy` disables the submit button, the mode tabs and the folder chooser, never Cancel).
  // The dialog then unmounts, but
  // nothing previously cancelled the pending request, so its eventual resolution still called
  // `onAdded`/`onClose` and silently activated the result the user had already dismissed. Once
  // this instance is gone, its own settle handlers below become no-ops instead.
  const closedRef = useRef(false);
  useEffect((): (() => void) => {
    // React replays setup/cleanup in StrictMode. Only an actual unmount discards a response.
    closedRef.current = false;
    return (): void => {
      closedRef.current = true;
    };
  }, []);

  // Move initial focus into the dialog (first field, or the dialog container itself when a
  // mode has no field yet) so the Tab trap and Escape handler — both bound to the dialog —
  // start receiving keys immediately. Re-runs on mode switch because the field changes.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      (firstFieldRef.current ?? dialogRef.current)?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [mode]);

  const canSubmit =
    mode === "clone"
      ? repositoryUrl.trim() !== "" && destinationPath.trim() !== ""
      : localPath.trim() !== "";

  const addRepository = (correlationId: string): ReturnType<GitClientSeam["registerRepository"]> =>
    mode === "clone"
      ? client.cloneRepository(
          {
            repositoryUrl: repositoryUrl.trim(),
            destinationPath: destinationPath.trim(),
          },
          correlationId,
        )
      : client.registerRepository({ path: localPath.trim() }, correlationId);

  const submit = (): void => {
    if (busy || !canSubmit) return;
    setBusy(true);
    setError(null);
    const operation = gitClientAddOperation(mode);
    const correlationId = newClientCorrelationId();
    reportGitClientOperationDiagnostic(
      `git-client: add-repository ${operation} started`,
      { operation, outcome: "started" },
      { correlationId },
    );
    void addRepository(correlationId).then(
      (res) => {
        // #3646: evidence survives dismissal, but a dismissed result never activates a repository.
        const outcome = closedRef.current ? "discarded-succeeded" : "succeeded";
        reportGitClientOperationDiagnostic(
          `git-client: add-repository ${operation} ${outcome}`,
          { operation, outcome },
          { correlationId: responseCorrelationIdOf(res) ?? correlationId },
        );
        if (closedRef.current) return;
        setBusy(false);
        onAdded(res.project);
        onClose();
      },
      (err: unknown) => {
        const outcome = closedRef.current ? "discarded-failed" : "failed";
        reportGitClientOperationDiagnostic(
          `git-client: add-repository ${operation} ${outcome}`,
          {
            operation,
            outcome,
            ...(outcome === "failed" ? { refusal: repositoryAddRefusal(err, mode) } : {}),
          },
          {
            correlationId: correlationIdOf(err) ?? correlationId,
            errorKind: bffRequestErrorKind(err),
            errorEvidence: clientErrorEvidence(err),
          },
        );
        if (closedRef.current) return;
        setBusy(false);
        setError(addFailureMessage(err, mode, t));
      },
    );
  };

  // A folder chosen in the system chooser opens at once (#4616). The first render's `submit` holds
  // exactly that folder; the ref keeps StrictMode's replayed effect from sending it twice.
  const submittedOnOpen = useRef(false);
  const submitOnMount = useRef(submit);
  useEffect(() => {
    if (!submitOnOpen || initialMode !== "open" || submittedOnOpen.current) return;
    submittedOnOpen.current = true;
    submitOnMount.current();
  }, [initialMode, submitOnOpen]);

  // A cancelled chooser changes nothing, a standing refusal included. A picked folder lands in the
  // path field, which takes the focus, so the person reads it and opens it with Enter. Where Keiko
  // has no chooser, the button says so instead of doing nothing.
  const chooseLocalRepository = useCallback((): void => {
    if (pickingFolder || busy) return;
    setPickingFolder(true);
    // The capability may still be unknown (the hook starts at false): ask before saying "unavailable".
    void (nativeDialogSupported ? Promise.resolve(true) : nativeFileDialogSupported())
      .then((supported): Promise<NativeDialogPickOutcome> =>
        supported
          ? pickWithNativeDialog({
              mode: "open-directory",
              title: t("gitClientWindow.addRepository.chooseLocal"),
              ...(localPath.trim().length > 0 ? { defaultPath: localPath.trim() } : {}),
            })
          : Promise.resolve({ kind: "unsupported" }),
      )
      .then((outcome): void => {
        if (outcome.kind === "picked") {
          setLocalPath(outcome.paths[0] ?? "");
          setError(null);
          firstFieldRef.current?.focus();
          return;
        }
        const problem = pickerProblem(outcome, t);
        if (problem !== null) setError(problem);
      })
      .finally(() => setPickingFolder(false));
  }, [busy, localPath, nativeDialogSupported, pickingFolder, t]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  const dialog = (
    <div style={OVERLAY_STYLE} onPointerDown={onClose}>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the native dialog owns Escape and backdrop pointer containment */}
      <dialog
        open
        ref={dialogRef}
        aria-modal="true"
        aria-label={t("gitClientWindow.addRepository.title")}
        tabIndex={-1}
        style={DIALOG_STYLE}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <form
          style={FORM_STYLE}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-4)" }}>
            <h2 style={{ margin: 0, font: "600 17px var(--font-ui)", color: "var(--fg)" }}>
              {t("gitClientWindow.addRepository.title")}
            </h2>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              style={{ ...SECONDARY_BTN, padding: "0 var(--space-3)" }}
              onClick={onClose}
              aria-label={t("gitClientWindow.addRepository.close")}
              title={t("gitClientWindow.addRepository.close")}
            >
              <CloseIcon size={14} />
            </button>
          </div>

          <fieldset
            style={{ display: "flex", gap: "var(--space-3)", margin: 0, padding: 0, border: 0 }}
            aria-label={t("gitClientWindow.addRepository.mode")}
          >
            <button
              type="button"
              aria-pressed={mode === "clone"}
              disabled={busy}
              style={{
                ...MODE_TAB_STYLE,
                ...(mode === "clone" ? MODE_TAB_ACTIVE_STYLE : {}),
                ...disabledStyle(busy),
              }}
              onClick={() => {
                setMode("clone");
                setError(null);
              }}
            >
              {t("gitClientWindow.addRepository.clone")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "open"}
              disabled={busy}
              style={{
                ...MODE_TAB_STYLE,
                ...(mode === "open" ? MODE_TAB_ACTIVE_STYLE : {}),
                ...disabledStyle(busy),
              }}
              onClick={() => {
                setMode("open");
                setError(null);
              }}
            >
              {t("gitClientWindow.addRepository.openLocal")}
            </button>
          </fieldset>

          {mode === "clone" ? (
            <>
              <label style={FIELD_LABEL_STYLE}>
                {t("gitClientWindow.addRepository.repositoryUrl")}
                {/* No text-node space intended: FIELD_LABEL_STYLE stacks label and input via a
                  CSS column layout, not inline text flow. */}
                <input
                  ref={firstFieldRef}
                  style={INPUT_STYLE}
                  value={repositoryUrl}
                  onChange={(event) => {
                    setRepositoryUrl(event.target.value);
                    setError(null);
                  }}
                  aria-label={t("gitClientWindow.addRepository.repositoryUrl")}
                  placeholder="https://github.com/org/repo.git"
                />
              </label>
              <label style={FIELD_LABEL_STYLE}>
                {t("gitClientWindow.addRepository.cloneDestination")}
                {/* No text-node space intended: FIELD_LABEL_STYLE stacks label and input via a
                  CSS column layout, not inline text flow. */}
                <input
                  style={INPUT_STYLE}
                  value={destinationPath}
                  onChange={(event) => {
                    setDestinationPath(event.target.value);
                    setError(null);
                  }}
                  aria-label={t("gitClientWindow.addRepository.cloneDestination")}
                  placeholder={examplePath("repo")}
                />
              </label>
            </>
          ) : (
            <label style={FIELD_LABEL_STYLE}>
              {t("gitClientWindow.addRepository.localPath")}
              <span style={{ display: "flex", gap: "var(--space-3)" }}>
                <input
                  ref={firstFieldRef}
                  style={{ ...INPUT_STYLE, flex: 1 }}
                  value={localPath}
                  onChange={(event) => {
                    setLocalPath(event.target.value);
                    setError(null);
                  }}
                  aria-label={t("gitClientWindow.addRepository.localPath")}
                  placeholder={examplePath("existing-repo")}
                />
                <button
                  type="button"
                  style={{
                    ...SECONDARY_BTN,
                    padding: "0 var(--space-3)",
                    ...disabledStyle(busy || pickingFolder || !nativeDialogSupported),
                  }}
                  onClick={chooseLocalRepository}
                  // Stays focusable while the chooser is open or a request is pending, so the focus is
                  // not lost to the page; a folder picked then would land beside a running request.
                  aria-disabled={busy || pickingFolder || !nativeDialogSupported || undefined}
                  aria-label={t("gitClientWindow.addRepository.chooseLocal")}
                  title={t("gitClientWindow.addRepository.chooseLocal")}
                >
                  <FolderIcon size={16} />
                </button>
              </span>
            </label>
          )}

          {error !== null ? (
            <p role="alert" style={{ ...SUBTLE_TEXT_STYLE, color: "var(--fg)" }}>
              {error}
            </p>
          ) : null}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-4)" }}>
            <button type="button" style={SECONDARY_BTN} onClick={onClose}>
              {t("gitClientWindow.addRepository.cancel")}
            </button>
            <button
              type="submit"
              style={{ ...PRIMARY_BTN, ...disabledStyle(busy || !canSubmit) }}
              disabled={busy || !canSubmit}
            >
              {submitButtonLabel(busy, mode, t)}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
