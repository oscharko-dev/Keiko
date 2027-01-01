"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  GitChangedFile,
  GitHistoryResponse,
  GitRepositoryDiffResponse,
  GitRepositoryStatusResponse,
} from "@oscharko-dev/keiko-contracts";

import { fetchGitDiff, fetchGitHistory, fetchGitStatus } from "./api";
import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "./coding-app-session-client";
import {
  parseUnifiedDiff,
  type DiffParseResult,
} from "@/app/components/desktop/widgets/cards/shared/diffParser";
import { notifyWorkspaceFileMutated } from "@/app/components/desktop/widgets/cards/workspace-file-events";
import {
  beginGitReadRetry,
  settleGitReadRetry,
  type GitReadRetryReport,
} from "@/app/components/desktop/widgets/cards/git-client/git-client-operation-diagnostics";
import { reportClientDiagnostic } from "./client-diagnostics";
import { correlationIdOf } from "./client-error-summary";
import {
  bffRequestErrorKind,
  isBrowserSessionRequired,
  isFailedGitRead,
  isGitReadTimeout,
} from "./http";

const CHANGE_SIGNAL_DEBOUNCE_MS = 400;

export interface CodingWorkbenchChangesClient {
  readonly getStatus: (
    root: string,
    options?: { readonly correlationId: string },
  ) => Promise<GitRepositoryStatusResponse>;
  readonly getHistory: (root: string) => Promise<GitHistoryResponse>;
  readonly getDiff: (
    root: string,
    path: string,
    options?: { readonly correlationId: string },
  ) => Promise<GitRepositoryDiffResponse>;
}

const DEFAULT_CLIENT: CodingWorkbenchChangesClient = {
  getStatus: fetchGitStatus,
  getHistory: (root) => fetchGitHistory({ root, limit: 1, skip: 0 }),
  getDiff: (root, path, options) => fetchGitDiff({ root, path, scope: "all" }, options),
};

/** "no-repository" is a folder without Git: the list comes from Git, so there is none to show. */
export type CodingWorkbenchChangesStatus =
  "idle" | "loading" | "ready" | "binding-lost" | "no-repository" | "unavailable" | "error";

export type CodingWorkbenchDiffStatus = "idle" | "loading" | "ready" | "empty" | "error";

export interface CodingWorkbenchChangesState {
  readonly status: CodingWorkbenchChangesStatus;
  readonly files: readonly GitChangedFile[];
  readonly selectedPath: string | null;
  readonly head: string | null;
  /** The canonical repository root the status read resolved, when it reported one. */
  readonly repositoryRoot: string | null;
  readonly truncated: boolean;
  /** The exact number of changed files Git listed; above `files.length` when the list is bounded. */
  readonly totalFiles: number;
  readonly diffStatus: CodingWorkbenchDiffStatus;
  /** The shown diff is read again and may still be the content from before that read. */
  readonly diffRefreshing?: boolean;
  readonly diff: DiffParseResult | null;
  readonly diffTruncated: boolean;
  /** The failed status read reached its deadline, at the server or in the browser. */
  readonly timedOut?: boolean;
  /** The same for the failed read of the selected file's diff. */
  readonly diffTimedOut?: boolean;
  /** A closed process failure keeps the selected file and explains which Git read failed. */
  readonly diffGitError?: boolean;
  /** The person asked for the failed read again and it has not answered yet. */
  readonly retrying?: boolean;
  /** The same for the diff. */
  readonly diffRetrying?: boolean;
}

export interface UseCodingWorkbenchChangesInput {
  readonly root: string | null;
  readonly runId: string | undefined;
  readonly changeSignal: string | null;
  readonly bindingPending: boolean;
  /** See {@link RunBoundRootInput.runRoot}: the run's own verified root, so another workspace's
   * changes are never captioned as this run's. */
  readonly runRoot: string | null;
  readonly client?: CodingWorkbenchChangesClient | undefined;
}

export interface UseCodingWorkbenchChangesResult extends CodingWorkbenchChangesState {
  readonly selectPath: (path: string) => void;
  readonly retry: () => void;
  /** Retries only the selected file's diff (#3635) — a transient diff-read failure does not
   * disturb the panel's `status`, so the whole-panel {@link retry} above never surfaces a control
   * for it and reselecting the already-selected file is a no-op ({@link selectPath}). */
  readonly retryDiff: () => void;
}

const EMPTY_STATE: CodingWorkbenchChangesState = {
  status: "idle",
  files: [],
  selectedPath: null,
  head: null,
  repositoryRoot: null,
  truncated: false,
  totalFiles: 0,
  diffStatus: "idle",
  diff: null,
  diffTruncated: false,
};

function unavailable(status: CodingWorkbenchChangesStatus): CodingWorkbenchChangesState {
  return { ...EMPTY_STATE, status };
}

function unreadableStatus(
  reason: GitRepositoryStatusResponse["reason"],
): CodingWorkbenchChangesStatus {
  if (isFailedGitRead(reason)) return "error";
  return reason === "not-a-repository" ? "no-repository" : "unavailable";
}

// A spent deadline is its own explanation, not the general refusal or transport failure.
function failedSnapshot(
  cause: unknown,
  otherwise: CodingWorkbenchChangesStatus,
): CodingWorkbenchChangesState {
  return isGitReadTimeout(cause)
    ? { ...unavailable("error"), timedOut: true }
    : unavailable(otherwise);
}

function headLabel(
  status: GitRepositoryStatusResponse,
  history: GitHistoryResponse | null,
): string {
  return history?.entries[0]?.shortSha ?? status.branch ?? "HEAD";
}

function nextSelectedPath(
  current: CodingWorkbenchChangesState,
  files: readonly GitChangedFile[],
): string | null {
  if (files.some((file) => file.path === current.selectedPath)) return current.selectedPath;
  return files[0]?.path ?? null;
}

// Stale-while-revalidate merge: keep the previously rendered diff visible when the same file is
// still selected after a refresh. Blanking it would unmount the diff pane on every change signal,
// destroying keyboard focus and re-announcing the polite live region during a run.
function readyState(
  current: CodingWorkbenchChangesState,
  status: GitRepositoryStatusResponse,
  history: GitHistoryResponse | null,
): CodingWorkbenchChangesState {
  const selectedPath = nextSelectedPath(current, status.changes);
  const sameSelection = selectedPath !== null && selectedPath === current.selectedPath;
  return {
    status: "ready",
    files: status.changes,
    selectedPath,
    head: headLabel(status, history),
    repositoryRoot: status.repositoryRoot ?? null,
    truncated: status.truncated,
    totalFiles: Math.max(status.totalChanges ?? 0, status.changes.length),
    diffStatus: diffStatusForMerge(current, selectedPath, sameSelection),
    diff: sameSelection ? current.diff : null,
    diffTruncated: sameSelection ? current.diffTruncated : false,
    diffRefreshing: sameSelection && current.diffRefreshing === true,
    diffTimedOut: sameSelection && current.diffTimedOut === true,
    diffGitError: sameSelection && current.diffGitError === true,
    diffRetrying: sameSelection && current.diffRetrying === true,
  };
}

function diffStatusForMerge(
  current: CodingWorkbenchChangesState,
  selectedPath: string | null,
  sameSelection: boolean,
): CodingWorkbenchDiffStatus {
  if (selectedPath === null) return "idle";
  if (sameSelection) return current.diffStatus === "idle" ? "loading" : current.diffStatus;
  return "loading";
}

// #3648: history names only the revision label (headLabel already falls back to the branch or
// "HEAD"), so a failed or unavailable history read must never hide the status read's otherwise
// available changed files. Its failure is caught and reported here, on its own, instead of joining
// the `Promise.all` and sinking the whole snapshot into the panel-wide error/unavailable state.
async function loadHistory(
  client: CodingWorkbenchChangesClient,
  root: string,
): Promise<GitHistoryResponse | null> {
  try {
    return await client.getHistory(root);
  } catch (error) {
    const correlationId = correlationIdOf(error);
    reportClientDiagnostic("[keiko] coding workbench change history read failed", {
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      ...(correlationId === undefined ? {} : { correlationId }),
    });
    return null;
  }
}

async function loadChanges(
  client: CodingWorkbenchChangesClient,
  root: string,
  retried: GitReadRetryReport | null,
): Promise<readonly [GitRepositoryStatusResponse, GitHistoryResponse | null]> {
  await codingAppSessionPairingSettled();
  const status =
    retried === null
      ? client.getStatus(root)
      : client.getStatus(root, { correlationId: retried.correlationId });
  return Promise.all([status, loadHistory(client, root)]);
}

type PendingRetry = RefObject<GitReadRetryReport | null>;

// The read about to start answers the retry the person asked for, if one waits.
function takeRetry(pending: PendingRetry): GitReadRetryReport | null {
  const retried = pending.current;
  pending.current = null;
  return retried;
}

// Within one run a re-read keeps what the panel already settled on until the new read lands: the
// files and diff of a ready snapshot, or the explanation of an unavailable, failed or lost read.
// Resetting a settled explanation to loading unmounted the Changes disclosure and remounted it
// collapsed while the person was reading it (PR #4095).
function keepsSettledState(current: CodingWorkbenchChangesState, runIdChanged: boolean): boolean {
  return !runIdChanged && current.status !== "idle" && current.status !== "loading";
}

// One read of the changes. A read that was replaced meanwhile settles nothing but its retry.
function readSnapshot(input: {
  readonly client: CodingWorkbenchChangesClient;
  readonly root: string;
  readonly retried: GitReadRetryReport | null;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchChangesState>>;
  readonly isCancelled: () => boolean;
}): void {
  const { client, root, retried, setState, isCancelled } = input;
  void loadChanges(client, root, retried).then(
    ([status, history]) => {
      if (isCancelled()) {
        retried?.superseded();
        return;
      }
      settleGitReadRetry(retried, status);
      if (!status.available) setState(failedSnapshot(status, unreadableStatus(status.reason)));
      else setState((current) => readyState(current, status, history));
    },
    (error: unknown) => {
      if (isCancelled()) {
        retried?.superseded();
        return;
      }
      retried?.failed(error);
      // #4673: the BFF refuses an unpaired window's read before Git runs. That is the same
      // content-free "unavailable" a paired-session check used to answer, not a transport fault.
      setState(failedSnapshot(error, isBrowserSessionRequired(error) ? "unavailable" : "error"));
    },
  );
}

// What the panel shows until the next read answers: what it had settled on within the run, marked
// when the person's retry is under way, and otherwise the loading state.
function awaitingState(
  current: CodingWorkbenchChangesState,
  runIdChanged: boolean,
  retrying: boolean,
): CodingWorkbenchChangesState {
  if (!keepsSettledState(current, runIdChanged)) {
    return { ...unavailable("loading"), selectedPath: runIdChanged ? null : current.selectedPath };
  }
  return retrying ? { ...current, retrying } : current;
}

// The retry the read about to start answers. One pressed while the binding is unresolved waits for
// the read that follows; one that no read of its run can answer is superseded.
function claimRetry(
  pending: PendingRetry,
  input: { readonly readable: boolean; readonly waits: boolean },
): GitReadRetryReport | null {
  if (input.waits) return null;
  const retried = takeRetry(pending);
  if (input.readable) return retried;
  retried?.superseded();
  return null;
}

// A retry still waiting when the panel closes has its end recorded too.
function useSupersedeOnClose(pending: PendingRetry): void {
  useEffect(
    () => (): void => {
      takeRetry(pending)?.superseded();
    },
    [pending],
  );
}

function useChangesSnapshot(input: {
  readonly client: CodingWorkbenchChangesClient;
  readonly root: string | null;
  readonly runId: string | undefined;
  readonly bindingPending: boolean;
  readonly epoch: number;
  readonly pendingRetry: PendingRetry;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchChangesState>>;
}): void {
  const { bindingPending, client, epoch, pendingRetry, root, runId, setState } = input;
  // A re-pair without a page load reads the changes again (F65).
  const redemptions = useCodingAppSessionRedemptions();
  const seenRunIdRef = useRef<string | undefined>(undefined);
  useSupersedeOnClose(pendingRetry);
  useEffect(() => {
    // A runId change is a hard boundary: the stale-while-revalidate preservation only applies
    // within a single run, otherwise switching runs while the same file path is selected would
    // caption the previous run's diff, files and head as the new run's.
    const runIdChanged = seenRunIdRef.current !== runId;
    seenRunIdRef.current = runId;
    const retried = claimRetry(pendingRetry, {
      readable: runId !== undefined && !bindingPending && root !== null,
      waits: bindingPending && !runIdChanged && runId !== undefined,
    });
    if (runId === undefined) {
      setState(EMPTY_STATE);
      return undefined;
    }
    if (bindingPending) {
      const retrying = pendingRetry.current !== null;
      setState((current) => awaitingState(current, runIdChanged, retrying));
      return undefined;
    }
    if (root === null) {
      setState(unavailable("binding-lost"));
      return undefined;
    }
    let cancelled = false;
    setState((current) => awaitingState(current, runIdChanged, retried !== null));
    readSnapshot({ client, root, retried, setState, isCancelled: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [bindingPending, client, epoch, pendingRetry, redemptions, root, runId, setState]);
}

type DiffReadState = Pick<
  CodingWorkbenchChangesState,
  | "diff"
  | "diffStatus"
  | "diffTruncated"
  | "diffRefreshing"
  | "diffTimedOut"
  | "diffGitError"
  | "diffRetrying"
>;

function failedDiff(cause: unknown, gitError = false): DiffReadState {
  return {
    diff: null,
    diffStatus: "error",
    diffTruncated: false,
    diffRefreshing: false,
    diffTimedOut: isGitReadTimeout(cause),
    diffGitError: gitError,
    diffRetrying: false,
  };
}

function diffState(response: GitRepositoryDiffResponse): DiffReadState {
  if (!response.available) return failedDiff(response, response.reason === "git-error");
  const parsed = parseUnifiedDiff(response.diff, {
    sourceTruncated: response.truncated,
    lineTotals: response.lineTotals,
  });
  return {
    diff: parsed,
    diffStatus: parsed.files.length === 0 ? "empty" : "ready",
    diffTruncated: response.truncated || parsed.truncated,
    diffRefreshing: false,
    diffTimedOut: false,
    diffGitError: false,
    diffRetrying: false,
  };
}

// The previous diff stays while a newer one is read. A retry keeps its failure on screen until it is
// answered, so the control the person pressed keeps the keyboard focus.
function startDiffRead(
  current: CodingWorkbenchChangesState,
  retried: boolean,
): CodingWorkbenchChangesState {
  const reading = { ...current, diffRefreshing: true };
  if (retried) return { ...reading, diffRetrying: true };
  if (current.diff !== null || current.diffRetrying === true) return reading;
  return { ...reading, diffStatus: "loading" };
}

function useSelectedDiff(input: {
  readonly client: CodingWorkbenchChangesClient;
  readonly root: string | null;
  readonly epoch: number;
  readonly diffEpoch: number;
  readonly pendingRetry: PendingRetry;
  readonly state: CodingWorkbenchChangesState;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchChangesState>>;
}): void {
  const { client, diffEpoch, epoch, pendingRetry, root, setState, state } = input;
  const path = state.selectedPath;
  // A re-pair keeps the snapshot ready and the selection, so the selected diff reads again on the
  // redemption count itself (F65, PR #3452 review).
  const redemptions = useCodingAppSessionRedemptions();
  useEffect(() => {
    const retried = takeRetry(pendingRetry);
    if (state.status !== "ready" || root === null || path === null) {
      retried?.superseded();
      return undefined;
    }
    let cancelled = false;
    // Stale-while-revalidate: leave the previously rendered diff visible while a background
    // refresh fetches the new one. Only surface the loading placeholder when there is nothing
    // to fall back to (initial load or a fresh file selection); otherwise the diff pane would
    // unmount on every change signal, taking any focused control with it.
    setState((current) => startDiffRead(current, retried !== null));
    const read =
      retried === null
        ? client.getDiff(root, path)
        : client.getDiff(root, path, { correlationId: retried.correlationId });
    void read.then(
      (response) => {
        if (cancelled) {
          retried?.superseded();
          return;
        }
        settleGitReadRetry(retried, response);
        if (!response.available && !isFailedGitRead(response.reason))
          setState(unavailable("unavailable"));
        else setState((current) => ({ ...current, ...diffState(response) }));
      },
      (error: unknown) => {
        if (cancelled) {
          retried?.superseded();
          return;
        }
        retried?.failed(error);
        setState((current) => ({ ...current, ...failedDiff(error) }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, diffEpoch, epoch, path, pendingRetry, redemptions, root, setState, state.status]);
}

/** The minimal shape the run-root lock needs. Any hook whose input carries these fields —
 * `UseCodingWorkbenchChangesInput` and `UseCodingWorkbenchEditorBridgeInput` both do — can pass
 * itself straight through; extra fields are ignored structurally. */
export interface RunBoundRootInput {
  readonly runId: string | undefined;
  readonly root: string | null;
  /**
   * The run's own root, verified against the workspace the server bound the run to
   * (`useCodingWorkbenchRunWorkspace`): captured when Start was submitted, or adopted only from a
   * binding under the run's own workspace id. Null while that is unresolved, and the run-owned
   * surface stays unavailable then: the live root names whatever the person selected since, so it
   * is never armed from (#3381, #4698 review).
   */
  readonly runRoot: string | null;
}

/**
 * The root of the run that is using it, for that run's entire lifetime (workbench audit,
 * 2026-09-03 finding 2), even after the shell's active workspace moves elsewhere: the run's
 * authority is server-side and bound to the root it started in, so this follows the RUN, never the
 * singleton pointer. The run's own lock (`useCodingWorkbenchRunWorkspace`) owns that root; this
 * only scopes it to a current run.
 *
 * Use this where the run's own root is the correct target (the headless editor bridge serving the
 * run's `applyChangeset` calls). Where the answer must instead be "the live pointer no longer
 * names this run's workspace", use {@link useRunBoundRoot}, which adds that divergence check.
 */
export function useRunLockedRoot(input: RunBoundRootInput): string | null {
  return input.runId === undefined ? null : input.runRoot;
}

/**
 * {@link useRunLockedRoot} plus a divergence check: the run's locked root is reported only for as
 * long as the live `root` keeps naming it, and the moment the two diverge this returns `null` —
 * "binding lost" — instead of presenting another workspace's state as the run's.
 */
export function useRunBoundRoot(input: RunBoundRootInput): string | null {
  const locked = useRunLockedRoot(input);
  return locked === input.root ? locked : null;
}

function useChangeSignalRefresh(input: {
  readonly runId: string | undefined;
  readonly changeSignal: string | null;
  readonly refresh: () => void;
}): void {
  const { changeSignal, refresh, runId } = input;
  const seen = useRef({ runId, changeSignal });
  useEffect(() => {
    const sameRun = seen.current.runId === runId;
    const changed = seen.current.changeSignal !== changeSignal;
    seen.current = { runId, changeSignal };
    if (!sameRun || !changed || runId === undefined || changeSignal === null) return undefined;
    const timer = setTimeout(refresh, CHANGE_SIGNAL_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [changeSignal, refresh, runId]);
}

// #4103 F3: a Coding run edits the working tree without an event the other windows hear, so a Git
// window bound to the same repository kept showing the state from before the run. Every fresh read of
// the run's changes (each lands a new `files` array; selecting a file or loading its diff keeps it)
// tells the open windows the way an Editor save does, with `agent` provenance. It cannot compare
// contents: a second edit to a file that was already changed leaves the set alike, so a later read is
// announced even when the set did not move. A first read of a root without changes has nothing to tell.
// The event also names the canonical repository root the read resolved, so a Git window bound to the
// repository that contains a run's sub-folder root refreshes as well.
function useAgentChangeBroadcast(root: string | null, state: CodingWorkbenchChangesState): void {
  const announcedRootRef = useRef<string | null>(null);
  const files = state.status === "ready" ? state.files : null;
  const repositoryRoot = state.repositoryRoot;
  useEffect(() => {
    if (root === null || files === null) return;
    const firstReadOfRoot = announcedRootRef.current !== root;
    announcedRootRef.current = root;
    if (firstReadOfRoot && files.length === 0) return;
    notifyWorkspaceFileMutated(root, {
      provenance: "agent",
      ...(repositoryRoot === null ? {} : { repositoryRoot }),
    });
  }, [files, repositoryRoot, root]);
}

export function useCodingWorkbenchChanges(
  input: UseCodingWorkbenchChangesInput,
): UseCodingWorkbenchChangesResult {
  const client = input.client ?? DEFAULT_CLIENT;
  const root = useRunBoundRoot(input);
  const [state, setState] = useState<CodingWorkbenchChangesState>(EMPTY_STATE);
  const [epoch, setEpoch] = useState(0);
  const [diffEpoch, setDiffEpoch] = useState(0);
  const pendingRetry = useRef<GitReadRetryReport | null>(null);
  const pendingDiffRetry = useRef<GitReadRetryReport | null>(null);
  const refresh = useCallback((): void => setEpoch((value) => value + 1), []);
  const retry = useCallback((): void => {
    pendingRetry.current = beginGitReadRetry("status-read");
    refresh();
  }, [refresh]);
  const retryDiff = useCallback((): void => {
    pendingDiffRetry.current = beginGitReadRetry("diff-read");
    setDiffEpoch((value) => value + 1);
  }, []);
  const selectPath = useCallback((path: string): void => {
    setState((current) => {
      if (current.selectedPath === path) return current;
      if (!current.files.some((file) => file.path === path)) return current;
      return {
        ...current,
        selectedPath: path,
        diffStatus: "loading",
        diff: null,
        diffTimedOut: false,
        diffGitError: false,
        diffRetrying: false,
      };
    });
  }, []);
  useChangesSnapshot({ ...input, client, root, epoch, pendingRetry, setState });
  useSelectedDiff({
    client,
    root,
    epoch,
    diffEpoch,
    pendingRetry: pendingDiffRetry,
    state,
    setState,
  });
  useChangeSignalRefresh({ ...input, refresh });
  useAgentChangeBroadcast(root, state);
  return { ...state, retry, retryDiff, selectPath };
}
