"use client";

// One "Add documents" button for a Knowledge Pod (design-system/knowledge-pods.html#create).
//
// The one button opens a two-item menu, Folder… and Files…, on macOS, Windows and Linux (community
// tier) alike. A combined files-and-folders panel was withdrawn after a measurement on a real Mac:
// opened from the server it did not take the keyboard focus, files could not be picked and Open
// returned the folder on screen. Path entry is offered only where no system dialog exists. No drag
// and drop: a browser hands over file contents without their location, and a pod reads documents
// where they are. A whole top-level folder, or one with very many files, asks once with its
// file count before it is added.
//
// Each picked folder becomes a folder source (a repository source in repository mode); picked files
// are grouped by their folder into one files source per folder. The sources are connected one after
// another through the existing connect API; the caller then starts processing.

import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { useFocusFallback } from "@/app/components/desktop/useFocusFallback";
import {
  useId,
  useState,
  type ChangeEvent,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-file-selection";
import type {
  KnowledgeCapsuleId,
  LocalKnowledgeFileFilterId,
  LocalKnowledgeSourceConfirmation,
  NativeFileDialogCapability,
  NativeFileDialogFilter,
  NativeFileDialogMode,
  NativeFileDialogSelection,
} from "@oscharko-dev/keiko-contracts";
import {
  connectCapsuleSource,
  sourceConfirmationOf,
  type ConnectCapsuleSourceScope,
  type SourceConnectOptions,
} from "@/lib/local-knowledge-api";
import { formatBytes } from "@/lib/format";
import { LOCAL_KNOWLEDGE_MAX_FILE_BYTES } from "@/lib/local-knowledge-limits";
import {
  useNativeFileDialogModes,
  type NativeFileDialogModes,
} from "@/app/components/desktop/hooks/useNativeFileDialogCapability";
import { ActionsMenu } from "@/app/components/desktop/widgets/shared/ActionsMenu";
import { Icons } from "@/app/components/desktop/Icons";
import {
  nativeParentDirectory,
  nativePathsToRootAndFiles,
  pickWithNativeDialog,
  type NativeDialogPickOutcome,
} from "@/lib/native-file-dialog";
import { useLocale } from "@/lib/i18n";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "../local-knowledge-i18n";
import { formatError } from "../format-error";
import detailStyles from "../capsule-detail.module.css";
import { Explainable } from "../detail-help";
import podRowStyles from "../pod-row.module.css";
import { BroadFolderConfirm, folderNameOf } from "./broad-folder-confirm";
import { PodErrorNotice } from "../pod-error-notice";

// PascalCase names for the shared glyphs used as JSX components here.
const { chevron: ChevronIcon, files: FilesIcon, plus: PlusIcon } = Icons;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const FILE_FILTER_LABEL_KEYS: Readonly<
  Record<LocalKnowledgeFileFilterId, LocalKnowledgeMessageKey>
> = Object.freeze({
  documents: "localKnowledge.detail.connect.filter.documents",
  structuredData: "localKnowledge.detail.connect.filter.structuredData",
  textDocuments: "localKnowledge.detail.connect.filter.textDocuments",
  webDocuments: "localKnowledge.detail.connect.filter.webDocuments",
  scripts: "localKnowledge.detail.connect.filter.scripts",
  sourceCode: "localKnowledge.detail.connect.filter.sourceCode",
  configuration: "localKnowledge.detail.connect.filter.configuration",
});

function nativeDocumentFilters(t: I18nTranslate): readonly NativeFileDialogFilter[] {
  return LOCAL_KNOWLEDGE_FILE_FILTERS.map((filter) => ({
    name: t(FILE_FILTER_LABEL_KEYS[filter.id]),
    extensions: filter.extensions,
  }));
}

function parseFilesInput(value: string): readonly string[] {
  return Array.from(
    new Set(
      value
        .split(/\r?\n/u)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  );
}

// A repository source is not merely a folder that happens to contain code: the "repository"
// scope kind is what packages/keiko-server/src/local-knowledge-handlers.ts uses to decide
// whether a capsule is routed through the repository pod -- git-blob fingerprints, incremental
// unchanged-file skipping driven by git status, and code-aware chunking that yields path:line
// citations, instead of whole-file re-embedding on every refresh. Specific-file selection and
// repository mode are mutually exclusive (a "some files from this repo" scope would defeat the
// git-aware incremental logic), so repository mode wins outright and the files input is ignored.
function buildScope(
  rootPath: string,
  filesInput: string,
  repositoryMode: boolean,
): ConnectCapsuleSourceScope | null {
  const trimmedRoot = rootPath.trim();
  if (trimmedRoot === "") return null;
  if (repositoryMode) return { kind: "repository", repositoryRoot: trimmedRoot };
  const files = parseFilesInput(filesInput);
  if (files.length === 0) return { kind: "folder", rootPath: trimmedRoot, recursive: true };
  return { kind: "files", rootPath: trimmedRoot, files };
}

function folderScope(path: string, repositoryMode: boolean): ConnectCapsuleSourceScope {
  return repositoryMode
    ? { kind: "repository", repositoryRoot: path }
    : { kind: "folder", rootPath: path, recursive: true };
}

/**
 * The sources one pick adds, in dialog order: one per folder, and one files source per folder the
 * picked files live in. A pick without kinds (an older server) is read by its mode.
 */
export function scopesFromSelections(
  selections: readonly NativeFileDialogSelection[],
  repositoryMode: boolean,
): readonly ConnectCapsuleSourceScope[] {
  const scopes: ConnectCapsuleSourceScope[] = [];
  const filesByFolder = new Map<string, string[]>();
  for (const selection of selections) {
    if (selection.kind === "directory") {
      scopes.push(folderScope(selection.path, repositoryMode));
      continue;
    }
    const folder = nativeParentDirectory(selection.path);
    const group = filesByFolder.get(folder) ?? [];
    group.push(selection.path);
    filesByFolder.set(folder, group);
  }
  for (const paths of filesByFolder.values()) {
    const mapped = nativePathsToRootAndFiles(paths);
    scopes.push({ kind: "files", rootPath: mapped.rootPath, files: mapped.files });
  }
  return scopes;
}

function selectionsOf(
  outcome: Extract<NativeDialogPickOutcome, { kind: "picked" }>,
  mode: NativeFileDialogMode,
): readonly NativeFileDialogSelection[] {
  if (outcome.selections !== undefined) return outcome.selections;
  const kind = mode === "open-directory" ? "directory" : "file";
  return outcome.paths.map((path) => ({ path, kind }));
}

function scopeRoot(scope: ConnectCapsuleSourceScope): string {
  return scope.kind === "repository" ? scope.repositoryRoot : scope.rootPath;
}

/** What the confirmation names: the one source, or how many were added. */
export function addedLabel(scopes: readonly ConnectCapsuleSourceScope[], t: I18nTranslate): string {
  const only = scopes.length === 1 ? scopes[0] : undefined;
  if (only === undefined) return t("localKnowledge.add.added.many", { count: scopes.length });
  if (only.kind === "files" && only.files.length === 1) return folderNameOf(only.files[0] ?? "");
  return folderNameOf(scopeRoot(only));
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** A broad folder waits for the person's answer; the sources before it are already added. */
interface PendingBroadFolder {
  readonly remaining: readonly ConnectCapsuleSourceScope[];
  readonly added: readonly ConnectCapsuleSourceScope[];
  readonly confirmation: LocalKnowledgeSourceConfirmation;
}

interface AddDocumentsState {
  readonly rootPath: string;
  readonly setRootPath: Dispatch<SetStateAction<string>>;
  readonly displayName: string;
  readonly setDisplayName: Dispatch<SetStateAction<string>>;
  readonly filesInput: string;
  readonly setFilesInput: Dispatch<SetStateAction<string>>;
  readonly repositoryMode: boolean;
  readonly changeRepositoryMode: (checked: boolean) => void;
  readonly busy: boolean;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly error: string | null;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  /** Path entry on a pod that has documents: open only after Add documents was pressed. */
  readonly expanded: boolean;
  readonly setExpanded: Dispatch<SetStateAction<boolean>>;
  readonly pending: PendingBroadFolder | null;
  readonly setPending: Dispatch<SetStateAction<PendingBroadFolder | null>>;
  readonly reset: () => void;
}

function useAddDocumentsState(): AddDocumentsState {
  const [rootPath, setRootPath] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [filesInput, setFilesInput] = useState("");
  const [repositoryMode, setRepositoryMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<PendingBroadFolder | null>(null);
  return {
    rootPath,
    setRootPath,
    displayName,
    setDisplayName,
    filesInput,
    setFilesInput,
    repositoryMode,
    changeRepositoryMode: (checked: boolean): void => {
      setRepositoryMode(checked);
      if (checked) setFilesInput("");
    },
    busy,
    setBusy,
    error,
    setError,
    expanded,
    setExpanded,
    pending,
    setPending,
    reset: (): void => {
      setRootPath("");
      setDisplayName("");
      setFilesInput("");
      setRepositoryMode(false);
      setExpanded(false);
    },
  };
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

export interface AddDocumentsProps {
  readonly capsuleId: KnowledgeCapsuleId;
  /** The pod has no documents yet: the card is the page's one step. */
  readonly empty: boolean;
  /** Another run (processing, maintenance) owns the pod right now. */
  readonly disabled: boolean;
  /** Called once the sources are connected, with what the confirmation names. */
  readonly onAdded: (label: string) => void;
  /** Called when an add begins, so an earlier confirmation cannot outlive it. */
  readonly onAddStart?: () => void;
  readonly connectImpl?: typeof connectCapsuleSource;
}

function pendingFolder(pending: PendingBroadFolder | null): string {
  const scope = pending?.remaining[0];
  return scope === undefined ? "" : scopeRoot(scope);
}

type ConnectScopes = (scopes: readonly ConnectCapsuleSourceScope[]) => Promise<void>;

interface ConnectRunner {
  readonly connect: ConnectScopes;
  /** The person confirmed the broad folder: add it and go on with the rest. */
  readonly confirmBroad: () => void;
  /** The person declined it: the broad folder and the rest of the pick stay out. */
  readonly cancelBroad: () => void;
}

type ConnectOne = (
  scope: ConnectCapsuleSourceScope,
  options: SourceConnectOptions | undefined,
) => ReturnType<typeof connectCapsuleSource>;

function useConnectOne(
  props: AddDocumentsProps,
  state: AddDocumentsState,
  total: () => number,
): ConnectOne {
  const connect = props.connectImpl ?? connectCapsuleSource;
  return (scope, options) => {
    const name = state.displayName.trim();
    const named = total() === 1 && name !== "";
    if (options !== undefined) {
      return connect(props.capsuleId, scope, named ? name : undefined, options);
    }
    return named ? connect(props.capsuleId, scope, name) : connect(props.capsuleId, scope);
  };
}

// One file source can cover several picked files. A folder still counts as a single pick.
function pickedCount(scopes: readonly ConnectCapsuleSourceScope[]): number {
  return scopes.reduce(
    (count, scope) => count + (scope.kind === "files" ? scope.files.length : 1),
    0,
  );
}

type RunConnect = (
  pending: Omit<PendingBroadFolder, "confirmation">,
  confirmFirst: boolean,
) => Promise<void>;

function useRunConnect(
  props: AddDocumentsProps,
  state: AddDocumentsState,
  finish: (added: readonly ConnectCapsuleSourceScope[]) => void,
  t: I18nTranslate,
): RunConnect {
  let total = 0;
  const connectOne = useConnectOne(props, state, () => total);
  return async (pending, confirmFirst) => {
    total = pending.added.length + pending.remaining.length;
    state.setBusy(true);
    state.setError(null);
    state.setPending(null);
    const added = [...pending.added];
    try {
      for (const [index, scope] of pending.remaining.entries()) {
        const options = index === 0 && confirmFirst ? { confirmBroadFolder: true } : undefined;
        const confirmation = sourceConfirmationOf(await connectOne(scope, options));
        if (confirmation !== undefined) {
          state.setPending({ remaining: pending.remaining.slice(index), added, confirmation });
          return;
        }
        added.push(scope);
      }
      state.reset();
    } catch (error) {
      const reason = formatError(error, t);
      const count = pickedCount(added);
      state.setError(
        count === 0
          ? reason
          : t("localKnowledge.add.partial", {
              count,
              total: pickedCount(pending.added) + pickedCount(pending.remaining),
              reason,
            }),
      );
    } finally {
      state.setBusy(false);
    }
    finish(added);
  };
}

/**
 * Connects the sources one after another; the ones already connected stay when a later one fails.
 * A broad folder stops the run with its file count until the person answers (connect API #4893).
 */
function useConnectScopes(
  props: AddDocumentsProps,
  state: AddDocumentsState,
  t: I18nTranslate,
): ConnectRunner {
  const finish = (added: readonly ConnectCapsuleSourceScope[]): void => {
    if (added.length > 0) props.onAdded(addedLabel(added, t));
  };
  const run = useRunConnect(props, state, finish, t);
  return {
    connect: async (scopes): Promise<void> => {
      if (scopes.length === 0 || state.busy) return;
      props.onAddStart?.();
      await run({ remaining: scopes, added: [] }, false);
    },
    confirmBroad: (): void => {
      if (state.pending !== null) void run(state.pending, true);
    },
    cancelBroad: (): void => {
      const added = state.pending?.added ?? [];
      state.setPending(null);
      finish(added);
    },
  };
}

function pickErrorMessage(outcome: NativeDialogPickOutcome, t: I18nTranslate): string | null {
  if (outcome.kind === "busy") return t("localKnowledge.nativeDialog.busy");
  if (outcome.kind === "unsupported") return t("localKnowledge.nativeDialog.unavailable");
  if (outcome.kind === "error") return outcome.message;
  if (outcome.kind !== "picked") return null;
  const rejected = outcome.rejectedCount ?? 0;
  if (rejected === 0) return null;
  // #2906: a partly refused pick says so, without blocking the valid subset.
  return t(
    rejected === 1
      ? "localKnowledge.nativeDialog.partialSelection.singular"
      : "localKnowledge.nativeDialog.partialSelection.plural",
    { count: rejected },
  );
}

type OpenDialog = (mode: NativeFileDialogMode) => void;

function useOpenDialog(
  state: AddDocumentsState,
  connect: ConnectScopes,
  t: I18nTranslate,
): OpenDialog {
  return (mode) => {
    if (state.busy) return;
    void pickWithNativeDialog({
      mode,
      title: t(
        mode === "open-directory"
          ? "localKnowledge.detail.connect.chooseFolder"
          : "localKnowledge.detail.connect.chooseFiles",
      ),
      ...(mode === "open-files" ? { filters: nativeDocumentFilters(t) } : {}),
    }).then(async (outcome): Promise<void> => {
      const notice = pickErrorMessage(outcome, t);
      state.setError(notice);
      if (outcome.kind !== "picked") return;
      await connect(scopesFromSelections(selectionsOf(outcome, mode), state.repositoryMode));
      // A partly refused pick keeps its notice after the valid subset is added (#2906); a connect
      // failure speaks instead.
      if (notice !== null) state.setError((current) => current ?? notice);
    });
  };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function AddButtonContent({
  busy,
  t,
}: {
  readonly busy: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <PlusIcon size={14} />
      <span>{busy ? t("localKnowledge.add.adding") : t("localKnowledge.add.button")}</span>
    </>
  );
}

/** Every system dialog: the one button opens Folder… and Files…. */
function SeparateAddMenu({
  state,
  open,
  primary,
  disabled,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly open: OpenDialog;
  readonly primary: boolean;
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <ActionsMenu
      label={t("localKnowledge.add.menu")}
      disabled={disabled}
      working={state.busy}
      triggerVariant={primary ? "primary" : "ghost"}
      triggerClassName={podRowStyles.cmpAddButton}
      trigger={
        <>
          <AddButtonContent busy={state.busy} t={t} />
          <ChevronIcon size={12} />
        </>
      }
      items={[
        {
          key: "folder",
          label: t("localKnowledge.add.folder"),
          onSelect: () => open("open-directory"),
        },
        {
          key: "files",
          label: t("localKnowledge.add.files"),
          ...(state.repositoryMode
            ? {
                disabled: true,
                description: t("localKnowledge.detail.connect.repositoryFilesDisabledNote"),
              }
            : {}),
          onSelect: () => open("open-files"),
        },
      ]}
    />
  );
}

function ManualPathRow({
  state,
  connect,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly connect: ConnectScopes;
  readonly t: I18nTranslate;
}): ReactNode {
  const scope = buildScope(state.rootPath, state.filesInput, state.repositoryMode);
  const submit = (): void => {
    if (scope !== null) void connect([scope]);
  };
  return (
    <div className="lkd-connect-row">
      <label htmlFor="lkd-connect-path-input" className="dlg-label">
        <Explainable description={t("localKnowledge.detail.help.sourcePath")}>
          {t("localKnowledge.detail.connect.sourcePath")}
        </Explainable>
      </label>
      <div className="lkd-connect-path-group">
        <input
          id="lkd-connect-path-input"
          type="text"
          className="dlg-input lkd-connect-input"
          value={state.rootPath}
          // Read-only while the add is under way: a disabled field would lose the focus.
          readOnly={state.busy}
          placeholder={t("localKnowledge.add.manual.placeholder")}
          autoComplete="off"
          onChange={(event: ChangeEvent<HTMLInputElement>): void => {
            // A new entry drops an open broad-folder question: it belonged to the earlier pick,
            // and going back to that path asks again with a fresh count.
            state.setPending(null);
            state.setRootPath(event.target.value);
          }}
          onKeyDown={(event): void => {
            if (event.key === "Enter") submit();
          }}
        />
        <Button
          type="button"
          variant="primary"
          disabled={scope === null}
          working={state.busy}
          onClick={submit}
        >
          {state.busy ? t("localKnowledge.add.adding") : t("localKnowledge.add.manual.add")}
        </Button>
      </div>
    </div>
  );
}

function SpecificFilesField({
  state,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="lkd-connect-row">
      <label htmlFor="lkd-connect-files-input" className="dlg-label">
        <Explainable description={t("localKnowledge.detail.help.specificFiles")}>
          {t("localKnowledge.detail.connect.specificFiles")}
        </Explainable>
      </label>
      <textarea
        id="lkd-connect-files-input"
        className="dlg-input lkd-connect-input"
        value={state.filesInput}
        disabled={state.busy || state.repositoryMode}
        placeholder={t("localKnowledge.add.manual.filesPlaceholder")}
        rows={3}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>): void =>
          state.setFilesInput(event.target.value)
        }
      />
      {state.repositoryMode ? (
        <p className={detailStyles.selectedSourceNote}>
          {t("localKnowledge.detail.connect.repositoryFilesDisabledNote")}
        </p>
      ) : null}
    </div>
  );
}

function DisplayNameField({
  state,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="lkd-connect-row">
      <label htmlFor="lkd-connect-display-name-input" className="dlg-label">
        <Explainable description={t("localKnowledge.detail.help.sourceDisplayName")}>
          {t("localKnowledge.detail.connect.displayName")}
        </Explainable>
      </label>
      <input
        id="lkd-connect-display-name-input"
        type="text"
        className="dlg-input lkd-connect-input"
        value={state.displayName}
        disabled={state.busy}
        placeholder={t("localKnowledge.detail.connect.displayNamePlaceholder")}
        autoComplete="off"
        onChange={(event: ChangeEvent<HTMLInputElement>): void =>
          state.setDisplayName(event.target.value)
        }
      />
    </div>
  );
}

function RepositoryModeField({
  state,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="lkd-connect-row">
      <label htmlFor="lkd-connect-repository-toggle" className="dlg-label">
        <input
          id="lkd-connect-repository-toggle"
          type="checkbox"
          checked={state.repositoryMode}
          disabled={state.busy}
          onChange={(event: ChangeEvent<HTMLInputElement>): void =>
            state.changeRepositoryMode(event.target.checked)
          }
        />{" "}
        <Explainable description={t("localKnowledge.detail.help.repositoryMode")}>
          {t("localKnowledge.detail.connect.repositoryMode")}
        </Explainable>
      </label>
    </div>
  );
}

/**
 * The options that apply before a pick: a display name and repository mode; where no system dialog
 * exists, also the path and the specific files. Path entry is open there, because it is the only
 * way to add documents.
 */
function AddOptions({
  state,
  manual,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly manual: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <details className={detailStyles.specificFilesDisclosure}>
      <summary className={detailStyles.specificFilesSummary}>
        <span>
          {t("localKnowledge.add.options")}:{" "}
          {t(manual ? "localKnowledge.add.options.hintManual" : "localKnowledge.add.options.hint")}
        </span>
        <span className={detailStyles.cmpOptionsChevron} aria-hidden="true">
          <ChevronIcon size={13} />
        </span>
      </summary>
      {manual ? <SpecificFilesField state={state} t={t} /> : null}
      <DisplayNameField state={state} t={t} />
      <RepositoryModeField state={state} t={t} />
    </details>
  );
}

/**
 * Where no system dialog exists, the path entry stays behind the one Add documents button and opens
 * on demand inside the same card; adding closes it again (knowledge-pods.html#create).
 */
function ManualAddToggle({
  state,
  controls,
  primary,
  disabled,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly controls: string;
  readonly primary: boolean;
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <Button
      type="button"
      variant={primary ? "primary" : "ghost"}
      className={podRowStyles.cmpAddButton}
      aria-expanded={state.expanded}
      aria-controls={controls}
      disabled={disabled}
      working={state.busy}
      onClick={() => state.setExpanded((open) => !open)}
    >
      <AddButtonContent busy={state.busy} t={t} />
    </Button>
  );
}

function AddPicker({
  capability,
  state,
  open,
  primary,
  disabled,
  t,
}: {
  readonly capability: NativeFileDialogCapability;
  readonly state: AddDocumentsState;
  readonly open: OpenDialog;
  readonly primary: boolean;
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!capability.supported) return null;
  return <SeparateAddMenu {...{ state, open, primary, disabled, t }} />;
}

function EmptyIntro({ t }: { readonly t: I18nTranslate }): ReactNode {
  const locale = useLocale();
  return (
    <>
      <span className={podRowStyles.cmpEmptyIcon} aria-hidden="true">
        <FilesIcon size={20} />
      </span>
      <p className={podRowStyles.cmpEmptyTitle}>{t("localKnowledge.add.empty.title")}</p>
      <p className={podRowStyles.cmpEmptyText}>
        {t("localKnowledge.add.empty.description", {
          size: formatBytes(LOCAL_KNOWLEDGE_MAX_FILE_BYTES, locale),
        })}
      </p>
    </>
  );
}

/**
 * The one Add documents control. Where no system dialog exists it is the toggle for path entry,
 * shown once the server answered; otherwise the picker.
 */
function AddControl({
  collapsible,
  capability,
  controls,
  ...view
}: {
  readonly collapsible: boolean;
  readonly capability: NativeFileDialogModes;
  readonly controls: string;
  readonly state: AddDocumentsState;
  readonly open: OpenDialog;
  readonly primary: boolean;
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!collapsible) return <AddPicker capability={capability} {...view} />;
  if (!capability.loaded) return null;
  return (
    <ManualAddToggle
      state={view.state}
      controls={controls}
      primary={view.primary}
      disabled={view.disabled}
      t={view.t}
    />
  );
}

/**
 * The options under the button: an empty pod shows them closed under its one button; a pod with
 * documents shows them once the server said which way it can add, and, without a system dialog,
 * only while path entry is open.
 */
function optionsShown(
  empty: boolean,
  capability: NativeFileDialogModes,
  expanded: boolean,
): boolean {
  if (empty) return true;
  return capability.loaded && (capability.supported || expanded);
}

export function AddDocuments(props: AddDocumentsProps): ReactNode {
  const t = useTranslate();
  const optionsId = useId();
  const state = useAddDocumentsState();
  const runner = useConnectScopes(props, state, t);
  const connect = runner.connect;
  const open = useOpenDialog(state, connect, t);
  const capability = useNativeFileDialogModes();
  const manual = !capability.supported;
  // What an add takes away (the closed path entry, an answered question) hands the focus on.
  const focus = useFocusFallback<HTMLElement>(addEntryPoint);
  return (
    <section
      {...focus}
      className={props.empty ? podRowStyles.cmpEmptyCard : podRowStyles.cmpAddRow}
      aria-label={t("localKnowledge.detail.connect.region")}
    >
      {props.empty ? <EmptyIntro t={t} /> : null}
      <AddControl
        collapsible={manual}
        capability={capability}
        controls={optionsId}
        state={state}
        open={open}
        primary={props.empty}
        disabled={props.disabled || state.pending !== null}
        t={t}
      />
      {props.empty ? (
        <span className={podRowStyles.cmpHelp}>{t("localKnowledge.add.empty.pick")}</span>
      ) : null}
      {optionsShown(props.empty, capability, state.expanded) ? (
        // Without a system dialog the path opens behind the button; the rest waits behind Options.
        <div id={optionsId} className={podRowStyles.cmpAddOptions}>
          {manual && state.expanded ? (
            <ManualPathRow state={state} connect={connect} t={t} />
          ) : null}
          <AddOptions state={state} manual={manual} t={t} />
        </div>
      ) : null}
      <AddFeedback
        state={state}
        runner={runner}
        returnFocus={() => addEntryPoint(focus.ref.current)}
        t={t}
      />
    </section>
  );
}

/** Where adding starts: the open path entry, otherwise the Add documents button. */
function addEntryPoint(section: HTMLElement | null): HTMLElement | null {
  return (
    section?.querySelector<HTMLElement>("#lkd-connect-path-input:not(:disabled)") ??
    section?.querySelector<HTMLElement>("button:not(:disabled)") ??
    null
  );
}

/** Below the button: the open broad-folder question, then what went wrong. */
function AddFeedback({
  state,
  runner,
  returnFocus,
  t,
}: {
  readonly state: AddDocumentsState;
  readonly runner: ConnectRunner;
  readonly returnFocus: () => HTMLElement | null;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <BroadFolderConfirm
        folderPath={pendingFolder(state.pending)}
        confirmation={state.pending?.confirmation ?? null}
        busy={state.busy}
        onConfirm={runner.confirmBroad}
        onCancel={runner.cancelBroad}
        returnFocus={returnFocus}
        t={t}
      />
      {state.error === null ? null : <PodErrorNotice failed="add" message={state.error} />}
    </>
  );
}
