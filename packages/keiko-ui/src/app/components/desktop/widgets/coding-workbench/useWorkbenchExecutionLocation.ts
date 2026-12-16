"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { ClientCodingWorkbenchActivationTrigger } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportCodingWorkbenchActivationRequested } from "@/lib/coding-workbench-interaction";
import { ApiError, fetchGitStatus, fetchProjects } from "@/lib/api";
import { selectFolderWorkspace, selectLocalCheckout } from "@/lib/task-workspace-api";
import { bindVerifiedTaskWorkspace } from "@/lib/verified-task-workspace-binding";
import { PRIMARY_WORKBENCH_SLOT, useWorkbenchSlot } from "@/lib/workbench-slot";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";
import { secureRandomId } from "@/lib/secure-random";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import { codingWorkbenchSetupTaskId } from "./CodingWorkbenchSetup";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";
import { locallyAvailable } from "./codingWorkbenchRepositoryAvailability";

const OPERATOR = "studio-operator";

export function activeExecutionLocation(
  instance: WorkspaceInstance | null,
  root: string | null,
  selected: WorkbenchExecutionLocation | undefined,
  offered?: readonly WorkbenchExecutionLocation[],
): WorkbenchExecutionLocation {
  return offeredExecutionLocation(preferredExecutionLocation(instance, root, selected), offered);
}

function preferredExecutionLocation(
  instance: WorkspaceInstance | null,
  root: string | null,
  selected: WorkbenchExecutionLocation | undefined,
): WorkbenchExecutionLocation {
  if (selected !== undefined) return selected;
  if (instance?.repositoryRoot === root)
    return instance.executionLocation === "local" ? "local" : "worktree";
  return "local";
}

/**
 * #4068: the location a runtime can confine wins over any preference. Behind the Windows broker the
 * runtime confines only a Keiko-managed worktree, so a saved or default `local` becomes `worktree`
 * rather than binding a checkout the server would refuse. Absent, every location is offered.
 */
function offeredExecutionLocation(
  location: WorkbenchExecutionLocation,
  offered: readonly WorkbenchExecutionLocation[] | undefined,
): WorkbenchExecutionLocation {
  if (offered === undefined || offered.includes(location)) return location;
  return offered[0] ?? location;
}

function bindingReady(
  instance: WorkspaceInstance | null,
  root: string | null,
  branch: string | undefined,
  location: WorkbenchExecutionLocation,
  folderMode: boolean,
): boolean {
  if (instance === null || root === null || instance.repositoryRoot !== root) return false;
  // An ordinary folder is bound in place as a folder workspace, and only as one (owner decision
  // 2026-10-30); a repository is never ready through a folder binding.
  if (folderMode) return instance.workspaceKind === "folder";
  if (instance.workspaceKind === "folder") return false;
  return location === "local" ? checkoutReady(instance, branch) : worktreeReady(instance, branch);
}

function checkoutReady(instance: WorkspaceInstance, branch: string | undefined): boolean {
  return (
    instance.executionLocation === "local" &&
    (branch === undefined || instance.taskBranch === branch)
  );
}

function worktreeReady(instance: WorkspaceInstance, branch: string | undefined): boolean {
  return (
    instance.executionLocation !== "local" &&
    (branch === undefined || instance.baseBranch === branch)
  );
}

async function targetBranch(
  root: string,
  selected: string | undefined,
  correlationId: string,
): Promise<string> {
  if (selected !== undefined) return selected;
  const status = await fetchGitStatus(root, { correlationId });
  if (!status.available || status.branch === undefined || status.detached) {
    throw new Error("CHECKOUT_BRANCH_UNAVAILABLE");
  }
  return status.branch;
}

async function bindWorktree(
  root: string,
  branch: string,
  correlationId: string,
  workbenchSlot: number | undefined,
): Promise<void> {
  const taskId = codingWorkbenchSetupTaskId(branch);
  const input = {
    root,
    baseBranch: branch,
    taskId,
    requestedBy: OPERATOR,
    correlationId,
    workbenchSlot,
  };
  let result = await bindVerifiedTaskWorkspace(input);
  if (!result.ok && result.stage === "provision" && result.code === "BRANCH_CONFLICT") {
    result = await bindVerifiedTaskWorkspace({
      ...input,
      taskId: `${taskId.slice(0, 80)}-${secureRandomId("task").slice(0, 8)}`,
    });
  }
  if (result.ok) return;
  // The server's own refusal keeps its code: a running or unconfirmed-recovery run is a different
  // cause from a workspace lock another actor holds, and each has its own way out.
  if (result.code === "RUN_ACTIVE")
    throw new ApiError("RUN_ACTIVE", "A coding run is still active.", 409);
  throw new Error(`WORKTREE_BIND_${result.stage}`);
}

export type WorkbenchLocationSelection =
  | { readonly kind: "repository"; readonly root: string }
  | { readonly kind: "branch"; readonly root: string | null; readonly branch: string }
  | {
      readonly kind: "location";
      readonly root: string | null;
      readonly location: WorkbenchExecutionLocation;
    };

export interface WorkbenchExecutionLocationState {
  readonly ready: boolean;
  readonly pending: boolean;
  readonly error: boolean;
  /**
   * The checkout failed because the server refused the folder as an access decision (the closed
   * `DENIED` reason), not because of a branch or a failed bind. The cause is known, so the notice
   * does not guess another one (#4371).
   */
  readonly denied: boolean;
  /**
   * The cause the server named for a failed checkout, when its closed code has exactly one plain
   * explanation; absent for every other failure, which keeps the generic sentence (#4404).
   */
  readonly reason?: LocationFailureReason;
  /**
   * The selected folder has no workspace connection (a repository cloned again at the same path):
   * the repository catalog reads again whenever this flips, so its notice follows (#4491).
   */
  readonly unbound: boolean;
  readonly requestSelection: (target: WorkbenchLocationSelection) => void;
  readonly retrySelection: () => void;
  readonly retry: () => void;
}

/**
 * A failed checkout whose cause tells the person what to do: a closed server code, or a folder that
 * still has no workspace after the bind (a repository cloned again at the same path).
 */
export type LocationFailureReason = "unregistered" | "git-unreadable" | "unbound" | "run-active";

const LOCATION_FAILURE_REASONS: Readonly<Record<string, LocationFailureReason>> = {
  // The folder is no longer among the registered folders under its real path.
  MISSING_REPOSITORY: "unregistered",
  // Git could not be run for the checkout, or did not report the selected folder as the
  // repository's top folder: the two answers the server gives under this code.
  REPOSITORY_UNREACHABLE: "git-unreadable",
  // A coding run holds the runtime slot, or an interrupted run still waits for its recovery to be
  // confirmed: the server refuses every checkout selection, whichever repository is chosen.
  RUN_ACTIVE: "run-active",
};

function locationFailureReason(error: unknown): LocationFailureReason | undefined {
  return error instanceof ApiError ? LOCATION_FAILURE_REASONS[error.code] : undefined;
}

interface LocationInput {
  readonly root: string | null;
  readonly branch: string | undefined;
  readonly location: WorkbenchExecutionLocation;
  /** The root is an ordinary folder (not a Git repository): bound in place, without a branch. */
  readonly folderMode: boolean;
  readonly activeInstance: WorkspaceInstance | null;
  readonly branchLoading: boolean;
  readonly branchError: boolean;
  /** The branch read was refused as an access decision. */
  readonly branchDenied: boolean;
  readonly workspaceLoading: boolean;
  readonly workspaceError: boolean;
  readonly workspaceHold?: RestoredWorkspaceRunHold | undefined;
  readonly selectionIntent?: WorkspaceSelectionIntent | undefined;
  readonly runIsActive: boolean;
  /**
   * The runtime has not yet said which work locations it can confine (#4068). Until it does, no
   * location is known to be safe: nothing is bound and the selection stays pending.
   */
  readonly locationsPending?: boolean | undefined;
  /** Where the window took its repository from; only names an automatic activation's trigger. */
  readonly activationTrigger?: ClientCodingWorkbenchActivationTrigger | undefined;
  /** The Workbench this window owns: every binding request moves only that slot's pointer. */
  readonly workbenchSlot?: number | undefined;
  readonly refresh: () => Promise<boolean>;
}

interface WorkspaceSelectionScope {
  readonly workbenchSlot: number;
  readonly redemptions: number;
  readonly workspaceId: string | undefined;
}

type WorkspaceSelectionTarget =
  | WorkbenchLocationSelection
  | {
      readonly kind: "retry";
      readonly root: string | null;
      readonly key: string;
    };

interface WorkspaceSelectionIntent {
  readonly owner: WorkspaceSelectionScope;
  readonly target: WorkspaceSelectionTarget;
  readonly previousKey: string;
}

function locationSelectionKey(input: LocationInput): string {
  return [input.root ?? "", input.branch ?? "", input.location, String(input.folderMode)].join(
    "\0",
  );
}

function matchesWorkspaceSelection(
  target: WorkspaceSelectionTarget,
  current: LocationInput,
): boolean {
  if (target.root !== current.root) return false;
  switch (target.kind) {
    case "repository":
      return true;
    case "branch":
      return target.branch === current.branch;
    case "location":
      return target.location === current.location;
    case "retry":
      return target.key === locationSelectionKey(current);
  }
}

function useWorkspaceSelectionIntent(
  input: LocationInput,
  workbenchSlot: number,
): {
  readonly selectionIntent: WorkspaceSelectionIntent | undefined;
  readonly requestSelection: (target: WorkbenchLocationSelection) => void;
  readonly requestRetry: (failedIntent: WorkspaceSelectionIntent | undefined) => boolean;
  readonly settled: (intent: WorkspaceSelectionIntent) => void;
} {
  const redemptions = useCodingAppSessionRedemptions();
  const workspaceId = input.activeInstance?.workspaceId;
  const owner = useMemo(
    (): WorkspaceSelectionScope => ({ workbenchSlot, redemptions, workspaceId }),
    [workbenchSlot, redemptions, workspaceId],
  );
  const currentOwner = useRef<WorkspaceSelectionScope | null>(null);
  const [intent, setIntent] = useState<WorkspaceSelectionIntent | undefined>(undefined);
  const key = locationSelectionKey(input);
  const matched = intent !== undefined && matchesWorkspaceSelection(intent.target, input);
  useLayoutEffect(() => {
    currentOwner.current = owner;
    return (): void => {
      currentOwner.current = null;
    };
  }, [owner]);
  useLayoutEffect(() => {
    if (
      intent !== undefined &&
      (intent.owner !== owner || (!matched && intent.previousKey !== key))
    )
      setIntent(undefined);
  }, [intent, key, matched, owner]);

  const settled = useCallback((finished: WorkspaceSelectionIntent): void => {
    setIntent((current) => (current === finished ? undefined : current));
  }, []);
  return {
    selectionIntent: matched && intent.owner === owner ? intent : undefined,
    requestSelection: (target): void => {
      if (currentOwner.current === owner && !matchesWorkspaceSelection(target, input))
        setIntent({ owner, target, previousKey: key });
    },
    requestRetry: (failedIntent): boolean => {
      if (currentOwner.current !== owner || failedIntent?.owner !== owner) return false;
      setIntent({ owner, target: { kind: "retry", root: input.root, key }, previousKey: key });
      return true;
    },
    settled,
  };
}

function useStableLocationInput(input: LocationInput): LocationInput {
  const fields = useStableLocationFields(input);
  const { workbenchSlot, workspaceHold, selectionIntent } = input;
  return useMemo(
    () => ({ ...fields, workbenchSlot, workspaceHold, selectionIntent }),
    [fields, selectionIntent, workbenchSlot, workspaceHold],
  );
}

function useStableLocationFields(input: LocationInput): LocationInput {
  const {
    root,
    branch,
    location,
    folderMode,
    activeInstance,
    branchLoading,
    branchError,
    branchDenied,
    workspaceLoading,
    workspaceError,
    runIsActive,
    locationsPending,
    refresh,
  } = input;
  return useMemo(
    () => ({
      root,
      branch,
      location,
      folderMode,
      activeInstance,
      branchLoading,
      branchError,
      branchDenied,
      workspaceLoading,
      workspaceError,
      runIsActive,
      locationsPending,
      refresh,
    }),
    [
      root,
      branch,
      location,
      folderMode,
      activeInstance,
      branchLoading,
      branchError,
      branchDenied,
      workspaceLoading,
      workspaceError,
      runIsActive,
      locationsPending,
      refresh,
    ],
  );
}

function selectionChanged(previous: LocationInput, current: LocationInput): boolean {
  return (
    current.root !== previous.root ||
    current.branch !== previous.branch ||
    current.location !== previous.location ||
    current.folderMode !== previous.folderMode
  );
}

function selectionCanBind(input: LocationInput): boolean {
  return (
    input.locationsPending !== true &&
    !input.branchLoading &&
    !input.branchError &&
    !input.workspaceLoading &&
    !input.workspaceError &&
    !input.runIsActive &&
    input.root !== null &&
    (input.workspaceHold === undefined || input.selectionIntent !== undefined) &&
    !bindingReady(input.activeInstance, input.root, input.branch, input.location, input.folderMode)
  );
}

function selectionNeedsBinding(previous: LocationInput, current: LocationInput): boolean {
  return (
    !selectionChanged(previous, current) &&
    previous.selectionIntent === current.selectionIntent &&
    selectionCanBind(current)
  );
}

function reportBindingFailure(error: unknown, attemptCorrelationId: string): void {
  const correlationId = correlationIdOf(error) ?? attemptCorrelationId;
  reportClientDiagnostic("[keiko] coding workbench checkout selection failed", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId,
  });
}

interface BindingFailure {
  readonly key: string;
  readonly reason: LocationFailureReason | undefined;
  readonly intent: WorkspaceSelectionIntent | undefined;
}

interface BindingAttemptProgress {
  readonly handled: {
    readonly key: string;
    readonly intent?: WorkspaceSelectionIntent | undefined;
  } | null;
  readonly failure: BindingFailure | null;
  readonly pending: boolean;
}

const IDLE_BINDING_ATTEMPT: BindingAttemptProgress = {
  handled: null,
  failure: null,
  pending: false,
};

interface BindingAttempt {
  readonly input: LocationInput;
  readonly key: string;
  readonly latest: RefObject<LocationInput>;
  readonly inFlight: RefObject<boolean>;
  readonly setAttempt: Dispatch<SetStateAction<BindingAttemptProgress>>;
  readonly settleIntent: (intent: WorkspaceSelectionIntent) => void;
  /** Where the window took its repository from: the closed trigger of the activation it requests. */
  readonly activationTrigger: ClientCodingWorkbenchActivationTrigger | undefined;
}

async function bindSelectedWorkspace(
  input: LocationInput,
  root: string,
  branch: string,
  correlationId: string,
): Promise<void> {
  const { workbenchSlot } = input;
  if (input.folderMode) {
    await selectFolderWorkspace({ root, requestedBy: OPERATOR, correlationId, workbenchSlot });
  } else if (input.location === "local") {
    await selectLocalCheckout({
      root,
      branch,
      requestedBy: OPERATOR,
      correlationId,
      workbenchSlot,
    });
  } else {
    await bindWorktree(root, branch, correlationId, workbenchSlot);
  }
}

async function runBindingAttempt(attempt: BindingAttempt): Promise<void> {
  const { input, key, latest, inFlight, setAttempt } = attempt;
  if (input.root === null) return;
  const correlationId = newClientCorrelationId();
  let failure: BindingFailure | null | undefined;
  let dispatchedIntent: WorkspaceSelectionIntent | undefined;
  try {
    // A folder has no branch to resolve: it is bound in place as it is.
    const branch = input.folderMode
      ? ""
      : await targetBranch(input.root, input.branch, correlationId);
    if (!selectionNeedsBinding(input, latest.current)) {
      reportClientDiagnostic("[keiko] coding workbench checkout selection superseded", {
        correlationId,
        gitClientOperation: { operation: "checkout-selection", outcome: "discarded-succeeded" },
      });
      return;
    }
    reportCodingWorkbenchActivationRequested(
      input.selectionIntent === undefined ? attempt.activationTrigger : "window-selection",
      correlationId,
    );
    dispatchedIntent = input.selectionIntent;
    await bindSelectedWorkspace(input, input.root, branch, correlationId);
    // A failed read of an applied selection requires a new read rather than another write.
    dispatchedIntent = undefined;
    if (!(await input.refresh())) throw new Error("WORKSPACE_REFRESH_UNAVAILABLE");
    failure = null;
  } catch (error) {
    reportBindingFailure(error, correlationId);
    failure = { key, reason: locationFailureReason(error), intent: dispatchedIntent };
  } finally {
    inFlight.current = false;
    if (input.selectionIntent !== undefined) attempt.settleIntent(input.selectionIntent);
    setAttempt((previous) => ({
      ...previous,
      failure: failure === undefined ? previous.failure : failure,
      pending: false,
    }));
  }
}

interface BindingAttemptState {
  readonly pending: boolean;
  readonly failure: BindingFailure | null;
  readonly handledKey: string | null;
  readonly retry: () => void;
}

function selectionStillNeedsAttempt(
  attempt: BindingAttemptProgress,
  input: LocationInput,
  key: string,
): boolean {
  const { handled, failure } = attempt;
  const intent = input.selectionIntent;
  const alreadyHandled =
    handled?.key === key && (intent === undefined || intent === handled.intent);
  return !alreadyHandled && failure?.key !== key && selectionCanBind(input);
}

function useBindingAttempt(
  input: LocationInput,
  ready: boolean,
  key: string,
  settleIntent: BindingAttempt["settleIntent"],
): BindingAttemptState {
  const stableInput = useStableLocationInput(input);
  const [attempt, setAttempt] = useState(IDLE_BINDING_ATTEMPT);
  const inFlight = useRef(false);
  const latest = useRef(stableInput);
  useLayoutEffect(() => {
    latest.current = stableInput;
  }, [stableInput]);
  const { refresh, workspaceError, branchError, activationTrigger } = input;
  useEffect(() => {
    if (ready) {
      setAttempt((previous) =>
        previous.handled?.key === key ? previous : { ...previous, handled: { key } },
      );
      return;
    }
    if (inFlight.current || !selectionStillNeedsAttempt(attempt, stableInput, key)) return;
    inFlight.current = true;
    setAttempt({
      ...attempt,
      handled: { key, intent: stableInput.selectionIntent },
      pending: true,
    });
    void runBindingAttempt({
      input: stableInput,
      key,
      latest,
      inFlight,
      setAttempt,
      settleIntent,
      activationTrigger,
    });
  }, [attempt, stableInput, key, ready, settleIntent, activationTrigger]);
  const retry = useCallback((): void => {
    setAttempt((previous) => ({ ...previous, handled: null, failure: null }));
    if (workspaceError || branchError) void refresh();
  }, [refresh, workspaceError, branchError]);
  return {
    pending: attempt.pending,
    failure: attempt.failure,
    handledKey: attempt.handled?.key ?? null,
    retry,
  };
}

function bindingError(
  input: LocationInput,
  ready: boolean,
  pending: boolean,
  key: string,
  attempt: BindingAttemptState,
): boolean {
  return (
    attempt.failure?.key === key ||
    input.workspaceError ||
    (!ready &&
      !pending &&
      input.workspaceHold === undefined &&
      (input.branchError || attempt.handledKey === key))
  );
}

/**
 * The named cause of THIS selection's failed attempt; a reason of an earlier selection is not. The
 * server's own code comes first; a folder still without a workspace is the cause otherwise, never a
 * guessed branch problem (#4491).
 */
function failureReason(
  attempt: BindingAttemptState,
  key: string,
  error: boolean,
  unbound: boolean,
): { readonly reason?: LocationFailureReason } {
  const named = attempt.failure?.key === key ? attempt.failure.reason : undefined;
  const reason = named ?? (error && unbound ? "unbound" : undefined);
  return reason === undefined ? {} : { reason };
}

/** A failure is a refusal only when the server named the folder's branch read as one. */
function bindingDenied(error: boolean, input: LocationInput): boolean {
  return error && input.branchDenied;
}

/**
 * Whether the registered folder lost its workspace while the held binding still names it. Read on
 * every selection and whenever the window regains focus; a failed read changes nothing, so the
 * binding the person already has keeps working.
 */
function useUnboundSelection(root: string | null): {
  readonly unbound: boolean;
  readonly recheck: () => Promise<void>;
} {
  // The answer names the root it was read for, so a switch never carries another folder's state.
  const [state, setState] = useState<{ readonly root: string; readonly unbound: boolean } | null>(
    null,
  );
  const selected = useRef(root);
  const latestRead = useRef(0);
  useLayoutEffect(() => {
    selected.current = root;
  }, [root]);
  const recheck = useCallback(async (): Promise<void> => {
    const at = selected.current;
    if (at === null) return;
    latestRead.current += 1;
    const read = latestRead.current;
    try {
      const { projects } = await fetchProjects();
      // Only the newest read for the still-selected root may answer; an older one is stale.
      if (read !== latestRead.current || selected.current !== at) return;
      const project = projects.find((entry) => entry.path === at);
      setState({ root: at, unbound: project !== undefined && !locallyAvailable(project) });
    } catch (error) {
      reportClientDiagnostic("[keiko] coding workbench repository availability read failed", {
        kind: "other",
        errorKind: bffRequestErrorKind(error),
        correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
      });
    }
  }, []);
  useEffect(() => {
    void recheck();
    const onFocus = (): void => void recheck();
    window.addEventListener("focus", onFocus);
    return (): void => {
      window.removeEventListener("focus", onFocus);
    };
  }, [root, recheck]);
  return { unbound: state !== null && state.root === root && state.unbound, recheck };
}

function selectionReady(input: LocationInput): boolean {
  return (
    input.locationsPending !== true &&
    !input.workspaceLoading &&
    !input.workspaceError &&
    input.workspaceHold === undefined &&
    bindingReady(input.activeInstance, input.root, input.branch, input.location, input.folderMode)
  );
}

function locationRetries(
  input: LocationInput,
  requestRetry: (failedIntent: WorkspaceSelectionIntent | undefined) => boolean,
  attempt: BindingAttemptState,
  key: string,
  recheck: () => Promise<void>,
): Pick<WorkbenchExecutionLocationState, "retrySelection" | "retry"> {
  const retry = (): void => {
    void recheck();
    attempt.retry();
  };
  return {
    retrySelection: (): void => {
      const failedIntent = attempt.failure?.key === key ? attempt.failure.intent : undefined;
      if (input.workspaceHold !== undefined && !requestRetry(failedIntent)) {
        void input.refresh();
        return;
      }
      retry();
    },
    retry: (): void => {
      if (input.workspaceHold === undefined) retry();
    },
  };
}

export function useWorkbenchExecutionLocation(
  rawInput: LocationInput,
): WorkbenchExecutionLocationState {
  const { unbound, recheck } = useUnboundSelection(rawInput.root);
  const { refresh: refreshWorkspace } = rawInput;
  // A bind is confirmed by the folder's own availability, read before the attempt settles, so a
  // successful bind never shows the stale selection's error in between.
  const refresh = useCallback(async (): Promise<boolean> => {
    const refreshed = await refreshWorkspace();
    await recheck();
    return refreshed;
  }, [refreshWorkspace, recheck]);
  // A held binding the folder no longer backs is stale: it counts as no binding at all.
  // The primary Workbench sends its requests exactly as before: no slot named.
  const slot = useWorkbenchSlot();
  const workbenchSlot = slot === PRIMARY_WORKBENCH_SLOT ? undefined : slot;
  const choice = useWorkspaceSelectionIntent(rawInput, slot);
  const input = {
    ...rawInput,
    selectionIntent: choice.selectionIntent,
    activeInstance: unbound ? null : rawInput.activeInstance,
    workbenchSlot,
    refresh,
  };
  const key = locationSelectionKey(input) + "\0" + String(unbound);
  const ready = selectionReady(input);
  const attempt = useBindingAttempt(input, ready, key, choice.settled);
  const pending =
    attempt.pending ||
    input.locationsPending === true ||
    input.workspaceLoading ||
    (!ready && input.branchLoading);
  const error = bindingError(input, ready, pending, key, attempt);
  return {
    ready,
    pending,
    error,
    denied: bindingDenied(error, input),
    ...failureReason(attempt, key, error, unbound),
    unbound,
    requestSelection: choice.requestSelection,
    ...locationRetries(input, choice.requestRetry, attempt, key, recheck),
  };
}
