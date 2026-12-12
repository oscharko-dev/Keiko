"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { CloneRepositoryProgress } from "@/lib/api";
import { correlationIdOf } from "@/lib/client-error-summary";
import { useTranslate } from "@/lib/i18n";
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
  keepsClone,
  repositoryAddFailureKey,
  repositoryAddFailureValues,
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

function withoutTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  return value.slice(0, end);
}

/**
 * The folder name `git clone` itself chooses: the address's last segment without `.git`, always one
 * folder inside the chosen one. A segment of dots only (`.` or `..`) would name the chosen folder or
 * its parent, so it falls back like an empty one.
 */
export function repositoryFolderName(repositoryUrl: string): string {
  const address = withoutTrailingSeparators(repositoryUrl.trim());
  const start = Math.max(
    address.lastIndexOf("/"),
    address.lastIndexOf("\\"),
    address.lastIndexOf(":"),
  );
  const last = address.slice(start + 1);
  const name = last.endsWith(".git") ? last.slice(0, -".git".length) : last;
  return name.length > 0 && !/^\.+$/u.test(name) ? name : "repository";
}

/** Where a clone lands: the chosen folder plus the repository's name, in that folder's separator. */
export function cloneDestinationIn(parent: string, repositoryUrl: string): string {
  const separator = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return `${withoutTrailingSeparators(parent)}${separator}${repositoryFolderName(repositoryUrl)}`;
}

type FolderChooser = (title: string, defaultPath: string, onPicked: (path: string) => void) => void;

// One system folder chooser for the dialog: a cancelled choice changes nothing, a refusal or a
// missing chooser reads as a sentence instead of doing nothing.
function useFolderChooser(
  blocked: boolean,
  onProblem: (problem: string) => void,
  t: OptionalWidgetTranslate,
): {
  readonly picking: boolean;
  readonly supported: boolean;
  /** Busy, already picking, or no system chooser: the folder buttons are disabled. */
  readonly unavailable: boolean;
  readonly choose: FolderChooser;
} {
  const [picking, setPicking] = useState(false);
  const supported = useNativeFileDialogCapability();
  const choose = useCallback<FolderChooser>(
    (title, defaultPath, onPicked) => {
      if (picking || blocked) return;
      setPicking(true);
      // The capability may still be unknown (the hook starts at false): ask before saying "unavailable".
      void (supported ? Promise.resolve(true) : nativeFileDialogSupported())
        .then((available): Promise<NativeDialogPickOutcome> =>
          available
            ? pickWithNativeDialog({
                mode: "open-directory",
                title,
                ...(defaultPath.length > 0 ? { defaultPath } : {}),
              })
            : Promise.resolve({ kind: "unsupported" }),
        )
        .then((outcome): void => {
          if (outcome.kind === "picked") {
            onPicked(outcome.paths[0] ?? "");
            return;
          }
          const problem = pickerProblem(outcome, t);
          if (problem !== null) onProblem(problem);
        })
        .finally(() => setPicking(false));
    },
    [blocked, onProblem, picking, supported, t],
  );
  return { picking, supported, unavailable: blocked || picking || !supported, choose };
}

interface FolderButtonProps {
  readonly label: string;
  readonly unavailable: boolean;
  readonly onChoose: () => void;
}

function FolderButton({ label, unavailable, onChoose }: FolderButtonProps): ReactNode {
  return (
    <button
      type="button"
      style={{ ...SECONDARY_BTN, padding: "0 var(--space-3)", ...disabledStyle(unavailable) }}
      onClick={onChoose}
      // Stays focusable while the chooser is open or a request is pending, so the focus is not lost
      // to the page; a folder picked then would land beside a running request.
      aria-disabled={unavailable || undefined}
      aria-label={label}
      title={label}
    >
      <FolderIcon size={16} />
    </button>
  );
}

interface CloneFieldsProps {
  readonly repositoryUrl: string;
  readonly destinationPath: string;
  readonly onRepositoryUrl: (value: string) => void;
  readonly onDestinationPath: (value: string) => void;
  readonly onChooseFolder: () => void;
  readonly chooserUnavailable: boolean;
  readonly firstFieldRef: RefObject<HTMLInputElement | null>;
  readonly t: OptionalWidgetTranslate;
}

/**
 * A destination longer than its field shows its end, the repository's own folder, rather than the
 * start of the chosen folder; never while the person is editing it. The whole path is its tooltip.
 */
function useShowPathEnd(path: string): RefObject<HTMLInputElement | null> {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const element = input.current;
    if (element === null || element.ownerDocument.activeElement === element) return;
    element.scrollLeft = element.scrollWidth;
  }, [path]);
  return input;
}

// The destination is chosen in the system folder chooser; the repository's own folder name is
// added to it, as `git clone` would, and the field stays editable for a different name.
function CloneFields(props: CloneFieldsProps): ReactNode {
  const { t, firstFieldRef } = props;
  const translate = useTranslate();
  const destinationRef = useShowPathEnd(props.destinationPath);
  return (
    <>
      <label style={FIELD_LABEL_STYLE}>
        {t("gitClientWindow.addRepository.repositoryUrl")}
        <input
          ref={firstFieldRef}
          style={INPUT_STYLE}
          value={props.repositoryUrl}
          onChange={(event) => props.onRepositoryUrl(event.target.value)}
          aria-label={t("gitClientWindow.addRepository.repositoryUrl")}
          placeholder="https://github.com/org/repo.git"
        />
      </label>
      <label style={FIELD_LABEL_STYLE}>
        {t("gitClientWindow.addRepository.cloneDestination")}
        <span style={{ display: "flex", gap: "var(--space-3)" }}>
          <input
            ref={destinationRef}
            style={{ ...INPUT_STYLE, flex: 1 }}
            value={props.destinationPath}
            title={props.destinationPath === "" ? undefined : props.destinationPath}
            onChange={(event) => props.onDestinationPath(event.target.value)}
            aria-label={t("gitClientWindow.addRepository.cloneDestination")}
            placeholder={examplePath(repositoryFolderName(props.repositoryUrl))}
          />
          <FolderButton
            label={translate("nativeDialog.selectFolder")}
            unavailable={props.chooserUnavailable}
            onChoose={props.onChooseFolder}
          />
        </span>
      </label>
    </>
  );
}

function gitClientAddOperation(mode: AddMode): ClientGitClientOperationKind {
  return mode === "clone" ? "repository-clone" : "repository-register";
}

// Every failure reads as a localized sentence: its own, its class's, or a generic one. The server's
// English message and its internal code never reach the person (#4616).
function addFailureMessage(err: unknown, mode: AddMode, t: OptionalWidgetTranslate): string {
  return t(repositoryAddFailureKey(err, mode), repositoryAddFailureValues(err));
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

function cloneProgressText(
  progress: CloneRepositoryProgress | null,
  t: OptionalWidgetTranslate,
): string {
  if (progress === null) return t("gitClientWindow.addRepository.progress.starting");
  return t(`gitClientWindow.addRepository.progress.${progress.phase}`, {
    percent: progress.percent,
  });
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

// A screen reader hears the phase, which changes a few times; the percentage, which changes with
// every few bytes git reports, stays visual only.
function cloneProgressAnnouncement(
  progress: CloneRepositoryProgress | null,
  t: OptionalWidgetTranslate,
): string {
  if (progress === null) return t("gitClientWindow.addRepository.progress.starting");
  return t(`gitClientWindow.addRepository.progress.phase.${progress.phase}`);
}

interface AddTargetInput {
  readonly mode: AddMode;
  readonly repositoryUrl: string;
  readonly destinationPath: string;
  readonly localPath: string;
  /** The folder chosen for a clone, or null while none is chosen. */
  readonly cloneParent: string | null;
  readonly destinationFollowsUrl: boolean;
  /** A request is in flight: nothing can be sent until it settles. */
  readonly busy: boolean;
}

// The destination follows the address inside the chosen folder until it is edited by hand; a clone
// needs an address and a destination, an opened repository its folder.
function addTarget(input: AddTargetInput): {
  readonly shownDestination: string;
  readonly canSubmit: boolean;
  readonly submitDisabled: boolean;
} {
  const shownDestination =
    input.cloneParent !== null && input.destinationFollowsUrl
      ? cloneDestinationIn(input.cloneParent, input.repositoryUrl)
      : input.destinationPath;
  const canSubmit =
    input.mode === "clone"
      ? input.repositoryUrl.trim() !== "" && shownDestination.trim() !== ""
      : input.localPath.trim() !== "";
  return { shownDestination, canSubmit, submitDisabled: input.busy || !canSubmit };
}

// Busy disables the focused submit button, and focus would fall out of the dialog, out of reach of
// its Escape handler and Tab trap: it moves to the dialog until the answer comes.
function keepFocusInDialog(dialog: HTMLDialogElement | null): void {
  const focused = dialog?.ownerDocument.activeElement;
  if (dialog && focused instanceof HTMLButtonElement && dialog.contains(focused)) dialog.focus();
}

type AddedRepository = Awaited<ReturnType<GitClientSeam["registerRepository"]>>;

interface AddedNotice {
  readonly addedNotice: boolean;
  readonly doneButtonRef: RefObject<HTMLButtonElement | null>;
  /** Hands the repository over at once, or holds it back behind its notice. */
  readonly settleAdded: (res: AddedRepository) => void;
  /** Every way out (Done, the close button, Escape, the backdrop): a held repository first. */
  readonly leave: () => void;
}

// A clone that finished with a notice stays open until the person has read it. The consumer hears
// of the repository only when the notice is dismissed: activating it earlier remounts the window
// that owns this dialog and the notice would vanish unread. The notice replaces the form, so focus
// moves to Done.
function useAddedNotice(
  onAdded: AddRepositoryDialogProps["onAdded"],
  onClose: AddRepositoryDialogProps["onClose"],
): AddedNotice {
  const [pendingAdded, setPendingAdded] = useState<ProjectWithAvailability | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (pendingAdded !== null) doneButtonRef.current?.focus();
  }, [pendingAdded]);
  const settleAdded = (res: AddedRepository): void => {
    if (res.notice === "filters-skipped") {
      setPendingAdded(res.project);
      return;
    }
    onAdded(res.project);
    onClose();
  };
  const leave = (): void => {
    if (pendingAdded !== null) onAdded(pendingAdded);
    onClose();
  };
  return { addedNotice: pendingAdded !== null, doneButtonRef, settleAdded, leave };
}

// Moves the initial focus into the dialog (first field, or the dialog container itself when a mode
// has no field yet) so the Tab trap and Escape handler — both bound to the dialog — start receiving
// keys at once. Re-runs on a mode switch because the field changes. Once a notice replaced the
// form, Done owns the focus: a frame still pending from the first render is cancelled instead of
// taking it back.
function useInitialFieldFocus(
  mode: AddMode,
  addedNotice: boolean,
  firstFieldRef: RefObject<HTMLInputElement | null>,
  dialogRef: RefObject<HTMLDialogElement | null>,
): void {
  useEffect((): (() => void) | undefined => {
    if (addedNotice) return undefined;
    const raf = requestAnimationFrame(() => {
      (firstFieldRef.current ?? dialogRef.current)?.focus();
    });
    return (): void => {
      cancelAnimationFrame(raf);
    };
  }, [mode, addedNotice, firstFieldRef, dialogRef]);
}

// The progress line is an <output> (it owns role="status"); a <p> was a block, an <output> is not.
const CLONE_PROGRESS_STYLE: CSSProperties = { ...SUBTLE_TEXT_STYLE, display: "block" };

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
  const translate = useTranslate();
  const [mode, setMode] = useState<AddMode>(initialMode);
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [destinationPath, setDestinationPath] = useState("");
  const [localPath, setLocalPath] = useState(initialLocalPath);
  // The folder chosen for a clone; the destination follows the address until it is edited by hand.
  const [cloneParent, setCloneParent] = useState<string | null>(null);
  const [destinationFollowsUrl, setDestinationFollowsUrl] = useState(true);
  const [busy, setBusy] = useState(false);
  const { addedNotice, doneButtonRef, settleAdded, leave } = useAddedNotice(onAdded, onClose);
  // The notice mounts already filled, which a live region may not announce; focus lands on Done,
  // which therefore names the notice as its description.
  const noticeId = useId();
  const [error, setError] = useState<string | null>(() =>
    initialPickerOutcome === undefined ? null : pickerProblem(initialPickerOutcome, t),
  );
  // A clone that finished but was not added stays named on both tabs: the person adds it with Open
  // local repository, so switching there must not erase the only place its folder is shown.
  const [keptNotice, setKeptNotice] = useState<string | null>(null);
  useChooserRefusalDiagnostic(initialPickerOutcome);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  const chooser = useFolderChooser(busy, setError, t);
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
      cloneAbortRef.current?.abort();
    };
  }, []);

  useInitialFieldFocus(mode, addedNotice, firstFieldRef, dialogRef);

  const { shownDestination, canSubmit, submitDisabled } = addTarget({
    mode,
    repositoryUrl,
    destinationPath,
    localPath,
    cloneParent,
    destinationFollowsUrl,
    busy,
  });

  // The clone streams git's progress, and closing the dialog (Cancel, Escape, the backdrop) aborts
  // the request: the server then stops git and removes the folder it created for this clone.
  const [progress, setProgress] = useState<CloneRepositoryProgress | null>(null);
  const cloneAbortRef = useRef<AbortController | null>(null);
  const addRepository = (
    correlationId: string,
  ): ReturnType<GitClientSeam["registerRepository"]> => {
    if (mode !== "clone")
      return client.registerRepository({ path: localPath.trim() }, correlationId);
    const controller = new AbortController();
    cloneAbortRef.current = controller;
    return client.cloneRepository(
      { repositoryUrl: repositoryUrl.trim(), destinationPath: shownDestination.trim() },
      correlationId,
      { signal: controller.signal, onProgress: setProgress },
    );
  };

  const submit = (): void => {
    if (busy || !canSubmit) return;
    keepFocusInDialog(dialogRef.current);
    setBusy(true);
    setError(null);
    if (mode === "clone") setKeptNotice(null);
    setProgress(null);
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
        settleAdded(res);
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
        (keepsClone(err) ? setKeptNotice : setError)(addFailureMessage(err, mode, t));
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

  // A picked folder lands in the path field, which takes the focus, so the person reads it and opens
  // it with Enter.
  const chooseLocalRepository = (): void => {
    chooser.choose(t("gitClientWindow.addRepository.chooseLocal"), localPath.trim(), (path) => {
      setLocalPath(path);
      setError(null);
      firstFieldRef.current?.focus();
    });
  };

  // The chooser is a separate system window: the address may change while it is open, so the
  // handler stores only the chosen folder and the destination is derived from the current address.
  const chooseCloneFolder = (): void => {
    chooser.choose(translate("nativeDialog.selectFolder"), cloneParent ?? "", (parent) => {
      setCloneParent(parent);
      setDestinationFollowsUrl(true);
      setError(null);
    });
  };

  const changeRepositoryUrl = (value: string): void => {
    setRepositoryUrl(value);
    setError(null);
  };

  const changeDestinationPath = (value: string): void => {
    setDestinationPath(value);
    setDestinationFollowsUrl(false);
    setError(null);
  };

  const chooserUnavailable = chooser.unavailable;

  // A running clone is stopped only by the person's explicit Cancel or Close: a click on the
  // backdrop or Escape must not abort a long transfer and delete what it fetched.
  const cloning = busy && mode === "clone";
  const closeUnlessCloning = cloning ? undefined : leave;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeUnlessCloning?.();
    }
  };

  const dialog = (
    <div style={OVERLAY_STYLE} onPointerDown={closeUnlessCloning}>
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
              onClick={leave}
              aria-label={t("gitClientWindow.addRepository.close")}
              title={t("gitClientWindow.addRepository.close")}
            >
              <CloseIcon size={14} />
            </button>
          </div>

          {addedNotice && (
            <>
              <output id={noticeId} style={{ ...SUBTLE_TEXT_STYLE, display: "block" }}>
                {t("gitClientWindow.addRepository.notice.filtersSkipped")}
              </output>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  ref={doneButtonRef}
                  aria-describedby={noticeId}
                  style={PRIMARY_BTN}
                  onClick={leave}
                >
                  {t("gitClientWindow.addRepository.done")}
                </button>
              </div>
            </>
          )}

          {!addedNotice && (
            <>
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
                <CloneFields
                  repositoryUrl={repositoryUrl}
                  destinationPath={shownDestination}
                  onRepositoryUrl={changeRepositoryUrl}
                  onDestinationPath={changeDestinationPath}
                  onChooseFolder={chooseCloneFolder}
                  chooserUnavailable={chooserUnavailable}
                  firstFieldRef={firstFieldRef}
                  t={t}
                />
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
                    <FolderButton
                      label={t("gitClientWindow.addRepository.chooseLocal")}
                      unavailable={chooserUnavailable}
                      onChoose={chooseLocalRepository}
                    />
                  </span>
                </label>
              )}

              {cloning ? (
                <output style={CLONE_PROGRESS_STYLE}>
                  <span aria-hidden="true">{cloneProgressText(progress, t)}</span>
                  <span className="sr-only">{cloneProgressAnnouncement(progress, t)}</span>
                </output>
              ) : null}

              {keptNotice !== null ? (
                <p role="alert" style={{ ...SUBTLE_TEXT_STYLE, color: "var(--fg)" }}>
                  {keptNotice}
                </p>
              ) : null}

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
                  style={{ ...PRIMARY_BTN, ...disabledStyle(submitDisabled) }}
                  disabled={submitDisabled}
                >
                  {submitButtonLabel(busy, mode, t)}
                </button>
              </div>
            </>
          )}
        </form>
      </dialog>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
