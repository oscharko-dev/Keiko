"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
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
import { reportClientDiagnostic } from "./client-diagnostics";
import { correlationIdOf } from "./client-error-summary";
import { bffRequestErrorKind, isBrowserSessionRequired } from "./http";

const CHANGE_SIGNAL_DEBOUNCE_MS = 400;

export interface CodingWorkbenchChangesClient {
  readonly getStatus: (root: string) => Promise<GitRepositoryStatusResponse>;
  readonly getHistory: (root: string) => Promise<GitHistoryResponse>;
  readonly getDiff: (root: string, path: string) => Promise<GitRepositoryDiffResponse>;
}

const DEFAULT_CLIENT: CodingWorkbenchChangesClient = {
  getStatus: fetchGitStatus,
  getHistory: (root) => fetchGitHistory({ root, limit: 1, skip: 0 }),
  getDiff: (root, path) => fetchGitDiff({ root, path, scope: "all" }),
};

export type CodingWorkbenchChangesStatus =
  "idle" | "loading" | "ready" | "binding-lost" | "unavailable" | "error";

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
  readonly diff: DiffParseResult | null;
  readonly diffTruncated: boolean;
}

export interface UseCodingWorkbenchChangesInput {
  readonly root: string | null;
  readonly runId: string | undefined;
  readonly changeSignal: string | null;
  readonly bindingPending: boolean;
  /** See {@link RunBoundRootInput.submittedRoot}: the run's submission-time root, so a delayed
   * Start response cannot caption another workspace's changes as this run's. */
  readonly submittedRoot?: string | null | undefined;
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
): Promise<readonly [GitRepositoryStatusResponse, GitHistoryResponse | null]> {
  await codingAppSessionPairingSettled();
  return Promise.all([client.getStatus(root), loadHistory(client, root)]);
}

// Within one run a re-read keeps what the panel already settled on until the new read lands: the
// files and diff of a ready snapshot, or the explanation of an unavailable, failed or lost read.
// Resetting a settled explanation to loading unmounted the Changes disclosure and remounted it
// collapsed while the person was reading it (PR #4095).
function keepsSettledState(current: CodingWorkbenchChangesState, runIdChanged: boolean): boolean {
  return !runIdChanged && current.status !== "idle" && current.status !== "loading";
}

function useChangesSnapshot(input: {
  readonly client: CodingWorkbenchChangesClient;
  readonly root: string | null;
  readonly runId: string | undefined;
  readonly bindingPending: boolean;
  readonly epoch: number;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchChangesState>>;
}): void {
  const { bindingPending, client, epoch, root, runId, setState } = input;
  // A re-pair without a page load reads the changes again (F65).
  const redemptions = useCodingAppSessionRedemptions();
  const seenRunIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    // A runId change is a hard boundary: the stale-while-revalidate preservation only applies
    // within a single run, otherwise switching runs while the same file path is selected would
    // caption the previous run's diff, files and head as the new run's.
    const runIdChanged = seenRunIdRef.current !== runId;
    seenRunIdRef.current = runId;
    if (runId === undefined) {
      setState(EMPTY_STATE);
      return undefined;
    }
    if (bindingPending) {
      setState((current) =>
        keepsSettledState(current, runIdChanged) ? current : unavailable("loading"),
      );
      return undefined;
    }
    if (root === null) {
      setState(unavailable("binding-lost"));
      return undefined;
    }
    let cancelled = false;
    setState((current) =>
      keepsSettledState(current, runIdChanged)
        ? current
        : { ...unavailable("loading"), selectedPath: runIdChanged ? null : current.selectedPath },
    );
    void loadChanges(client, root).then(
      ([status, history]) => {
        if (cancelled) return;
        if (!status.available) setState(unavailable("unavailable"));
        else setState((current) => readyState(current, status, history));
      },
      (error: unknown) => {
        if (cancelled) return;
        // #4673: the BFF refuses an unpaired window's read before Git runs. That is the same
        // content-free "unavailable" a paired-session check used to answer, not a transport fault.
        setState(unavailable(isBrowserSessionRequired(error) ? "unavailable" : "error"));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bindingPending, client, epoch, redemptions, root, runId, setState]);
}

function diffState(
  response: GitRepositoryDiffResponse,
): Pick<CodingWorkbenchChangesState, "diff" | "diffStatus" | "diffTruncated"> {
  if (!response.available) return { diff: null, diffStatus: "error", diffTruncated: false };
  const parsed = parseUnifiedDiff(response.diff);
  return {
    diff: parsed,
    diffStatus: parsed.files.length === 0 ? "empty" : "ready",
    diffTruncated: response.truncated || parsed.truncated,
  };
}

function useSelectedDiff(input: {
  readonly client: CodingWorkbenchChangesClient;
  readonly root: string | null;
  readonly epoch: number;
  readonly diffEpoch: number;
  readonly state: CodingWorkbenchChangesState;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchChangesState>>;
}): void {
  const { client, diffEpoch, epoch, root, setState, state } = input;
  const path = state.selectedPath;
  // A re-pair keeps the snapshot ready and the selection, so the selected diff reads again on the
  // redemption count itself (F65, PR #3452 review).
  const redemptions = useCodingAppSessionRedemptions();
  useEffect(() => {
    if (state.status !== "ready" || root === null || path === null) return undefined;
    let cancelled = false;
    // Stale-while-revalidate: leave the previously rendered diff visible while a background
    // refresh fetches the new one. Only surface the loading placeholder when there is nothing
    // to fall back to (initial load or a fresh file selection); otherwise the diff pane would
    // unmount on every change signal, taking any focused control with it.
    setState((current) =>
      current.diff === null && current.diffStatus !== "loading"
        ? { ...current, diffStatus: "loading" }
        : current,
    );
    void client.getDiff(root, path).then(
      (response) => {
        if (cancelled) return;
        if (!response.available) setState(unavailable("unavailable"));
        else setState((current) => ({ ...current, ...diffState(response) }));
      },
      () => {
        if (!cancelled) {
          setState((current) => ({ ...current, diffStatus: "error", diff: null }));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, diffEpoch, epoch, path, redemptions, root, setState, state.status]);
}

/** The minimal shape the run-root lock needs. Any hook whose input carries these fields —
 * `UseCodingWorkbenchChangesInput` and `UseCodingWorkbenchEditorBridgeInput` both do — can pass
 * itself straight through; extra fields are ignored structurally. */
export interface RunBoundRootInput {
  readonly runId: string | undefined;
  readonly root: string | null;
  readonly bindingPending: boolean;
  /**
   * The root the run was SUBMITTED against, captured when Start was issued rather than when its
   * response landed (`useCodingWorkbenchRunWorkspace`). The server binds a new run to the active
   * pointer synchronously and only then awaits runtime startup, so by the time the response
   * carries a `runId` the operator may already have moved that pointer: locking onto the live root
   * at that moment captures the WRONG workspace for the run's whole lifetime (#3381 review).
   * Optional — a caller with no submission capture keeps the previous behaviour and locks onto the
   * live root at the first render that carries the run id.
   */
  readonly submittedRoot?: string | null | undefined;
}

/**
 * Locks a workspace root to the run that is using it, for that run's entire lifetime (workbench
 * audit, 2026-09-03 finding 2), and keeps reporting it even after the shell's active
 * workspace/repository moves elsewhere — an ordinary, reachable UI action nothing warns the
 * operator not to take. The run's authority is server-side and bound to the root it started in, so
 * the lock follows the RUN, never the singleton pointer: it never re-binds to the new root while
 * the same `runId` is current, and a new `runId` re-arms it from scratch.
 *
 * Use this where the run's own root is the correct target (the headless editor bridge serving the
 * run's `applyChangeset` calls). Where the answer must instead be "the live pointer no longer
 * names this run's workspace", use {@link useRunBoundRoot}, which adds that divergence check.
 */
export function useRunLockedRoot(input: RunBoundRootInput): string | null {
  const bound = useRef<{ readonly runId: string; readonly root: string | null } | null>(null);
  if (input.runId === undefined) {
    bound.current = null;
    return null;
  }
  if (bound.current?.runId !== input.runId) {
    bound.current = { runId: input.runId, root: armedRoot(input) };
  } else if (bound.current.root === null && !input.bindingPending && input.root !== null) {
    bound.current = { runId: input.runId, root: input.root };
  }
  return bound.current.root;
}

/** The root the lock arms with for a newly seen run: its submission-time root when the caller
 * captured one, else the live root once the binding has settled. */
function armedRoot(input: RunBoundRootInput): string | null {
  const submitted = input.submittedRoot ?? null;
  if (submitted !== null) return submitted;
  return input.bindingPending ? null : input.root;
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
  const retry = useCallback((): void => setEpoch((value) => value + 1), []);
  const retryDiff = useCallback((): void => setDiffEpoch((value) => value + 1), []);
  const selectPath = useCallback((path: string): void => {
    setState((current) => {
      if (current.selectedPath === path) return current;
      if (!current.files.some((file) => file.path === path)) return current;
      return { ...current, selectedPath: path, diffStatus: "loading", diff: null };
    });
  }, []);
  useChangesSnapshot({ ...input, client, root, epoch, setState });
  useSelectedDiff({ client, root, epoch, diffEpoch, state, setState });
  useChangeSignalRefresh({ ...input, refresh: retry });
  useAgentChangeBroadcast(root, state);
  return { ...state, retry, retryDiff, selectPath };
}
