"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import {
  FOLDER_IS_REPOSITORY,
  PLACE_CHOICE_REQUIRED,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import type { ClientCodingWorkbenchActivationTrigger } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  reportCodingWorkbenchActivationRequested,
  reportCodingWorkbenchInteraction,
} from "@/lib/coding-workbench-interaction";
import { ApiError, fetchGitStatus, fetchProjects } from "@/lib/api";
import { selectLocalCheckout } from "@/lib/task-workspace-api";
import {
  VERIFIED_TASK_WORKSPACE_BIND_RETIRED,
  bindVerifiedTaskWorkspace,
  selectFolderWorkspace,
} from "@/lib/verified-task-workspace-binding";
import { PRIMARY_WORKBENCH_SLOT, useWorkbenchSlot } from "@/lib/workbench-slot";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";
import { secureRandomId } from "@/lib/secure-random";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import {
  reconcileSlotAfterRetiredWorkspaceWrite,
  reconcileSlotFolderSelection,
} from "../../hooks/useActiveWorkspaceState";
import { codingWorkbenchSetupTaskId } from "./CodingWorkbenchSetup";
import type { GitRefusal } from "../../hooks/useRepositoryBranchState";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";
import { locallyAvailable } from "./codingWorkbenchRepositoryAvailability";
import {
  UNKNOWN_WORK_PLACES,
  asksForPlace,
  workPlacesAfter,
  type StartPlaceQuestion,
  type WorkPlaceRecord,
} from "./workbenchWorkPlace";

const OPERATOR = "studio-operator";

/**
 * Records where the window works, as soon as its workspace says so. Another repository or no active
 * workspace changes nothing about it: coming back must not open the person's own folder. An older
 * Keiko could move its window to Local unasked, so without a complete record only the person's
 * choice makes Local a record. A choice the workspace does not follow yet is not overwritten by it.
 */
export function useRecordedWorkPlace(
  instance: WorkspaceInstance | null,
  shownRoot: string | null,
  selected: WorkbenchExecutionLocation | undefined,
  saved: WorkPlaceRecord | undefined,
  onRecord: ((record: WorkPlaceRecord) => void) | undefined,
): void {
  const record = saved ?? UNKNOWN_WORK_PLACES;
  // A workspace of a repository this window does not show is another window's.
  const root = instance?.repositoryRoot === shownRoot ? instance?.repositoryRoot : undefined;
  const place = instance?.executionLocation === "local" ? "local" : "worktree";
  const known = JSON.stringify(record);
  const remember = useEffectEvent((): void => {
    if (root === undefined || (selected ?? place) !== place) return;
    // An older window only repeats what the person answered here before.
    if (place === "local" && !record.complete && !record.localRoots.includes(root)) return;
    const next = workPlacesAfter(record, root, place);
    if (next !== record) onRecord?.(next);
  });
  useEffect(() => {
    remember();
  }, [root, place, known]);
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

// A refused final activation leaves the already-provisioned tree and verification in place.
class WorktreeActivationRefused extends ApiError {
  public constructor() {
    super("RUN_ACTIVE", "A coding run is still active.", 409);
  }
}

type CheckoutWriteResult =
  "applied" | "retired-before-write" | "retired-after-write" | "folder-not-confirmed";

function furtherTaskId(taskId: string): string {
  return `${taskId.slice(0, 80)}-${secureRandomId("task").slice(0, 8)}`;
}

async function bindWorktree(
  root: string,
  branch: string,
  correlationId: string,
  workbenchSlot: number | undefined,
  isCurrent: () => boolean,
  fresh: boolean,
): Promise<CheckoutWriteResult> {
  const taskId = codingWorkbenchSetupTaskId(branch, workbenchSlot);
  const input = {
    root,
    baseBranch: branch,
    // The branch's own task id names the worktree that is gone; a new one never touches it.
    taskId: fresh ? furtherTaskId(taskId) : taskId,
    requestedBy: OPERATOR,
    correlationId,
    workbenchSlot,
    isCurrent,
  };
  let result = await bindVerifiedTaskWorkspace(input);
  if (!result.ok && result.stage === "provision" && result.code === "BRANCH_CONFLICT") {
    result = await bindVerifiedTaskWorkspace({ ...input, taskId: furtherTaskId(taskId) });
  }
  if (result.ok) return "applied";
  if (result.code === VERIFIED_TASK_WORKSPACE_BIND_RETIRED)
    return result.stage === "provision" ? "retired-before-write" : "retired-after-write";
  // The server's own refusal keeps its code: a running or unconfirmed-recovery run is a different
  // cause from a workspace lock another actor holds, and each has its own way out.
  if (result.code === "RUN_ACTIVE") {
    if (result.stage === "activate") throw new WorktreeActivationRefused();
    throw new ApiError("RUN_ACTIVE", "A coding run is still active.", 409);
  }
  throw new Error(`WORKTREE_BIND_${result.stage}`);
}

type WorkbenchLocationSelection =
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
  /** The person has not chosen yet where the next run works. Nothing is bound until they do (#4931). */
  readonly question: StartPlaceQuestion | undefined;
  /** No place is chosen, whether or not the question can be shown right now. */
  readonly placeOpen: boolean;
  /** Git is not installed: a folder may be a repository that nobody can read. */
  readonly gitMissing: boolean;
  readonly requestSelection: (target: WorkbenchLocationSelection) => void;
  /** Answers the question with a new worktree. */
  readonly requestFreshWorktree: () => void;
  readonly retrySelection: () => void;
  readonly retry: () => void;
}

/**
 * A failed checkout whose cause tells the person what to do: a closed server code, or a folder that
 * still has no workspace after the bind (a repository cloned again at the same path).
 */
export type LocationFailureReason = "unregistered" | "unbound" | "run-active" | GitRefusal;

const LOCATION_FAILURE_REASONS: Readonly<Record<string, LocationFailureReason>> = {
  // The folder is no longer among the registered folders under its real path.
  MISSING_REPOSITORY: "unregistered",
  // Git could not be run for the checkout, or did not report the selected folder as the
  // repository's top folder: the two answers the server gives under this code.
  REPOSITORY_UNREACHABLE: "git-unreadable",
  // A coding run holds the runtime slot, or an interrupted run still waits for its recovery to be
  // confirmed: the server refuses every checkout selection, whichever repository is chosen.
  RUN_ACTIVE: "run-active",
  // Without Git, a repository reads like an ordinary folder. The server sees that it is one and does
  // not select it as a folder: Git is what is missing.
  [FOLDER_IS_REPOSITORY]: "git-unreadable",
};

function locationFailureReason(error: unknown): LocationFailureReason | undefined {
  return error instanceof ApiError ? LOCATION_FAILURE_REASONS[error.code] : undefined;
}

function ownFolderRefused(error: unknown): boolean {
  return error instanceof ApiError && error.code === PLACE_CHOICE_REQUIRED;
}

interface LocationInput {
  readonly root: string | null;
  readonly branch: string | undefined;
  readonly location: WorkbenchExecutionLocation;
  /** The root is an ordinary folder (not a Git repository): bound in place, without a branch. */
  readonly folderMode: boolean;
  readonly activeInstance: WorkspaceInstance | null;
  /** What the person answers before anything is bound, from the one rule (`startPlaceOf`). */
  readonly question?: StartPlaceQuestion | undefined;
  readonly branchLoading: boolean;
  /** The branch read has not answered once for this root. */
  readonly branchUnread?: boolean | undefined;
  readonly branchError: boolean;
  /** The branch read was refused as an access decision. */
  readonly branchDenied: boolean;
  /** Git answered the branch read, but does not serve this folder. */
  readonly branchRefusal?: GitRefusal | undefined;
  readonly gitMissing?: boolean | undefined;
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
  /** The server knows that this Workbench worked in a worktree of this root: the window asks (#4931). */
  readonly onOwnFolderRefused?: ((root: string) => void) | undefined;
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
      readonly kind: "retry" | "fresh-worktree";
      readonly root: string | null;
      readonly key: string;
    };

interface WorkspaceSelectionIntent {
  readonly owner: WorkspaceSelectionScope;
  readonly target: WorkspaceSelectionTarget;
  readonly previousKey: string;
  /** The person chose their own folder for this root, and no request has opened it yet. */
  readonly ownFolder: boolean;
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
    case "fresh-worktree":
      return target.key === locationSelectionKey(current);
  }
}

/**
 * The person chose their own folder with this request. A saved choice or a record is no such act:
 * the server compares them with what it knows, and only an act overrules it (#4931).
 */
function choosesOwnFolder(intent: WorkspaceSelectionIntent | undefined): boolean {
  return intent?.ownFolder === true;
}

/** The root whose own folder the person chose, kept until a workspace opens or they choose anew. */
function ownFolderAfter(target: WorkspaceSelectionTarget, chosen: string | null): string | null {
  if (target.kind === "location") return target.location === "local" ? target.root : null;
  return target.kind === "fresh-worktree" ? null : chosen;
}

/** Names each request, and with it whether the person's choice of their own folder still waits. */
function useSelectionIntents(
  owner: WorkspaceSelectionScope,
  key: string,
): (target: WorkspaceSelectionTarget) => WorkspaceSelectionIntent {
  const ownFolder = useRef<string | null>(null);
  // Another workspace opened: the choice was used, or the person went on from there.
  useLayoutEffect(
    () => (): void => {
      ownFolder.current = null;
    },
    [owner],
  );
  return (target) => {
    ownFolder.current = ownFolderAfter(target, ownFolder.current);
    const chosen = target.root !== null && ownFolder.current === target.root;
    return { owner, target, previousKey: key, ownFolder: chosen };
  };
}

interface WorkspaceSelectionChoice {
  readonly owner: WorkspaceSelectionScope;
  readonly selectionIntent: WorkspaceSelectionIntent | undefined;
  readonly requestSelection: (target: WorkbenchLocationSelection) => void;
  readonly requestRetry: (failedIntent: WorkspaceSelectionIntent | undefined) => boolean;
  readonly requestFreshWorktree: () => void;
  readonly settled: (intent: WorkspaceSelectionIntent) => void;
}

function useWorkspaceSelectionIntent(
  input: LocationInput,
  workbenchSlot: number,
): WorkspaceSelectionChoice {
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
  const intentFor = useSelectionIntents(owner, key);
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
    owner,
    selectionIntent: matched && intent.owner === owner ? intent : undefined,
    requestSelection: (target): void => {
      if (currentOwner.current === owner && !matchesWorkspaceSelection(target, input))
        setIntent(intentFor(target));
    },
    requestRetry: (failedIntent): boolean => {
      if (currentOwner.current !== owner || failedIntent?.owner !== owner) return false;
      setIntent(intentFor({ kind: "retry", root: input.root, key }));
      return true;
    },
    requestFreshWorktree: (): void => {
      if (currentOwner.current !== owner) return;
      setIntent(intentFor({ kind: "fresh-worktree", root: input.root, key }));
    },
    settled,
  };
}

function useStableLocationInput(input: LocationInput): LocationInput {
  const fields = useStableLocationFields(input);
  const { workbenchSlot, workspaceHold, selectionIntent, question } = input;
  return useMemo(
    () => ({ ...fields, workbenchSlot, workspaceHold, selectionIntent, question }),
    [fields, question, selectionIntent, workbenchSlot, workspaceHold],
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

function selectedBindingReady(input: LocationInput): boolean {
  return bindingReady(
    input.activeInstance,
    input.root,
    input.branch,
    input.location,
    input.folderMode,
  );
}

// A held workspace waits for the person's own request, and the open question for its answer: picking
// a repository or a branch does not say where the run works. An ordinary folder is the person's own
// whatever was asked for, so nothing but Local opens it.
function mayBind(input: LocationInput): boolean {
  const asked = input.selectionIntent?.target.kind;
  if (input.folderMode && input.location !== "local") return false;
  if (input.question !== undefined)
    return asked !== undefined && asked !== "repository" && asked !== "branch";
  return input.workspaceHold === undefined || asked !== undefined;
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
    mayBind(input) &&
    !selectedBindingReady(input)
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
  readonly reason: LocationFailureReason | undefined;
  readonly recovery:
    | { readonly kind: "selection"; readonly intent: WorkspaceSelectionIntent | undefined }
    | { readonly kind: "refresh" };
}

interface BindingAttemptOwner {
  readonly scope: WorkspaceSelectionScope;
  readonly key: string;
}

interface BindingAttemptProgress {
  readonly owner: BindingAttemptOwner | null;
  readonly handled: boolean;
  readonly intent: WorkspaceSelectionIntent | undefined;
  readonly failure: BindingFailure | null;
  readonly pending: boolean;
}

const IDLE_BINDING_ATTEMPT: BindingAttemptProgress = {
  owner: null,
  handled: false,
  intent: undefined,
  failure: null,
  pending: false,
};

interface LocationSelection {
  readonly owner: BindingAttemptOwner;
  readonly input: LocationInput;
}

/** The selection on screen, which a request that comes back compares itself with. */
interface ShownSelection extends LocationSelection {
  readonly onOwnFolderRefused: LocationInput["onOwnFolderRefused"];
}

interface BindingAttempt extends LocationSelection {
  readonly latest: RefObject<ShownSelection | null>;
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
  isCurrent: () => boolean,
): Promise<CheckoutWriteResult> {
  const { workbenchSlot } = input;
  const chosen = choosesOwnFolder(input.selectionIntent) ? { placeChosen: true as const } : {};
  if (input.folderMode) {
    const selected = await selectFolderWorkspace(
      { root, requestedBy: OPERATOR, correlationId, workbenchSlot, ...chosen },
      {
        isCurrent,
        onUnsettled: (settle) => reconcileSlotFolderSelection(workbenchSlot, settle),
      },
    );
    // The slot owns any unsettled attempt. This action has no confirmed write to publish.
    if (selected === null) return "folder-not-confirmed";
  } else if (input.location === "local") {
    await selectLocalCheckout({
      root,
      branch,
      requestedBy: OPERATOR,
      correlationId,
      workbenchSlot,
      ...chosen,
    });
  } else {
    const fresh = input.selectionIntent?.target.kind === "fresh-worktree";
    return bindWorktree(root, branch, correlationId, workbenchSlot, isCurrent, fresh);
  }
  return "applied";
}

function ownsBindingAttempt(attempt: BindingAttempt): boolean {
  return attempt.latest.current?.owner === attempt.owner;
}

function finishBindingAttempt(
  attempt: BindingAttempt,
  failure: BindingFailure | null | undefined,
  awaitingRead: boolean,
): void {
  const { input, owner, inFlight, setAttempt } = attempt;
  inFlight.current = false;
  if (!awaitingRead && input.selectionIntent !== undefined)
    attempt.settleIntent(input.selectionIntent);
  setAttempt((previous) => {
    if (previous.owner !== owner) return previous;
    if (!ownsBindingAttempt(attempt)) return IDLE_BINDING_ATTEMPT;
    return {
      ...previous,
      failure: failure === undefined ? previous.failure : failure,
      handled: !awaitingRead,
      pending: false,
    };
  });
}

type BindingPhase = "lookup" | "write" | "refresh";

function reportSupersededAttempt(
  attempt: BindingAttempt,
  phase: BindingPhase,
  error: unknown,
  correlationId: string,
): void {
  reportClientDiagnostic("[keiko] coding workbench checkout selection superseded", {
    correlationId: correlationIdOf(error) ?? correlationId,
    gitClientOperation: { operation: "checkout-selection", outcome: "discarded-failed" },
  });
  const slot = attempt.owner.scope.workbenchSlot;
  if (phase === "refresh" || error instanceof WorktreeActivationRefused)
    reconcileSlotAfterRetiredWorkspaceWrite(slot, { ok: true });
  else if (phase === "write" && !attempt.input.folderMode)
    reconcileSlotAfterRetiredWorkspaceWrite(slot, { ok: false, error });
}

function reportBindingAttemptFailure(
  attempt: BindingAttempt,
  phase: BindingPhase,
  error: unknown,
  correlationId: string,
): BindingFailure | undefined {
  if (!ownsBindingAttempt(attempt)) {
    reportSupersededAttempt(attempt, phase, error, correlationId);
    return undefined;
  }
  const onOwnFolderRefused = attempt.latest.current?.onOwnFolderRefused;
  const { root } = attempt.input;
  if (root !== null && onOwnFolderRefused !== undefined && ownFolderRefused(error)) {
    // No failure: the server recorded the refusal, and the window asks its question now.
    onOwnFolderRefused(root);
    return undefined;
  }
  reportBindingFailure(error, correlationId);
  return {
    reason: locationFailureReason(error),
    recovery:
      phase === "refresh"
        ? { kind: "refresh" }
        : { kind: "selection", intent: attempt.input.selectionIntent },
  };
}

async function refreshAppliedBinding(
  attempt: BindingAttempt,
  result: CheckoutWriteResult,
): Promise<boolean> {
  if (result === "retired-before-write" || result === "folder-not-confirmed") return false;
  if (result === "retired-after-write" || !ownsBindingAttempt(attempt)) {
    reconcileSlotAfterRetiredWorkspaceWrite(attempt.owner.scope.workbenchSlot, { ok: true });
    return false;
  }
  if (!(await attempt.input.refresh())) throw new Error("WORKSPACE_REFRESH_UNAVAILABLE");
  return true;
}

function waitingForSelectionRead(input: LocationInput): boolean {
  return input.branchLoading || input.workspaceLoading || input.locationsPending === true;
}

async function runBindingAttempt(attempt: BindingAttempt, root: string): Promise<void> {
  const { input, latest, owner } = attempt;
  const correlationId = newClientCorrelationId();
  let failure: BindingFailure | null | undefined;
  let phase: BindingPhase = "lookup";
  let awaitingRead = false;
  try {
    // A folder has no branch to resolve: it is bound in place as it is.
    const branch = input.folderMode ? "" : await targetBranch(root, input.branch, correlationId);
    const current = latest.current;
    if (current?.owner !== owner || !selectionNeedsBinding(input, current.input)) {
      // The write has not started. A same-selection readiness read can still re-open the attempt
      // without turning the interrupted lookup into a refused checkout.
      awaitingRead = current?.owner === owner && waitingForSelectionRead(current.input);
      reportClientDiagnostic("[keiko] coding workbench checkout selection superseded", {
        correlationId,
        gitClientOperation: { operation: "checkout-selection", outcome: "discarded-succeeded" },
      });
      return;
    }
    const trigger =
      input.selectionIntent === undefined ? attempt.activationTrigger : "window-selection";
    reportCodingWorkbenchActivationRequested(trigger, correlationId);
    phase = "write";
    const isCurrent = (): boolean => ownsBindingAttempt(attempt);
    const result = await bindSelectedWorkspace(input, root, branch, correlationId, isCurrent);
    phase = "refresh";
    if (await refreshAppliedBinding(attempt, result)) failure = null;
  } catch (error) {
    failure = reportBindingAttemptFailure(attempt, phase, error, correlationId);
  } finally {
    finishBindingAttempt(attempt, failure, awaitingRead);
  }
}

interface BindingAttemptState {
  readonly pending: boolean;
  readonly failure: BindingFailure | null;
  readonly handled: boolean;
  readonly isCurrent: () => boolean;
  readonly retry: () => void;
  readonly retryRefresh: () => void;
}

// A matching settled binding, including a read-only hold, keeps the selection from automatically
// moving the pointer back after somebody else changed it. A write's failure/handled state has a narrower owner.
function matchesObservedBinding(
  previous: BindingAttemptOwner | null,
  current: BindingAttemptOwner,
): boolean {
  return (
    previous !== null &&
    previous.scope.workbenchSlot === current.scope.workbenchSlot &&
    previous.scope.redemptions === current.scope.redemptions &&
    previous.key === current.key
  );
}

function selectionStillNeedsAttempt(
  attempt: BindingAttemptProgress,
  input: LocationInput,
  previouslyObserved: boolean,
): boolean {
  const intent = input.selectionIntent;
  const alreadyHandled = attempt.handled && (intent === undefined || intent === attempt.intent);
  return (
    !alreadyHandled &&
    !(previouslyObserved && intent === undefined) &&
    attempt.failure === null &&
    selectionCanBind(input)
  );
}

interface BindingAttemptStepState {
  readonly attempt: BindingAttemptProgress;
  readonly setAttempt: BindingAttempt["setAttempt"];
  readonly latest: BindingAttempt["latest"];
  readonly previouslyObserved: RefObject<BindingAttemptOwner | null>;
  readonly settleIntent: BindingAttempt["settleIntent"];
  readonly activationTrigger: BindingAttempt["activationTrigger"];
}

function useRunBindingAttempt(
  selection: LocationSelection,
  readiness: BindingReadiness,
  state: BindingAttemptStepState,
): void {
  const { owner, input } = selection;
  const { observed, ready } = readiness;
  const { attempt, setAttempt, latest, previouslyObserved, settleIntent, activationTrigger } =
    state;
  const inFlight = useRef(false);
  useEffect(() => {
    if (observed) {
      previouslyObserved.current = owner;
      if (ready && attempt.owner === owner && attempt.failure !== null)
        setAttempt((current) => (current === attempt ? { ...current, failure: null } : current));
      return;
    }
    if (inFlight.current || input.root === null) return;
    const progress = attempt.owner === owner ? attempt : IDLE_BINDING_ATTEMPT;
    const wasObserved = matchesObservedBinding(previouslyObserved.current, owner);
    if (!selectionStillNeedsAttempt(progress, input, wasObserved)) return;
    inFlight.current = true;
    setAttempt({
      ...progress,
      owner,
      handled: true,
      intent: input.selectionIntent,
      pending: true,
    });
    void runBindingAttempt(
      { owner, input, latest, inFlight, setAttempt, settleIntent, activationTrigger },
      input.root,
    );
  }, [
    owner,
    input,
    observed,
    ready,
    attempt,
    setAttempt,
    latest,
    previouslyObserved,
    settleIntent,
    activationTrigger,
  ]);
}

function useBindingAttempt(
  input: LocationInput,
  readiness: BindingReadiness,
  owner: BindingAttemptOwner,
  settleIntent: BindingAttempt["settleIntent"],
): BindingAttemptState {
  const stableInput = useStableLocationInput(input);
  const [attempt, setAttempt] = useState(IDLE_BINDING_ATTEMPT);
  const previouslyObserved = useRef<BindingAttemptOwner | null>(null);
  const latest = useRef<ShownSelection | null>(null);
  const { onOwnFolderRefused } = input;
  useLayoutEffect(() => {
    latest.current = { owner, input: stableInput, onOwnFolderRefused };
    return (): void => {
      latest.current = null;
    };
  }, [owner, stableInput, onOwnFolderRefused]);
  const progress = attempt.owner === owner ? attempt : IDLE_BINDING_ATTEMPT;
  const { refresh, workspaceError, branchError, activationTrigger } = input;
  useRunBindingAttempt({ owner, input: stableInput }, readiness, {
    attempt,
    setAttempt,
    latest,
    previouslyObserved,
    settleIntent,
    activationTrigger,
  });
  const isCurrent = useCallback((): boolean => latest.current?.owner === owner, [owner]);
  const retry = useCallback((): void => {
    if (!isCurrent()) return;
    previouslyObserved.current = null;
    setAttempt({ ...IDLE_BINDING_ATTEMPT, owner });
    if (workspaceError || branchError) void refresh();
  }, [branchError, isCurrent, owner, refresh, workspaceError]);
  const retryRefresh = useCallback((): void => {
    if (isCurrent()) void refresh();
  }, [isCurrent, refresh]);
  return {
    pending: progress.pending,
    failure: currentBindingFailure(progress.failure, stableInput),
    handled: progress.handled || matchesObservedBinding(previouslyObserved.current, owner),
    isCurrent,
    retry,
    retryRefresh,
  };
}

function currentBindingFailure(
  failure: BindingFailure | null,
  input: LocationInput,
): BindingFailure | null {
  return !input.workspaceError && selectedBindingReady(input) ? null : failure;
}

function bindingError(
  input: LocationInput,
  ready: boolean,
  pending: boolean,
  attempt: BindingAttemptState,
): boolean {
  return (
    attempt.failure !== null ||
    input.workspaceError ||
    (!ready &&
      !pending &&
      input.workspaceHold === undefined &&
      (input.branchError || attempt.handled))
  );
}

/**
 * The named cause of THIS selection's failed attempt; a reason of an earlier selection is not. The
 * server's own code comes first; a folder still without a workspace is the cause otherwise, never a
 * guessed branch problem (#4491).
 */
function failureReason(
  attempt: BindingAttemptState,
  error: boolean,
  unbound: boolean,
  branchRefusal: GitRefusal | undefined,
): { readonly reason?: LocationFailureReason } {
  const named = attempt.failure?.reason ?? (error ? branchRefusal : undefined);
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

// The question is asked once everything it depends on was read.
function openQuestion(input: LocationInput): StartPlaceQuestion | undefined {
  const answerable =
    input.workspaceHold === undefined &&
    !input.workspaceLoading &&
    !input.workspaceError &&
    // An unread branch is named with its own way out first; the choice needs that read as well.
    !input.branchError &&
    input.branchUnread !== true &&
    !input.runIsActive;
  return answerable ? input.question : undefined;
}

type WorktreeChoice = "worktree-choice-new" | "worktree-choice-local";

// The question and its answers are one operation in the Activity Log, recorded once per question: a
// question ends when a workspace is ready, and the one for another repository is a new one.
// Which answer was chosen, never a path.
function useWorktreeChoiceReport(
  open: boolean,
  ready: boolean,
  root: string | null,
): (choice: WorktreeChoice) => void {
  const asked = useRef<{ readonly root: string | null; readonly id: string } | null>(null);
  useEffect(() => {
    if (ready) asked.current = null;
    if (!open || asked.current?.root === root) return;
    asked.current = { root, id: newClientCorrelationId() };
    reportCodingWorkbenchInteraction({ interaction: "worktree-choice-asked" }, asked.current.id);
  }, [open, ready, root]);
  return (interaction): void => {
    reportCodingWorkbenchInteraction({ interaction }, asked.current?.id);
  };
}

type SelectionRequests = Pick<
  WorkbenchExecutionLocationState,
  "requestSelection" | "requestFreshWorktree"
>;

// The question where to work as the window shows it, and the requests that answer it.
function useWorktreeChoice(
  input: LocationInput,
  attempt: Pick<BindingAttemptState, "pending" | "failure">,
  ready: boolean,
  requests: SelectionRequests,
): SelectionRequests & Pick<WorkbenchExecutionLocationState, "question"> {
  // A branch that is read again takes nothing away from the question, so it stays where it is.
  const shown = !attempt.pending && input.locationsPending !== true && attempt.failure === null;
  const question = shown ? input.question : undefined;
  const answer = useWorktreeChoiceReport(asksForPlace(question), ready, input.root);
  return {
    question,
    requestSelection: (target): void => {
      if (question !== undefined && target.kind === "location" && target.location === "local")
        answer("worktree-choice-local");
      requests.requestSelection(target);
    },
    requestFreshWorktree: (): void => {
      answer("worktree-choice-new");
      requests.requestFreshWorktree();
    },
  };
}

interface BindingReadiness {
  readonly observed: boolean;
  readonly ready: boolean;
}

function bindingReadiness(input: LocationInput): BindingReadiness {
  const observed =
    input.locationsPending !== true &&
    !input.workspaceLoading &&
    !input.workspaceError &&
    selectedBindingReady(input);
  return { observed, ready: observed && input.workspaceHold === undefined };
}

function locationRetries(
  input: LocationInput,
  requestRetry: (failedIntent: WorkspaceSelectionIntent | undefined) => boolean,
  attempt: BindingAttemptState,
  recheck: () => Promise<void>,
): Pick<WorkbenchExecutionLocationState, "retrySelection" | "retry"> {
  const recovery = attempt.failure?.recovery;
  const retry = (): void => {
    if (recovery?.kind === "refresh") {
      attempt.retryRefresh();
      return;
    }
    // The person's own choice stays theirs when the request is sent again.
    if (choosesOwnFolder(recovery?.intent)) requestRetry(recovery?.intent);
    void recheck();
    attempt.retry();
  };
  return {
    retrySelection: (): void => {
      if (!attempt.isCurrent()) return;
      if (recovery?.kind === "refresh" || input.workspaceHold === undefined) {
        retry();
        return;
      }
      if (requestRetry(recovery?.intent)) retry();
      else void input.refresh();
    },
    retry: (): void => {
      if (attempt.isCurrent() && input.workspaceHold === undefined) retry();
    },
  };
}

// A bind is confirmed by the folder's own availability, read before the attempt settles, so a
// successful bind never shows the stale selection's error in between.
function useConfirmedRefresh(
  refreshWorkspace: LocationInput["refresh"],
  recheck: () => Promise<void>,
): LocationInput["refresh"] {
  return useCallback(async (): Promise<boolean> => {
    const refreshed = await refreshWorkspace();
    await recheck();
    return refreshed;
  }, [refreshWorkspace, recheck]);
}

export function useWorkbenchExecutionLocation(
  rawInput: LocationInput,
): WorkbenchExecutionLocationState {
  const { unbound, recheck } = useUnboundSelection(rawInput.root);
  const refresh = useConfirmedRefresh(rawInput.refresh, recheck);
  // A held binding the folder no longer backs is stale: it counts as no binding at all.
  // The primary Workbench sends its requests exactly as before: no slot named.
  const slot = useWorkbenchSlot();
  const workbenchSlot = slot === PRIMARY_WORKBENCH_SLOT ? undefined : slot;
  const choice = useWorkspaceSelectionIntent(rawInput, slot);
  const input = {
    ...rawInput,
    selectionIntent: choice.selectionIntent,
    activeInstance: unbound ? null : rawInput.activeInstance,
    question: openQuestion(rawInput),
    workbenchSlot,
    refresh,
  };
  const key = locationSelectionKey(input) + "\0" + String(unbound);
  const owner = useMemo(
    (): BindingAttemptOwner => ({ scope: choice.owner, key }),
    [choice.owner, key],
  );
  const readiness = bindingReadiness(input);
  const { ready } = readiness;
  const attempt = useBindingAttempt(input, readiness, owner, choice.settled);
  const pending =
    attempt.pending ||
    input.locationsPending === true ||
    input.workspaceLoading ||
    (!ready && input.branchLoading);
  const worktreeChoice = useWorktreeChoice(input, attempt, ready, choice);
  const error =
    worktreeChoice.question === undefined && bindingError(input, ready, pending, attempt);
  return {
    ready,
    pending,
    error,
    denied: bindingDenied(error, input),
    ...failureReason(attempt, error, unbound, rawInput.branchRefusal),
    unbound,
    // A worktree the person just asked for is a place, also while it is being made.
    placeOpen:
      rawInput.question !== undefined && choice.selectionIntent?.target.kind !== "fresh-worktree",
    gitMissing: rawInput.gitMissing === true,
    ...worktreeChoice,
    ...locationRetries(input, choice.requestRetry, attempt, recheck),
  };
}
