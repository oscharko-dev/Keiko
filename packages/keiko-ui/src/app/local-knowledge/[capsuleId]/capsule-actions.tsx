"use client";

// Issue #198 — Destructive-action buttons for the capsule detail page.
// Issue #189 / #682 — SOURCE-CONNECT: connect folder/file scopes + Index now actions.
// Three modal actions: Delete, Refresh changed files, Repair failed files.
// Two inline actions: Connect a source (manual scope input), Index now (button).
// Delete requires typing the capsule display name before confirming (Foundry IQ pattern).
// Refresh and Repair use a single "Are you sure?" step.
//
// Focus trap: Tab/Shift+Tab cycle within the dialog; Escape cancels.
// WCAG: min 30×30 button targets, focus-visible ring, colour tokens for danger text.

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-file-selection";
import type {
  KnowledgeCapsuleId,
  CapsuleLifecycleState,
  IndexingJobRecord,
  LocalKnowledgeFileFilterId,
  LocalKnowledgeSourceConfirmation,
  NativeFileDialogFilter,
} from "@oscharko-dev/keiko-contracts";
import {
  connectCapsuleSource,
  sourceConfirmationOf,
  deleteCapsule,
  fetchCapsuleDetail,
  rebuildCapsuleIndex,
  reembedCapsuleForCurrentModel,
  refreshCapsuleChangedFiles,
  repairCapsuleFailedFiles,
  startIndexing,
} from "@/lib/local-knowledge-api";
import type {
  CapsuleActionResponse,
  CapsuleDetail,
  ConnectCapsuleSourceScope,
} from "@/lib/local-knowledge-api";
import { formatBytes, formatDurationCompact as formatDuration } from "@/lib/format";
import {
  LOCAL_KNOWLEDGE_MAX_FILE_BYTES,
  LOCAL_KNOWLEDGE_MAX_OBJECTS_PER_DOCUMENT,
  LOCAL_KNOWLEDGE_PARSER_TIMEOUT_MS,
} from "@/lib/local-knowledge-limits";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { useNativeFileDialogCapability } from "@/app/components/desktop/hooks/useNativeFileDialogCapability";
import {
  NATIVE_DIALOG_STYLE,
  NATIVE_FIELDSET_RESET_STYLE,
} from "@/app/components/desktop/native-element-styles";
import { nativePathsToRootAndFiles, pickWithNativeDialog } from "@/lib/native-file-dialog";
import { BroadFolderConfirm } from "./broad-folder-confirm";
import { useLocale } from "@/lib/i18n";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "../local-knowledge-i18n";
import { formatError } from "../format-error";
import detailStyles from "../capsule-detail.module.css";
import { Explainable } from "../detail-help";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ActionKind = "delete" | "refresh" | "repair" | "reembed" | "rebuild";
type ProgressActionKind = Exclude<ActionKind, "delete"> | "index";

interface ConfirmState {
  readonly kind: ActionKind;
  readonly nameInput: string;
}

interface ProgressState {
  readonly detail: CapsuleDetail | null;
  readonly startedAt: number;
  readonly now: number;
  readonly pollError: string | null;
  /** Job id the 202 admission named; null while unknown (pre-202, reattach, repository pods). */
  readonly watchedJobId: string | null;
  /** True once this watch has SEEN its run as a running row — the fallback settle gate. */
  readonly observedRunning: boolean;
  /** True when this watch attached to an already-running capsule instead of starting one. */
  readonly reattached: boolean;
  /**
   * Newest job id the DETAIL page knew before the click. A click watch without a pinned 202 id
   * (repository pods) settles on identity difference: a terminal row with ANOTHER id is the new
   * run — even one that finished between two polls without ever being observed running.
   */
  readonly precedingJobId: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function actionTitle(kind: ActionKind, t: I18nTranslate): string {
  if (kind === "delete") return t("localKnowledge.detail.actions.delete.title");
  if (kind === "reembed") return t("localKnowledge.detail.actions.reembed.title");
  if (kind === "rebuild") return t("localKnowledge.detail.actions.rebuild.title");
  if (kind === "refresh") return t("localKnowledge.detail.actions.refresh.title");
  return t("localKnowledge.detail.actions.repair.title");
}

function actionDescription(kind: ActionKind, capsuleDisplayName: string, t: I18nTranslate): string {
  if (kind === "delete") {
    return t("localKnowledge.detail.actions.delete.description", { name: capsuleDisplayName });
  }
  if (kind === "refresh") {
    return t("localKnowledge.detail.actions.refresh.description");
  }
  if (kind === "reembed") {
    return t("localKnowledge.detail.actions.reembed.description");
  }
  if (kind === "rebuild") {
    return t("localKnowledge.detail.actions.rebuild.description");
  }
  return t("localKnowledge.detail.actions.repair.description");
}

function confirmButtonLabel(kind: ActionKind, busy: boolean, t: I18nTranslate): string {
  if (busy) return t("common.working");
  if (kind === "delete") return t("common.delete");
  if (kind === "reembed") return t("localKnowledge.detail.actions.reembed.confirm");
  if (kind === "rebuild") return t("localKnowledge.detail.actions.rebuild.confirm");
  if (kind === "refresh") return t("localKnowledge.detail.actions.refresh.confirm");
  return t("localKnowledge.detail.actions.repair.confirm");
}

interface CapsuleActionImpls {
  readonly deleteCapsuleImpl: typeof deleteCapsule;
  readonly refreshCapsuleImpl: typeof refreshCapsuleChangedFiles;
  readonly reembedCapsuleImpl: typeof reembedCapsuleForCurrentModel;
  readonly rebuildCapsuleImpl: typeof rebuildCapsuleIndex;
  readonly repairCapsuleImpl: typeof repairCapsuleFailedFiles;
}

// Mirrors the actionTitle/actionDescription/confirmButtonLabel dispatch-by-kind shape above,
// but resolves to the API call the confirmed action should run.
function actionRunnerFor(
  kind: ActionKind,
  capsuleId: KnowledgeCapsuleId,
  impls: CapsuleActionImpls,
): () => Promise<CapsuleActionResponse> {
  if (kind === "delete") return () => impls.deleteCapsuleImpl(capsuleId);
  if (kind === "refresh") return () => impls.refreshCapsuleImpl(capsuleId);
  if (kind === "reembed") return () => impls.reembedCapsuleImpl(capsuleId);
  if (kind === "rebuild") return () => impls.rebuildCapsuleImpl(capsuleId);
  return () => impls.repairCapsuleImpl(capsuleId);
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100).toString()}%`;
}

function completedDocuments(job: CapsuleDetail["indexingJobs"][number] | undefined): number {
  if (job === undefined) return 0;
  return job.processedDocuments + job.failedDocuments + job.skippedDocuments;
}

function progressStyle(value: number): { readonly width: string } {
  return { width: formatPercent(value) };
}

function initialProgressState(
  now = Date.now(),
  reattached = false,
  precedingJobId: string | null = null,
): ProgressState {
  return {
    detail: null,
    startedAt: now,
    now,
    pollError: null,
    watchedJobId: null,
    observedRunning: false,
    reattached,
    precedingJobId,
  };
}

// progressAfter* — pure state transitions for the polling effect below. Kept as small,
// individually testable functions instead of inline ternaries inside the effect closure.

function progressAfterTick(current: ProgressState | null): ProgressState | null {
  return current === null ? current : { ...current, now: Date.now() };
}

function progressAfterFetch(current: ProgressState | null, detail: CapsuleDetail): ProgressState {
  const running = detail.indexingJobs[0]?.status === "running";
  return current === null
    ? { ...initialProgressState(), detail, observedRunning: running }
    : {
        ...current,
        detail,
        now: Date.now(),
        pollError: null,
        observedRunning: current.observedRunning || running,
      };
}

// Threads the job id the 202 admission named into an already-started watch. The click starts
// the watch BEFORE the fetch resolves (the spinner must not wait on the network), so the id
// arrives one state update later.
function progressWithWatchedJob(
  current: ProgressState | null,
  watchedJobId: string | null,
): ProgressState | null {
  return current === null ? current : { ...current, watchedJobId };
}

function progressAfterPollError(
  current: ProgressState | null,
  message: string,
): ProgressState | null {
  return current === null ? current : { ...current, now: Date.now(), pollError: message };
}

// Named module-scope helper (rather than a closure captured inside the effect) so the poll
// effect stays a thin wire-up: create the timer, delegate the fetch/error handling here.
async function pollCapsuleProgress(
  capsuleId: KnowledgeCapsuleId,
  fetchDetail: typeof fetchCapsuleDetail,
  t: I18nTranslate,
  isCancelled: () => boolean,
  setProgress: (updater: (current: ProgressState | null) => ProgressState | null) => void,
): Promise<void> {
  try {
    const detail = await fetchDetail(capsuleId);
    if (isCancelled()) return;
    setProgress((current) => progressAfterFetch(current, detail));
  } catch (error) {
    if (isCancelled()) return;
    setProgress((current) => progressAfterPollError(current, formatError(error, t)));
  }
}

function isProgressActive(
  progress: ProgressState | null,
  indexBusy: boolean,
  busy: boolean,
  confirm: ConfirmState | null,
): boolean {
  if (progress === null) return false;
  if (indexBusy) return true;
  return busy && confirm !== null && confirm.kind !== "delete";
}

// The start route answers 202 the moment the job is admitted (2026-08 field review: awaiting
// the whole multi-hour run in one fetch decoupled the UI from a still-running job on any
// transport blip). The 2s polling therefore SETTLES the busy state — on IDENTITY, never on a
// wall-clock window (review finding on #3221: browser and server clocks may skew, and a run
// that finished just before the click landed inside the old 5 s grace):
//   1. The id the 202 named settles only the row carrying that id.
//   2. Without an id (repository pods mint theirs inside the refresh flow), the watch must
//      first SEE its run as a running row — a pre-existing terminal row can never settle a
//      freshly admitted job.
//   3. A reattached watch (page load onto lifecycleState "indexing") settles once the polled
//      detail says the capsule is no longer indexing — covering the stale-lifecycle page
//      that would otherwise spin forever over an old terminal row.
function terminalJobOf(progress: ProgressState | null): IndexingJobRecord | undefined {
  const job = progress?.detail?.indexingJobs[0];
  return job === undefined || job.status === "running" ? undefined : job;
}

// Fallback settlement for a watch WITHOUT a pinned job id. A reattached watch settles once the
// capsule stops reporting an in-flight run; a click watch settles on a terminal row whose id
// DIFFERS from the newest row that predated the click (identity, never wall clocks) — covering
// a repository-pod run so fast that no poll ever observed it running.
function fallbackSettledJob(
  progress: ProgressState,
  job: IndexingJobRecord,
): IndexingJobRecord | undefined {
  if (progress.observedRunning) return job;
  if (progress.reattached) {
    const capsuleStillIndexing = progress.detail?.capsule.lifecycleState === "indexing";
    return capsuleStillIndexing ? undefined : job;
  }
  return job.id !== progress.precedingJobId ? job : undefined;
}

function settledJobFor(progress: ProgressState | null): IndexingJobRecord | undefined {
  const job = terminalJobOf(progress);
  if (progress === null || job === undefined) return undefined;
  if (progress.watchedJobId !== null) {
    return job.id === progress.watchedJobId ? job : undefined;
  }
  return fallbackSettledJob(progress, job);
}

// Delete can return affected Knowledge Pod Sets (AUDIT-E1821-001); routes the completion to
// the acknowledgement notice, the caller's onDeleted hook, or the default reload, in that order.
function resolveDeleteCompletion(
  response: CapsuleActionResponse,
  onDeleted: ((response: CapsuleActionResponse) => void) | undefined,
  onActionComplete: () => void,
  onAffectedSets: (response: CapsuleActionResponse) => void,
): void {
  if ((response.affectedCapsuleSetIds?.length ?? 0) > 0) {
    onAffectedSets(response);
    return;
  }
  if (onDeleted !== undefined) {
    onDeleted(response);
    return;
  }
  onActionComplete();
}

function formatLimitDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes.toString()} min`;
  const hours = minutes / 60;
  return `${hours.toString()} h`;
}

function localKnowledgeLimitSummary(t: I18nTranslate, locale: string): string {
  return t("localKnowledge.detail.connect.limitSummary", {
    size: formatBytes(LOCAL_KNOWLEDGE_MAX_FILE_BYTES, locale),
    objects: LOCAL_KNOWLEDGE_MAX_OBJECTS_PER_DOCUMENT.toLocaleString(locale),
    duration: formatLimitDuration(LOCAL_KNOWLEDGE_PARSER_TIMEOUT_MS),
  });
}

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

// ---------------------------------------------------------------------------
// ConnectSourceForm — Issue #189 / #682 source connect affordance
// ---------------------------------------------------------------------------

interface ConnectSourceFormProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly onConnected: (connectedSource: string) => void;
  /** Called when a connect attempt begins, so an earlier confirmation cannot outlive it. */
  readonly onConnectStart?: () => void;
  readonly connectImpl?: typeof connectCapsuleSource;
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
  if (repositoryMode) {
    return { kind: "repository", repositoryRoot: trimmedRoot };
  }
  const files = parseFilesInput(filesInput);
  if (files.length === 0) {
    return { kind: "folder", rootPath: trimmedRoot, recursive: true };
  }
  return { kind: "files", rootPath: trimmedRoot, files };
}

function selectedSourceSummary(
  rootPath: string,
  filesInput: string,
  repositoryMode: boolean,
  t: I18nTranslate,
): string | null {
  const trimmedRoot = rootPath.trim();
  if (trimmedRoot === "") return null;
  if (repositoryMode) {
    return t("localKnowledge.detail.connect.selectedRepository", { path: trimmedRoot });
  }
  const fileCount = parseFilesInput(filesInput).length;
  if (fileCount > 0) {
    return t("localKnowledge.detail.connect.selectedDocuments", {
      count: fileCount.toString(),
      root: trimmedRoot,
    });
  }
  return t("localKnowledge.detail.connect.selectedSource", { path: trimmedRoot });
}

interface ConnectSourceState {
  readonly rootPath: string;
  readonly setRootPath: Dispatch<SetStateAction<string>>;
  readonly displayName: string;
  readonly setDisplayName: Dispatch<SetStateAction<string>>;
  readonly filesInput: string;
  readonly setFilesInput: Dispatch<SetStateAction<string>>;
  readonly specificFilesExpanded: boolean;
  readonly setSpecificFilesExpanded: Dispatch<SetStateAction<boolean>>;
  readonly repositoryMode: boolean;
  readonly busy: boolean;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly connectError: string | null;
  readonly setConnectError: Dispatch<SetStateAction<string | null>>;
  readonly changeRepositoryMode: (checked: boolean) => void;
  readonly reset: () => void;
}

function useConnectSourceState(): ConnectSourceState {
  const [rootPath, setRootPath] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [filesInput, setFilesInput] = useState("");
  const [specificFilesExpanded, setSpecificFilesExpanded] = useState(false);
  const [repositoryMode, setRepositoryMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  function changeRepositoryMode(checked: boolean): void {
    setRepositoryMode(checked);
    if (!checked) return;
    setFilesInput("");
    setSpecificFilesExpanded(false);
  }
  function reset(): void {
    setRootPath("");
    setDisplayName("");
    setFilesInput("");
    setSpecificFilesExpanded(false);
    setRepositoryMode(false);
  }
  return {
    rootPath,
    setRootPath,
    displayName,
    setDisplayName,
    filesInput,
    setFilesInput,
    specificFilesExpanded,
    setSpecificFilesExpanded,
    repositoryMode,
    busy,
    setBusy,
    connectError,
    setConnectError,
    changeRepositoryMode,
    reset,
  };
}

type NativeDialogOutcome = Awaited<ReturnType<typeof pickWithNativeDialog>>;

function applyNativeDialogOutcome(
  outcome: NativeDialogOutcome,
  onPicked: (paths: readonly string[]) => void,
  setConnectError: Dispatch<SetStateAction<string | null>>,
  t: I18nTranslate,
): void {
  if (outcome.kind === "picked") {
    onPicked(outcome.paths);
    // #2906 review (comment 3863185762): a mixed pick used to shrink silently -- the picker
    // returned N items, the response carried fewer, and nothing told the user why. Surface it
    // instead of clearing the notice, without blocking the valid subset that WAS picked.
    const rejectedCount = outcome.rejectedCount ?? 0;
    // #2906 round 3: real singular/plural variants -- "1 selected item(s) ... were skipped" was
    // grammatically wrong for the count === 1 case in both English and German.
    const partialSelectionKey =
      rejectedCount === 1
        ? "localKnowledge.nativeDialog.partialSelection.singular"
        : "localKnowledge.nativeDialog.partialSelection.plural";
    setConnectError(rejectedCount > 0 ? t(partialSelectionKey, { count: rejectedCount }) : null);
    return;
  }
  if (outcome.kind === "busy") setConnectError(t("localKnowledge.nativeDialog.busy"));
  if (outcome.kind === "unsupported") {
    setConnectError(t("localKnowledge.nativeDialog.unavailable"));
  }
  if (outcome.kind === "error") setConnectError(outcome.message);
}

interface NativeSourcePickerController {
  readonly noteId: string;
  readonly supported: boolean;
  readonly openFolder: () => void;
  readonly openFiles: () => void;
}

function useNativeSourcePicker(
  state: ConnectSourceState,
  documentFilters: readonly NativeFileDialogFilter[],
  t: I18nTranslate,
): NativeSourcePickerController {
  const noteId = useId();
  const supported = useNativeFileDialogCapability();
  function openFolder(): void {
    void pickWithNativeDialog({
      mode: "open-directory",
      title: t("localKnowledge.detail.connect.chooseFolder"),
      ...(state.rootPath.trim().length > 0 ? { defaultPath: state.rootPath.trim() } : {}),
    }).then((outcome): void => {
      applyNativeDialogOutcome(
        outcome,
        (paths): void => {
          const picked = paths[0];
          if (picked !== undefined) state.setRootPath(picked);
          state.setFilesInput("");
          state.setSpecificFilesExpanded(false);
        },
        state.setConnectError,
        t,
      );
    });
  }
  function openFiles(): void {
    void pickWithNativeDialog({
      mode: "open-files",
      title: t("localKnowledge.detail.connect.chooseFiles"),
      filters: documentFilters,
      ...(state.rootPath.trim().length > 0 ? { defaultPath: state.rootPath.trim() } : {}),
    }).then((outcome): void => {
      applyNativeDialogOutcome(
        outcome,
        (paths): void => {
          const mapped = nativePathsToRootAndFiles(paths);
          state.setRootPath(mapped.rootPath);
          state.setFilesInput(mapped.files.join("\n"));
          state.setSpecificFilesExpanded(true);
        },
        state.setConnectError,
        t,
      );
    });
  }
  return { noteId, supported, openFolder, openFiles };
}

interface ConnectSourceSubmissionController {
  readonly scope: ConnectCapsuleSourceScope | null;
  readonly selectedSource: string | null;
  /** The file count a broad folder waits on, or null when nothing waits for an answer. */
  readonly broad: LocalKnowledgeSourceConfirmation | null;
  readonly dismissBroad: () => void;
  readonly connect: (confirmBroadFolder?: boolean) => Promise<void>;
}

interface BroadQuestion {
  readonly broad: LocalKnowledgeSourceConfirmation | null;
  readonly ask: (confirmation: LocalKnowledgeSourceConfirmation | null) => void;
}

// The answer belongs to the folder it counted: once the path changes, the question is gone, so a
// confirmation never adds a folder the person was not shown.
function useBroadQuestion(scope: ConnectCapsuleSourceScope | null): BroadQuestion {
  const scopeKey = scope === null ? "" : JSON.stringify(scope);
  const [asked, setAsked] = useState<{
    readonly scopeKey: string;
    readonly confirmation: LocalKnowledgeSourceConfirmation;
  } | null>(null);
  return {
    broad: asked !== null && asked.scopeKey === scopeKey ? asked.confirmation : null,
    ask: (confirmation) => setAsked(confirmation === null ? null : { scopeKey, confirmation }),
  };
}

function requestConnect(
  connectImpl: typeof connectCapsuleSource,
  capsuleId: KnowledgeCapsuleId,
  scope: ConnectCapsuleSourceScope,
  displayName: string,
  confirmBroadFolder: boolean,
): ReturnType<typeof connectCapsuleSource> {
  const name = displayName.trim() === "" ? undefined : displayName.trim();
  if (confirmBroadFolder) return connectImpl(capsuleId, scope, name, { confirmBroadFolder });
  return name === undefined ? connectImpl(capsuleId, scope) : connectImpl(capsuleId, scope, name);
}

function useConnectSourceSubmission(
  capsuleId: KnowledgeCapsuleId,
  onConnected: (connectedSource: string) => void,
  onConnectStart: (() => void) | undefined,
  connectImpl: typeof connectCapsuleSource,
  state: ConnectSourceState,
  t: I18nTranslate,
): ConnectSourceSubmissionController {
  const scope = buildScope(state.rootPath, state.filesInput, state.repositoryMode);
  const selectedSource = selectedSourceSummary(
    state.rootPath,
    state.filesInput,
    state.repositoryMode,
    t,
  );
  const connectedRoot = state.rootPath.trim();
  const question = useBroadQuestion(scope);
  // A broad folder (a whole Desktop, a drive) asks once with its file count; the form keeps its
  // input until the person confirms and the server added the folder.
  async function connect(confirmBroadFolder = false): Promise<void> {
    if (scope === null || state.busy) return;
    if (confirmBroadFolder && question.broad === null) return;
    state.setBusy(true);
    state.setConnectError(null);
    question.ask(null);
    onConnectStart?.();
    try {
      const response = await requestConnect(
        connectImpl,
        capsuleId,
        scope,
        state.displayName,
        confirmBroadFolder,
      );
      const confirmation = sourceConfirmationOf(response);
      if (confirmation !== undefined) return question.ask(confirmation);
      state.reset();
      // The notice names the bare root: the selection summary is a sentence of its own.
      onConnected(connectedRoot);
    } catch (error) {
      state.setConnectError(formatError(error, t));
    } finally {
      state.setBusy(false);
    }
  }
  return {
    scope,
    selectedSource,
    broad: question.broad,
    dismissBroad: () => question.ask(null),
    connect,
  };
}

interface ConnectSourceViewProps {
  readonly state: ConnectSourceState;
  readonly picker: NativeSourcePickerController;
  readonly submission: ConnectSourceSubmissionController;
  readonly locale: string;
  readonly t: I18nTranslate;
}

function SourcePickerIntro({ locale, t }: Pick<ConnectSourceViewProps, "locale" | "t">): ReactNode {
  return (
    <div className={detailStyles.sourcePickerCopy}>
      <Explainable description={t("localKnowledge.detail.help.sourceSetup")}>
        <span className={detailStyles.sourcePickerTitle}>
          {t("localKnowledge.detail.connect.sourcePickerTitle")}
        </span>
      </Explainable>
      <span className={detailStyles.sourcePickerDescription}>
        {t("localKnowledge.detail.connect.sourcePickerDescription")}
      </span>
      <span className={detailStyles.sourcePickerFormats}>
        {t("localKnowledge.detail.connect.supportedFormats", {
          size: formatBytes(LOCAL_KNOWLEDGE_MAX_FILE_BYTES, locale),
        })}
      </span>
    </div>
  );
}

function NativeSourcePickerActions({
  picker,
  state,
  t,
}: Pick<ConnectSourceViewProps, "picker" | "state" | "t">): ReactNode {
  return (
    <div className={detailStyles.sourcePickerActions}>
      <button
        type="button"
        className="lk-btn lk-btn-primary"
        disabled={state.busy || !picker.supported}
        aria-describedby={picker.supported ? undefined : picker.noteId}
        title={t("localKnowledge.detail.help.sourceSetup")}
        onClick={picker.openFolder}
      >
        {t("localKnowledge.detail.connect.pickFolderSource")}
      </button>
      <button
        type="button"
        className="lk-btn lk-btn-primary"
        disabled={state.busy || !picker.supported || state.repositoryMode}
        aria-describedby={picker.supported ? undefined : picker.noteId}
        title={
          state.repositoryMode
            ? t("localKnowledge.detail.connect.repositoryFilesDisabledNote")
            : t("localKnowledge.detail.help.sourceSetup")
        }
        onClick={picker.openFiles}
      >
        {t("localKnowledge.detail.connect.pickDocumentSource")}
      </button>
    </div>
  );
}

function SourcePickerPanel({
  locale,
  picker,
  state,
  t,
}: Pick<ConnectSourceViewProps, "locale" | "picker" | "state" | "t">): ReactNode {
  return (
    <>
      <div className={detailStyles.sourcePickerPanel}>
        <SourcePickerIntro locale={locale} t={t} />
        <NativeSourcePickerActions picker={picker} state={state} t={t} />
      </div>
      {!picker.supported ? (
        <span id={picker.noteId} className="dlg-note">
          {t("localKnowledge.nativeDialog.unavailable")}
        </span>
      ) : null}
    </>
  );
}

function ConnectSourcePathRow({
  state,
  submission,
  t,
}: Pick<ConnectSourceViewProps, "state" | "submission" | "t">): ReactNode {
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
          disabled={state.busy}
          placeholder="/absolute/path/to/source"
          autoComplete="off"
          onChange={(event: ChangeEvent<HTMLInputElement>): void =>
            state.setRootPath(event.target.value)
          }
          onKeyDown={(event): void => {
            if (event.key === "Enter") void submission.connect();
          }}
        />
        <button
          type="button"
          className="lk-btn lk-btn-primary"
          disabled={state.busy || submission.scope === null}
          aria-busy={state.busy}
          onClick={(): void => {
            void submission.connect();
          }}
        >
          {state.busy
            ? t("localKnowledge.detail.connect.connecting")
            : t("localKnowledge.detail.connect.connect")}
        </button>
      </div>
    </div>
  );
}

function SourceDisplayNameRow({
  state,
  submission,
  t,
}: Pick<ConnectSourceViewProps, "state" | "submission" | "t">): ReactNode {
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
        onKeyDown={(event): void => {
          if (event.key === "Enter") void submission.connect();
        }}
      />
    </div>
  );
}

function RepositoryModeRow({ state, t }: Pick<ConnectSourceViewProps, "state" | "t">): ReactNode {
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

function SpecificFilesDisclosure({
  state,
  t,
}: Pick<ConnectSourceViewProps, "state" | "t">): ReactNode {
  return (
    <details
      className={detailStyles.specificFilesDisclosure}
      data-disabled={state.repositoryMode ? "true" : undefined}
      open={state.specificFilesExpanded && !state.repositoryMode}
      onToggle={(event): void => {
        if (!state.repositoryMode) state.setSpecificFilesExpanded(event.currentTarget.open);
      }}
    >
      <summary
        className={detailStyles.specificFilesSummary}
        aria-disabled={state.repositoryMode}
        title={
          state.repositoryMode
            ? t("localKnowledge.detail.connect.repositoryFilesDisabledNote")
            : undefined
        }
        onClick={(event): void => {
          if (state.repositoryMode) event.preventDefault();
        }}
      >
        <span>
          <Explainable description={t("localKnowledge.detail.help.specificFiles")}>
            {t("localKnowledge.detail.connect.specificFiles")}
          </Explainable>
        </span>
        <span className={detailStyles.disclosureIcon} aria-hidden="true" />
      </summary>
      <label htmlFor="lkd-connect-files-input" className="dlg-label">
        {t("localKnowledge.detail.connect.relativeFiles")}
      </label>
      <textarea
        id="lkd-connect-files-input"
        className="dlg-input lkd-connect-input"
        value={state.filesInput}
        disabled={state.busy || state.repositoryMode}
        placeholder={"src/app.ts\nREADME.md"}
        rows={4}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>): void =>
          state.setFilesInput(event.target.value)
        }
      />
    </details>
  );
}

function RepositoryFilesNote({ state, t }: Pick<ConnectSourceViewProps, "state" | "t">): ReactNode {
  if (!state.repositoryMode) return null;
  return (
    <p className={detailStyles.selectedSourceNote}>
      {t("localKnowledge.detail.connect.repositoryFilesDisabledNote")}
    </p>
  );
}

function ConnectSourceFields(props: ConnectSourceViewProps): ReactNode {
  return (
    <div className="lkd-connect-form" aria-label={props.t("localKnowledge.detail.connect.region")}>
      <SourcePickerPanel
        locale={props.locale}
        picker={props.picker}
        state={props.state}
        t={props.t}
      />
      {props.submission.selectedSource !== null ? (
        <p className={detailStyles.selectedSourceNote}>{props.submission.selectedSource}</p>
      ) : null}
      <ConnectSourcePathRow state={props.state} submission={props.submission} t={props.t} />
      <SourceDisplayNameRow state={props.state} submission={props.submission} t={props.t} />
      <RepositoryModeRow state={props.state} t={props.t} />
      <SpecificFilesDisclosure state={props.state} t={props.t} />
      <RepositoryFilesNote state={props.state} t={props.t} />
      <BroadFolderConfirm
        folderPath={props.state.rootPath.trim()}
        confirmation={props.submission.broad}
        busy={props.state.busy}
        onConfirm={() => void props.submission.connect(true)}
        onCancel={props.submission.dismissBroad}
        t={props.t}
      />
      {props.state.connectError !== null ? (
        <div role="alert" aria-live="assertive" className="lk-alert">
          {props.state.connectError}
        </div>
      ) : null}
    </div>
  );
}

function ConnectSourceForm({
  capsuleId,
  onConnected,
  onConnectStart,
  connectImpl = connectCapsuleSource,
}: ConnectSourceFormProps): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const state = useConnectSourceState();
  const documentFilters = nativeDocumentFilters(t);
  const picker = useNativeSourcePicker(state, documentFilters, t);
  const submission = useConnectSourceSubmission(
    capsuleId,
    onConnected,
    onConnectStart,
    connectImpl,
    state,
    t,
  );
  return (
    <ConnectSourceFields
      state={state}
      picker={picker}
      submission={submission}
      locale={locale}
      t={t}
    />
  );
}

// ---------------------------------------------------------------------------
// Focus-trap hook (mirrors GatewaySetupDialog pattern)
// ---------------------------------------------------------------------------

function useFocusTrap(
  dialogRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  onEscape: () => void,
): void {
  // Remember the element that opened the dialog and give focus back to it when
  // the dialog unmounts — WCAG 2.4.3; mirrors useComposeFocusTrap in
  // capsule-set-compose.tsx (uiux-fix F033, C036). Kept in a separate effect:
  // the keydown effect below re-runs whenever `onEscape` gets a new identity,
  // and restoring focus on every re-render would yank focus out of the form.
  useEffect(() => {
    if (!active) return undefined;
    const trigger = document.activeElement as HTMLElement | null;
    return () => trigger?.focus?.();
  }, [active]);

  useEffect(() => {
    if (!active) return undefined;
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;

    // Move focus into the dialog on mount
    const firstFocusable = dialog.querySelector<HTMLElement>(
      "button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])",
    );
    firstFocusable?.focus();

    // Capture the narrowed non-null reference so the inner handler can use it
    // without TypeScript losing the narrowing across the closure boundary.
    const narrowedDialog: HTMLElement = dialog;

    function focusablesIn(root: HTMLElement): readonly HTMLElement[] {
      return Array.from(
        root.querySelectorAll<HTMLElement>(
          "button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])",
        ),
      );
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscape();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = focusablesIn(narrowedDialog);
      if (focusables.length === 0) {
        // All controls are disabled while busy — keep Tab from escaping
        // behind the backdrop (uiux-fix F033, C036).
        event.preventDefault();
        return;
      }
      const first = focusables[0] as HTMLElement;
      const last = focusables.at(-1) as HTMLElement;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    narrowedDialog.addEventListener("keydown", handleKeyDown);
    return () => narrowedDialog.removeEventListener("keydown", handleKeyDown);
  }, [active, dialogRef, onEscape]);
}

// ---------------------------------------------------------------------------
// ConfirmModal
// ---------------------------------------------------------------------------

interface ConfirmModalProps {
  readonly kind: ActionKind;
  readonly capsuleDisplayName: string;
  readonly nameInput: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly progress: ProgressState | null;
  readonly onNameChange: (value: string) => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

function progressActionLabel(kind: ProgressActionKind, t: I18nTranslate): string {
  if (kind === "index") return t("localKnowledge.detail.progress.indexing");
  if (kind === "reembed") return t("localKnowledge.detail.progress.reembedding");
  if (kind === "refresh") return t("localKnowledge.detail.progress.refreshing");
  return t("localKnowledge.detail.progress.repairing");
}

function ActionProgress({
  kind,
  progress,
  t,
}: {
  readonly kind: ProgressActionKind;
  readonly progress: ProgressState;
  readonly t: I18nTranslate;
}): ReactNode {
  const detail = progress.detail;
  const latestJob = detail?.indexingJobs[0];
  const totalDocuments = latestJob?.totalDocuments ?? detail?.health.documentCount ?? 0;
  const completed = completedDocuments(latestJob);
  const documentProgress = totalDocuments > 0 ? completed / totalDocuments : 0;
  const chunkCount = detail?.health.chunkCount ?? 0;
  const vectorCount = detail?.health.vectorCount ?? 0;
  const vectorProgress = chunkCount > 0 ? vectorCount / chunkCount : 0;
  const elapsedMs = progress.now - progress.startedAt;
  const docsPerMs = completed > 0 ? completed / Math.max(elapsedMs, 1) : 0;
  const etaMs = docsPerMs > 0 ? Math.max(0, totalDocuments - completed) / docsPerMs : 0;
  const statusLabel = latestJob?.status ?? detail?.capsule.lifecycleState ?? "starting";
  const actionLabel = progressActionLabel(kind, t);
  const etaLabel =
    docsPerMs > 0 && totalDocuments > completed
      ? t("localKnowledge.detail.progress.remaining", { duration: formatDuration(etaMs) })
      : t("localKnowledge.detail.progress.estimating");

  return (
    <div
      className="lkd-action-progress"
      role="status"
      aria-live="polite"
      title={t("localKnowledge.detail.help.actionProgress")}
    >
      <div className="lkd-action-progress-head">
        <span>{actionLabel}</span>
        <span>{statusLabel}</span>
      </div>
      <div className="lkd-action-progress-note">
        {t("localKnowledge.detail.progress.elapsed", {
          duration: formatDuration(elapsedMs),
          eta: etaLabel,
        })}
      </div>
      <div className="lkd-status-bars">
        <div className="lkd-status-bar-row" title={t("localKnowledge.detail.help.actionDocuments")}>
          <span>{t("localKnowledge.detail.progress.documents")}</span>
          <ProgressBar
            value={documentProgress}
            label={t("localKnowledge.detail.progress.documentProgress")}
          />
          <span>
            {completed.toString()} / {totalDocuments.toString()}
          </span>
        </div>
        <div className="lkd-status-bar-row" title={t("localKnowledge.detail.help.actionVectors")}>
          <span>{t("localKnowledge.detail.progress.vectors")}</span>
          <ProgressBar
            value={vectorProgress}
            label={t("localKnowledge.detail.progress.vectorProgress")}
          />
          <span>
            {vectorCount.toString()} / {chunkCount.toString()}
          </span>
        </div>
      </div>
      {progress.pollError !== null ? (
        <div className="lkd-action-progress-note">
          {t("localKnowledge.detail.progress.delayed", { error: progress.pollError })}
        </div>
      ) : null}
    </div>
  );
}

function ProgressBar({
  value,
  label,
}: {
  readonly value: number;
  readonly label: string;
}): ReactNode {
  return (
    <div className="lkd-progress" role="img" aria-label={`${label}: ${formatPercent(value)}`}>
      <span className="lkd-progress-fill" data-tone="ok" style={progressStyle(value)} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// IndexActionRow — Issue #189/#682 "Index now" button + its own error/progress
// ---------------------------------------------------------------------------

interface IndexActionRowProps {
  readonly indexButtonRef: React.RefObject<HTMLButtonElement | null>;
  readonly indexBusy: boolean;
  readonly indexError: string | null;
  readonly progress: ProgressState | null;
  readonly onIndex: () => void;
  readonly t: I18nTranslate;
}

function IndexActionRow({
  indexButtonRef,
  indexBusy,
  indexError,
  progress,
  onIndex,
  t,
}: IndexActionRowProps): ReactNode {
  return (
    <div className={`lkd-index-row ${detailStyles.indexPrompt}`}>
      <button
        ref={indexButtonRef}
        type="button"
        className="lk-btn lk-btn-primary"
        aria-label={t("localKnowledge.detail.actions.index.aria")}
        aria-busy={indexBusy}
        disabled={indexBusy}
        title={t("localKnowledge.detail.help.indexNow")}
        onClick={onIndex}
      >
        {indexBusy
          ? t("localKnowledge.detail.actions.index.busy")
          : t("localKnowledge.detail.actions.index.button")}
      </button>
      {indexError !== null ? (
        <div role="alert" aria-live="assertive" className="lk-alert">
          {indexError}
        </div>
      ) : null}
      {indexBusy && progress !== null ? (
        <ActionProgress kind="index" progress={progress} t={t} />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// MaintenanceActionsGroup — re-embed / rebuild / refresh / repair / delete row
// ---------------------------------------------------------------------------

interface MaintenanceActionsGroupProps {
  readonly capsuleDisplayName: string;
  readonly showReembedButton: boolean;
  readonly showRebuildButton: boolean;
  readonly reembedRecommended: boolean;
  readonly contextualRebuildRequired: boolean;
  readonly actionDisabled: boolean;
  readonly onReembed: () => void;
  readonly onRebuild: () => void;
  readonly onRefresh: () => void;
  readonly onRepair: () => void;
  readonly onDelete: () => void;
  readonly t: I18nTranslate;
}

function MaintenanceActionsGroup({
  capsuleDisplayName,
  showReembedButton,
  showRebuildButton,
  reembedRecommended,
  contextualRebuildRequired,
  actionDisabled,
  onReembed,
  onRebuild,
  onRefresh,
  onRepair,
  onDelete,
  t,
}: MaintenanceActionsGroupProps): ReactNode {
  return (
    <fieldset
      aria-label={t("localKnowledge.detail.actions.group", { name: capsuleDisplayName })}
      className="lkd-actions-group"
      style={NATIVE_FIELDSET_RESET_STYLE}
    >
      {showReembedButton ? (
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          data-recommended={reembedRecommended ? "true" : "false"}
          aria-label={t("localKnowledge.detail.actions.reembed.aria", {
            name: capsuleDisplayName,
          })}
          title={t("localKnowledge.detail.help.actionReembed")}
          disabled={actionDisabled}
          onClick={onReembed}
        >
          {t("localKnowledge.detail.actions.reembed.button")}
        </button>
      ) : null}
      {showRebuildButton ? (
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          data-recommended={contextualRebuildRequired ? "true" : "false"}
          aria-label={t("localKnowledge.detail.actions.rebuild.aria", {
            name: capsuleDisplayName,
          })}
          title={t("localKnowledge.detail.help.actionRebuild")}
          disabled={actionDisabled}
          onClick={onRebuild}
        >
          {t("localKnowledge.detail.actions.rebuild.button")}
        </button>
      ) : null}
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-label={t("localKnowledge.detail.actions.refresh.aria", {
          name: capsuleDisplayName,
        })}
        title={t("localKnowledge.detail.help.actionRefresh")}
        disabled={actionDisabled}
        onClick={onRefresh}
      >
        {t("localKnowledge.detail.actions.refresh.button")}
      </button>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-label={t("localKnowledge.detail.actions.repair.aria", {
          name: capsuleDisplayName,
        })}
        title={t("localKnowledge.detail.help.actionRepair")}
        disabled={actionDisabled}
        onClick={onRepair}
      >
        {t("localKnowledge.detail.actions.repair.button")}
      </button>
      <button
        type="button"
        className="lk-btn lk-btn-danger"
        aria-label={t("localKnowledge.detail.actions.delete.aria", {
          name: capsuleDisplayName,
        })}
        title={t("localKnowledge.detail.help.actionDelete")}
        onClick={onDelete}
      >
        {t("common.delete")}
      </button>
    </fieldset>
  );
}

function ConfirmModal({
  kind,
  capsuleDisplayName,
  nameInput,
  busy,
  error,
  progress,
  onNameChange,
  onConfirm,
  onCancel,
}: ConfirmModalProps): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const confirmInputRef = useRef<HTMLInputElement>(null);
  useModalInteractionLock();
  useFocusTrap(dialogRef, true, onCancel);

  // Auto-focus the confirmation input when the modal opens. Done via ref + effect (not
  // autoFocus) so the focus only fires when the dialog mounts and not on every re-render —
  // satisfies jsx-a11y/no-autofocus while preserving the "type the pod name" flow.
  useEffect(() => {
    if (kind === "delete" && confirmInputRef.current !== null) {
      confirmInputRef.current.focus();
    }
  }, [kind]);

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
      dialog.querySelector<HTMLElement>("button:not([disabled]),input:not([disabled])")?.focus();
    }
  }, [busy]);

  const requiresTypedName = kind === "delete";
  const confirmEnabled = !busy && (!requiresTypedName || nameInput === capsuleDisplayName);

  const titleId = "lkd-confirm-title";
  const descId = "lkd-confirm-desc";

  return createPortal(
    <>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer-only backdrop dismissal is additive; Escape and explicit Cancel provide keyboard dismissal. */}
      <div
        className="dlg-overlay in"
        onClick={(e) => {
          if (e.target === e.currentTarget) onCancel();
        }}
      >
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- native dialog owns the modal semantics and receives the established focus trap. */}
        <dialog
          ref={dialogRef}
          open
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descId}
          className="dlg"
          tabIndex={-1}
          style={NATIVE_DIALOG_STYLE}
        >
          <div className="dlg-head">
            <div className="dlg-htext">
              <div id={titleId} className="dlg-title">
                {actionTitle(kind, t)}
              </div>
              <div id={descId} className="dlg-sub">
                {actionDescription(kind, capsuleDisplayName, t)}
              </div>
            </div>
          </div>

          {requiresTypedName ? (
            <div className="dlg-body">
              <div className="dlg-field">
                <label htmlFor="lkd-confirm-name-input" className="dlg-label">
                  {t("localKnowledge.detail.actions.delete.confirmName")}
                </label>
                <input
                  id="lkd-confirm-name-input"
                  type="text"
                  className="dlg-input"
                  value={nameInput}
                  autoComplete="off"
                  ref={confirmInputRef}
                  disabled={busy}
                  placeholder={capsuleDisplayName}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => onNameChange(e.target.value)}
                />
              </div>
              {error !== null ? (
                <div role="alert" className="lk-alert" style={{ marginTop: 4 }}>
                  {error}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="dlg-body">
              {busy && progress !== null ? (
                <ActionProgress kind={kind} progress={progress} t={t} />
              ) : null}
              {error !== null ? (
                <div role="alert" className="lk-alert">
                  {error}
                </div>
              ) : null}
            </div>
          )}

          <div className="dlg-foot">
            <button type="button" className="dlg-btn" disabled={busy} onClick={onCancel}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="dlg-btn lkd-btn-destructive"
              disabled={!confirmEnabled}
              aria-disabled={!confirmEnabled}
              onClick={onConfirm}
            >
              {confirmButtonLabel(kind, busy, t)}
            </button>
          </div>
        </dialog>
      </div>
    </>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// AffectedSetsNotice — AUDIT-E1821-001: deleting a capsule that belongs to one or
// more Knowledge Pod Sets cascades the membership row out silently. The delete
// response already carries affectedCapsuleSetIds; this surfaces it as a visible,
// must-acknowledge notice before navigating away, instead of discarding it.
// ---------------------------------------------------------------------------

function AffectedSetsNotice({
  affectedCapsuleSetCount,
  onContinue,
}: {
  readonly affectedCapsuleSetCount: number;
  readonly onContinue: () => void;
}): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalInteractionLock();
  useFocusTrap(dialogRef, true, onContinue);

  const titleId = "lkd-affected-sets-title";
  const descId = "lkd-affected-sets-desc";

  return createPortal(
    // This scrim carries no interaction, so the ordinary non-semantic <div> is sufficient.
    <div className="dlg-overlay in">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="dlg"
        tabIndex={-1}
      >
        <div className="dlg-head">
          <div className="dlg-htext">
            <div id={titleId} className="dlg-title">
              {t("localKnowledge.detail.deleteAffectedSets.title")}
            </div>
            <div id={descId} className="dlg-sub">
              {t(
                affectedCapsuleSetCount === 1
                  ? "localKnowledge.detail.deleteAffectedSets.description.one"
                  : "localKnowledge.detail.deleteAffectedSets.description.many",
                { count: affectedCapsuleSetCount },
              )}
            </div>
          </div>
        </div>
        <div className="dlg-foot">
          <button type="button" className="dlg-btn" onClick={onContinue}>
            {t("common.continue")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// CapsuleActions — root export
// ---------------------------------------------------------------------------

export interface CapsuleActionsProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly capsuleDisplayName: string;
  readonly sourceCount: number;
  readonly lifecycleState: CapsuleLifecycleState;
  readonly vectorCompatible?: boolean;
  readonly contextualRebuildRequired?: boolean;
  readonly onActionComplete: () => void;
  readonly onDeleted?: (response: CapsuleActionResponse) => void;
  // Injectable seams for tests
  readonly connectCapsuleSourceImpl?: typeof connectCapsuleSource;
  readonly deleteCapsuleImpl?: typeof deleteCapsule;
  readonly refreshCapsuleImpl?: typeof refreshCapsuleChangedFiles;
  readonly repairCapsuleImpl?: typeof repairCapsuleFailedFiles;
  readonly reembedCapsuleImpl?: typeof reembedCapsuleForCurrentModel;
  readonly rebuildCapsuleImpl?: typeof rebuildCapsuleIndex;
  readonly startIndexingImpl?: typeof startIndexing;
  readonly fetchCapsuleDetailImpl?: typeof fetchCapsuleDetail;
  /** Poll cadence for in-flight runs; injectable so tests drive the loop without real 2s waits. */
  readonly pollIntervalMs?: number;
  /** Newest indexing-job id the detail page currently shows; anchors id-difference settlement. */
  readonly latestJobId?: string;
}

export function CapsuleActions({
  capsuleId,
  capsuleDisplayName,
  sourceCount,
  lifecycleState,
  vectorCompatible = true,
  contextualRebuildRequired = false,
  onActionComplete,
  onDeleted,
  connectCapsuleSourceImpl = connectCapsuleSource,
  deleteCapsuleImpl = deleteCapsule,
  refreshCapsuleImpl = refreshCapsuleChangedFiles,
  repairCapsuleImpl = repairCapsuleFailedFiles,
  reembedCapsuleImpl = reembedCapsuleForCurrentModel,
  rebuildCapsuleImpl = rebuildCapsuleIndex,
  startIndexingImpl = startIndexing,
  fetchCapsuleDetailImpl = fetchCapsuleDetail,
  pollIntervalMs = 2_000,
  latestJobId,
}: CapsuleActionsProps): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // AUDIT-E1821-001: delayed onDeleted — when the delete response reports affected
  // Knowledge Pod Sets, hold navigation until the user acknowledges the notice.
  const [pendingDeleteResponse, setPendingDeleteResponse] = useState<CapsuleActionResponse | null>(
    null,
  );
  const [connectedSource, setConnectedSource] = useState<string | null>(null);
  const indexButtonRef = useRef<HTMLButtonElement>(null);
  const focusIndexOnceRef = useRef(false);
  const [connectGeneration, setConnectGeneration] = useState(0);
  const [indexBusy, setIndexBusy] = useState(false);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressState | null>(null);
  const progressActive = isProgressActive(progress, indexBusy, busy, confirm);

  useEffect(() => {
    if (!progressActive) return undefined;
    const tick = window.setInterval(() => {
      setProgress(progressAfterTick);
    }, 1_000);
    return () => window.clearInterval(tick);
  }, [progressActive]);

  useEffect(() => {
    if (!progressActive) return undefined;
    let cancelled = false;
    void pollCapsuleProgress(capsuleId, fetchCapsuleDetailImpl, t, () => cancelled, setProgress);
    const timer = window.setInterval(() => {
      void pollCapsuleProgress(capsuleId, fetchCapsuleDetailImpl, t, () => cancelled, setProgress);
    }, pollIntervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [capsuleId, fetchCapsuleDetailImpl, pollIntervalMs, progressActive, t]);

  // Settle the detached run: the persisted job row is the source of truth, so the polling —
  // not the start fetch — decides when indexing is over, surfaces a failed run, and refreshes.
  useEffect(() => {
    if (!indexBusy) return;
    const job = settledJobFor(progress);
    if (job === undefined) return;
    setIndexBusy(false);
    setProgress(null);
    if (job.status === "failed") {
      setIndexError(
        t("localKnowledge.detail.index.runFailed", {
          message: job.lastError?.message ?? job.status,
        }),
      );
    }
    onActionComplete();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onActionComplete is a stable page callback; re-running on its identity would re-settle the same terminal job.
  }, [indexBusy, progress, t]);

  // Re-attach after a page reload: a capsule mid-indexing (the run survives any transport
  // blip server-side) shows its live progress again instead of a dead Index button that only
  // answers "already running".
  useEffect(() => {
    if (lifecycleState !== "indexing" || indexBusy) return;
    setProgress((current) => current ?? initialProgressState(Date.now(), true));
    setIndexBusy(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attach exactly when the capsule reports an in-flight run; indexBusy is read for idempotence, not as a trigger.
  }, [lifecycleState]);

  // The connect POST succeeded: say so, ask the page to re-read the pod and hand the person the
  // next step. Connecting and indexing stay separate actions (knowledge-pods.md); the notice lives
  // here because the page re-read must not unmount this component and drop it.
  function handleConnected(source: string): void {
    // A blank source name renders no sentence; the focus hand-off still happens once.
    setConnectedSource(source.trim() === "" ? null : source);
    focusIndexOnceRef.current = true;
    setConnectGeneration((generation) => generation + 1);
    onActionComplete();
  }

  function handleConnectStart(): void {
    setConnectedSource(null);
    focusIndexOnceRef.current = false;
  }

  // Index now takes focus exactly once per successful connect, as soon as the re-read shows a
  // source; later source-count changes (a removal, say) never pull focus back.
  useEffect(() => {
    if (!focusIndexOnceRef.current || sourceCount === 0) return;
    focusIndexOnceRef.current = false;
    indexButtonRef.current?.focus();
  }, [connectGeneration, sourceCount]);

  // A removal makes the confirmation stale.
  const previousSourceCountRef = useRef(sourceCount);
  useEffect(() => {
    if (sourceCount < previousSourceCountRef.current) {
      setConnectedSource(null);
      focusIndexOnceRef.current = false;
    }
    previousSourceCountRef.current = sourceCount;
  }, [sourceCount]);

  async function handleIndex(): Promise<void> {
    if (indexBusy) return;
    setConnectedSource(null);
    setProgress(initialProgressState(Date.now(), false, latestJobId ?? null));
    setIndexBusy(true);
    setIndexError(null);
    try {
      // 202: the job is admitted and runs server-side; the 2s polling drives the panel and
      // settles the busy state when the persisted job reaches a terminal status. Clearing
      // busy here would re-enable the button against a still-running job.
      const response = await startIndexingImpl(capsuleId);
      setProgress((current) => progressWithWatchedJob(current, response.jobId ?? null));
    } catch (error) {
      setIndexError(formatError(error, t));
      setProgress(null);
      setIndexBusy(false);
    }
  }

  function openModal(kind: ActionKind): void {
    setActionError(null);
    setProgress(null);
    setConfirm({ kind, nameInput: "" });
  }

  function handleCancel(): void {
    if (busy) return;
    setConfirm(null);
    setActionError(null);
    setProgress(null);
  }

  function handleNameChange(value: string): void {
    setConfirm((prev) => (prev !== null ? { ...prev, nameInput: value } : null));
  }

  async function runAction(
    kind: ActionKind,
    action: () => Promise<CapsuleActionResponse>,
  ): Promise<void> {
    if (kind !== "delete") setProgress(initialProgressState());
    setBusy(true);
    setActionError(null);
    try {
      const response = await action();
      setProgress(null);
      setConfirm(null);
      if (kind === "delete") {
        resolveDeleteCompletion(response, onDeleted, onActionComplete, setPendingDeleteResponse);
      } else {
        onActionComplete();
      }
    } catch (error) {
      setActionError(formatError(error, t));
    } finally {
      setBusy(false);
    }
  }

  function handleContinueAfterDelete(): void {
    if (pendingDeleteResponse === null) return;
    const response = pendingDeleteResponse;
    setPendingDeleteResponse(null);
    if (onDeleted !== undefined) onDeleted(response);
    else onActionComplete();
  }

  function handleConfirm(): void {
    if (confirm === null || busy) return;
    const { kind } = confirm;
    void runAction(
      kind,
      actionRunnerFor(kind, capsuleId, {
        deleteCapsuleImpl,
        refreshCapsuleImpl,
        reembedCapsuleImpl,
        rebuildCapsuleImpl,
        repairCapsuleImpl,
      }),
    );
  }

  const showIndexButton = sourceCount > 0;
  const showReembedButton = sourceCount > 0;
  const showRebuildButton = sourceCount > 0;
  const reembedRecommended = sourceCount > 0 && !vectorCompatible;
  const actionDisabled = busy || indexBusy || lifecycleState === "indexing";

  // Rendered as its own block BELOW the .lk-header row (capsule-detail.tsx):
  // the multi-line connect form used to be squeezed into the header flex row
  // next to the H1 (uiux-fix F033, C104).
  return (
    <section
      className={`lkd-tools ${detailStyles.sourceSetup}`}
      aria-labelledby="lkd-source-setup-heading"
    >
      <div className={detailStyles.sourceSetupHeader}>
        <div>
          <h2 id="lkd-source-setup-heading" className={detailStyles.sourceSetupTitle}>
            <Explainable description={t("localKnowledge.detail.help.sourceSetup")}>
              {t("localKnowledge.detail.connect.title")}
            </Explainable>
          </h2>
          <p className={detailStyles.sourceSetupDescription}>
            {t("localKnowledge.detail.connect.description")}
          </p>
        </div>
      </div>
      <ConnectSourceForm
        key={capsuleId}
        capsuleId={capsuleId}
        onConnected={handleConnected}
        onConnectStart={handleConnectStart}
        connectImpl={connectCapsuleSourceImpl}
      />

      {connectedSource !== null ? (
        <p role="status" aria-live="polite" className={detailStyles.sourceSetupDescription}>
          {t("localKnowledge.detail.connect.connected", { source: connectedSource })}
        </p>
      ) : null}

      {showIndexButton ? (
        <IndexActionRow
          indexButtonRef={indexButtonRef}
          indexBusy={indexBusy}
          indexError={indexError}
          progress={progress}
          onIndex={() => void handleIndex()}
          t={t}
        />
      ) : null}

      <details className={detailStyles.maintenanceDisclosure}>
        <summary className={detailStyles.disclosureSummary}>
          <span>
            <Explainable description={t("localKnowledge.detail.help.maintenance")}>
              {t("localKnowledge.detail.actions.maintenance")}
            </Explainable>
          </span>
          <span>{t("localKnowledge.detail.actions.maintenanceHint")}</span>
          <span className={detailStyles.disclosureIcon} aria-hidden="true" />
        </summary>
        <p className="lkd-limit-note" title={t("localKnowledge.detail.help.maintenanceLimits")}>
          {localKnowledgeLimitSummary(t, locale)}
        </p>
        <MaintenanceActionsGroup
          capsuleDisplayName={capsuleDisplayName}
          showReembedButton={showReembedButton}
          showRebuildButton={showRebuildButton}
          reembedRecommended={reembedRecommended}
          contextualRebuildRequired={contextualRebuildRequired}
          actionDisabled={actionDisabled}
          onReembed={() => openModal("reembed")}
          onRebuild={() => openModal("rebuild")}
          onRefresh={() => openModal("refresh")}
          onRepair={() => openModal("repair")}
          onDelete={() => openModal("delete")}
          t={t}
        />
      </details>

      {confirm !== null ? (
        <ConfirmModal
          kind={confirm.kind}
          capsuleDisplayName={capsuleDisplayName}
          nameInput={confirm.nameInput}
          busy={busy}
          error={actionError}
          progress={progress}
          onNameChange={handleNameChange}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
        />
      ) : null}

      {pendingDeleteResponse !== null ? (
        <AffectedSetsNotice
          affectedCapsuleSetCount={pendingDeleteResponse.affectedCapsuleSetIds?.length ?? 0}
          onContinue={handleContinueAfterDelete}
        />
      ) : null}
    </section>
  );
}
