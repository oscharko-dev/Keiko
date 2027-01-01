import { createHash } from "node:crypto";
import type { TaskWorkspaceLifecycleState } from "@oscharko-dev/keiko-contracts";
import { execFile, execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { promisify } from "node:util";

import { gitEnv, GIT_BASE_ARGS, resolveGitExecutable } from "@oscharko-dev/keiko-git";
import { isGitZeroObjectId } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX,
  TASK_WORKSPACE_SCHEMA_VERSION,
  type WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiStore } from "../store/types.js";
import {
  readProductionWorkspaceGitState,
  readProductionWorkspaceHead,
  type ProductionWorkspaceGitState,
} from "../coding-runtime/productionWorkspaceHeadReader.js";
import { releaseAbandonedLocksBefore } from "../gitDelivery/abandonedGitLocks.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { ActiveWorkspacePointerStore } from "./active-store.js";
import { buildBinding } from "./binding.js";
import {
  logWorkspaceLifecycle,
  logWorkspaceLifecycleFailure,
  recordWorkspaceSelection,
  type WorkspaceActivityLogSeam,
  type WorkspaceSelectionEvidenceDeps,
  type WorkspaceSelectionOutcome,
} from "./activity-log.js";

import { TaskWorkspaceError } from "./errors.js";
import {
  isCanonicalLocalRoot,
  isRegisteredLocalRoot,
  keikoOwnRootRefused,
} from "./canonical-root.js";
import {
  FOLDER_PREFIX,
  folderView,
  requireUnchangedWorkspaceIdentity,
  selectFolderWorkspace,
  type FolderSelectionRequest,
  type InPlaceViewResult,
} from "./folder-workspace.js";
import type { WorkspaceDriftCause } from "./evidence.js";
import { deriveRepositoryId } from "./naming.js";
import type { WorkspaceInstanceStore } from "./store.js";
import type {
  ActiveWorkspaceView,
  BoundWorkspaceView,
  LocalCheckoutBranchFollow,
  LocalWorkspaceSelection,
  SetActiveWorkspaceRequest,
  TaskBranchAdmission,
  TaskBranchAdoption,
  WorkspaceLifecycleService,
} from "./types.js";

export type LocalCheckoutEvidenceDeps = WorkspaceSelectionEvidenceDeps;

const LOCAL_PREFIX = LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX;
// The first Git start on a busy machine can take many seconds, so a bound only ends a process that
// hangs. `proveGitAnswers` waits for that first start without blocking the server; the synchronous
// reads of the selection that follow it keep their own, shorter bound.
const GIT_START_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_OBJECT_TIMEOUT_MS = 60_000;
const GIT_OBJECT_BUFFER_BYTES = 128 * 1024 * 1024;
const GIT_OBJECT_ID = /^[a-f0-9]{40,64}$/u;

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function trustedGitExecutable(root: string, env: NodeJS.ProcessEnv): string {
  const executable = resolveGitExecutable(env, root);
  if (!executable.ok) {
    throw new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "Trusted Git executable unavailable.", [
      executable.reason,
    ]);
  }
  return executable.path;
}

function trustedGitArgs(root: string, args: readonly string[]): string[] {
  return [
    ...GIT_BASE_ARGS,
    "-C",
    root,
    // #4068 (W7): Git for Windows cannot check out a path of MAX_PATH or more without core.longpaths.
    ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
    "-c",
    "submodule.recurse=false",
    ...args,
  ];
}

const execGit = promisify(execFile);

/** Its name reaches the Activity Log's cause chain, so a slow Git differs from a failed one. */
class GitTimeoutError extends Error {
  public override readonly name = "GitTimeoutError";
}

// Node reports an expired bound as `killed` on an asynchronous call and as ETIMEDOUT on a
// synchronous one.
function gitTimedOut(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (
    ("killed" in error && error.killed === true) || ("code" in error && error.code === "ETIMEDOUT")
  );
}

function gitTimeout(cause: unknown): GitTimeoutError {
  return new GitTimeoutError("Git did not answer in time.", { cause });
}

/**
 * Starts Git once on the checkout without blocking the server. Only a Git that never answers is
 * refused here: any other failure is classified by the selection, which reads the checkout again.
 */
async function proveGitAnswers(root: string): Promise<void> {
  const env = gitEnv();
  const executable = trustedGitExecutable(root, env);
  try {
    await execGit(executable, trustedGitArgs(root, ["rev-parse", "--show-toplevel"]), {
      env,
      timeout: GIT_START_TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
  } catch (cause) {
    if (!gitTimedOut(cause)) return;
    throw new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "Git did not answer in time.", [], {
      cause: gitTimeout(cause),
    });
  }
}

function gitOutput(
  root: string,
  args: readonly string[],
  options: { readonly input?: string; readonly timeout?: number; readonly maxBuffer?: number } = {},
): string {
  const env = gitEnv();
  const executable = trustedGitExecutable(root, env);
  try {
    return execFileSync(executable, trustedGitArgs(root, args), {
      encoding: "utf8",
      env,
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? 4_096,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      // Without it every Git call opens a console window on Windows when the server has no console.
      windowsHide: true,
      ...(options.input === undefined ? {} : { input: options.input }),
    }).trim();
  } catch (error) {
    throw gitTimedOut(error) ? gitTimeout(error) : error;
  }
}

// Never terminate a mutating switch because it exceeded a read command's buffer or deadline:
// Git may have updated the index and worktree before moving HEAD. Suppress output entirely.
function gitSwitch(
  root: string,
  target: string,
  options: {
    readonly detached?: boolean;
    readonly beforeSpawn?: () => void;
    readonly correlationId?: string | undefined;
  } = {},
): void {
  const env = gitEnv();
  const executable = trustedGitExecutable(root, env);
  const args = trustedGitArgs(root, [
    "switch",
    "--quiet",
    "--no-guess",
    "--no-overwrite-ignore",
    ...(options.detached ? ["--detach"] : []),
    target,
  ]);
  options.beforeSpawn?.();
  releaseAbandonedLocksBefore(
    "branch-selection",
    root,
    processServerLogSink(),
    options.correlationId,
  );
  execFileSync(executable, args, { env, timeout: 0, stdio: "ignore", windowsHide: true });
}

function git(root: string, ...args: readonly string[]): string {
  return gitOutput(root, args);
}

function targetTreeObjectsAvailable(root: string, branch: string): boolean {
  const options = { timeout: GIT_OBJECT_TIMEOUT_MS, maxBuffer: GIT_OBJECT_BUFFER_BYTES };
  const tree = gitOutput(root, ["ls-tree", "-r", "-t", "-z", `refs/heads/${branch}`], options);
  const objects = targetTreeObjectMap(tree);
  if (objects === undefined) return false;
  if (objects.size === 0) return true;
  const ids = [...objects.keys()];
  const checked = gitOutput(root, ["cat-file", "--batch-check"], {
    ...options,
    input: `${ids.join("\n")}\n`,
  }).split("\n");
  return (
    checked.length === ids.length &&
    checked.every((line, index) => batchObjectMatches(line, ids[index], objects))
  );
}

function targetTreeObjectMap(tree: string): Map<string, string> | undefined {
  const objects = new Map<string, string>();
  for (const entry of tree.split("\0")) {
    if (entry.length === 0) continue;
    const header = entry.slice(0, entry.indexOf("\t")).split(" ");
    const type = header[1];
    const oid = header[2];
    if ((type !== "blob" && type !== "tree" && type !== "commit") || !GIT_OBJECT_ID.test(oid ?? ""))
      return undefined;
    if (type !== "commit" && oid !== undefined) objects.set(oid, type);
  }
  return objects;
}

function batchObjectMatches(
  line: string,
  oid: string | undefined,
  objects: Map<string, string>,
): boolean {
  const [actualOid, actualType, size] = line.split(" ");
  return (
    oid !== undefined &&
    actualOid === oid &&
    actualType === objects.get(oid) &&
    /^\d+$/u.test(size ?? "")
  );
}

function gitNoMatch(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && error.status === 1;
}

function hasExecutableFilters(root: string): boolean {
  try {
    return (
      git(
        root,
        "config",
        "--includes",
        "--name-only",
        "--get-regexp",
        String.raw`^filter\..*\.(process|smudge|clean)$`,
      ).length > 0
    );
  } catch (error) {
    if (gitNoMatch(error)) return false;
    throw error;
  }
}

function currentBranch(root: string): string | undefined {
  try {
    const reference = git(root, "symbolic-ref", "--quiet", "HEAD");
    return reference.startsWith("refs/heads/") ? reference.slice("refs/heads/".length) : undefined;
  } catch (error) {
    if (gitNoMatch(error)) return undefined;
    throw error;
  }
}

function localIdentity(root: string): string | undefined {
  // Windows can resolve one directory through either its long or 8.3 path spelling. Node may
  // return the short spelling for the registered root and Git the long spelling for the same
  // directory, so string equality after realpath is not a filesystem identity check. Preserve
  // canonical-root/reparse-point rejection, then compare the actual directory file IDs.
  if (!isCanonicalLocalRoot(root)) {
    return undefined;
  }
  const gitRoot = git(root, "rev-parse", "--show-toplevel");
  if (!sameDirectoryIdentity(root, gitRoot)) return undefined;
  const gitdir = realpathSync(git(root, "rev-parse", "--absolute-git-dir"));
  return gitDirectoryIdentity(root, gitdir);
}

function sameDirectoryIdentity(left: string, right: string): boolean {
  const leftStats = statSync(left);
  const rightStats = statSync(right);
  return (
    leftStats.isDirectory() &&
    rightStats.isDirectory() &&
    leftStats.ino !== 0 &&
    leftStats.ino === rightStats.ino
  );
}

function gitDirectoryIdentity(root: string, gitdir: string): string {
  const stat = statSync(gitdir);
  // Keep the registered workspace path as the repository anchor, but identify the Git
  // directory by its filesystem ID. Windows can spell the same directory with a long path,
  // an 8.3 alias, or different casing between Git and Node's realpath implementation.
  return digest(`${root}\0${String(stat.dev)}\0${String(stat.ino)}`);
}

/** Proves the existing Local workspace ID and live branch without altering the checkout. */
export function readLocalCheckoutBinding(
  root: string,
  correlationId?: string,
): { readonly workspaceId: string; readonly branch: string } | undefined {
  try {
    const state = readProductionWorkspaceGitState(root, root);
    if (state?.branch === undefined) return undefined;
    return {
      workspaceId: `${LOCAL_PREFIX}${gitDirectoryIdentity(root, state.gitDir)}`,
      branch: state.branch,
    };
  } catch (cause) {
    logWorkspaceLifecycleFailure(
      {},
      { operation: "verify-head", workspaceIdentitySeed: root, correlationId },
      new TaskWorkspaceError(
        "REPOSITORY_UNREACHABLE",
        "The local checkout could not be inspected.",
        [],
        {
          cause,
        },
      ),
    );
    // Checkout admission treats an unproved branch as a potential switch.
    return undefined;
  }
}

function localHead(root: string): string | undefined {
  return readProductionWorkspaceHead(root, root);
}

// The unborn current branch of the checkout (a fresh `git init`, #4491): HEAD names `branch` and
// that ref does not exist yet. The only branch an unborn repository can be opened on.
function isUnbornCurrentBranch(root: string, branch: string): boolean {
  try {
    const state = readProductionWorkspaceGitState(root, root);
    return state?.headState === "unborn" && state.branch === branch;
  } catch (cause) {
    // An unreadable HEAD proves nothing: fail closed with the cause kept for the log line.
    throw new TaskWorkspaceError(
      "REPOSITORY_UNREACHABLE",
      "The local checkout could not be inspected; retry when Git is available.",
      [],
      { cause },
    );
  }
}

function localView(
  store: UiStore,
  instances: WorkspaceInstanceStore,
  workspaceId: string,
  correlationId: string | undefined,
): InPlaceViewResult {
  const persisted = instances.getById(workspaceId);
  if (persisted?.executionLocation !== "local") return { cause: "instance-record-missing" };
  const root = persisted.repositoryRoot;
  if (!isRegisteredLocalRoot(store, root, correlationId)) return { cause: "root-unregistered" };
  if (!isCanonicalLocalRoot(root)) return { cause: "root-not-canonical" };
  const state = readProductionWorkspaceGitState(root, root);
  if (state === undefined) return { cause: "git-state-unreadable" };
  const identity = gitDirectoryIdentity(root, state.gitDir);
  if (`${LOCAL_PREFIX}${identity}` !== workspaceId) return { cause: "git-dir-identity-changed" };
  if (state.branch !== persisted.taskBranch) return { cause: "branch-changed" };
  const instance: WorkspaceInstance = {
    ...persisted,
    lastVerifiedAt: new Date().toISOString(),
    lastVerifiedHead: state.head,
  };
  return { view: { instance, binding: buildBinding(instance) } };
}

export interface LocalCheckoutLifecycle extends WorkspaceLifecycleService {
  readonly admitTaskBranch: (workspaceId: string) => TaskBranchAdmission;
  readonly adoptTaskBranch: (request: TaskBranchAdoption) => BoundWorkspaceView;
  readonly selectLocal: NonNullable<WorkspaceLifecycleService["selectLocal"]>;
  readonly selectFolder: (request: FolderSelectionRequest) => ActiveWorkspaceView;
}

interface LocalSelectionRequest {
  readonly root: string;
  readonly branch: string;
  readonly requestedBy: string;
  readonly correlationId?: string;
  /** The person chose their own folder for this Workbench (see `OwnFolderChoice`). */
  readonly placeChosen?: boolean | undefined;
  /** Reselecting a persisted record: the checkout must still have the identity it was saved with. */
  readonly expectedWorkspaceId?: string;
  readonly preserveCheckout?: boolean | undefined;
  readonly confirmTaskBranch?: ((workspace: BoundWorkspaceView) => void) | undefined;
}

function validatedLocalIdentity(store: UiStore, root: string, correlationId?: string): string {
  // Keiko's own folders are refused by name, not as an unregistered repository (#4847).
  if (keikoOwnRootRefused(root, correlationId))
    throw new TaskWorkspaceError(
      "UNSAFE_PATH",
      "Keiko keeps its own program or data in this folder. Choose another folder.",
    );
  if (!isRegisteredLocalRoot(store, root, correlationId))
    throw new TaskWorkspaceError("MISSING_REPOSITORY", "Select a registered repository.");
  let identity: string | undefined;
  try {
    identity = localIdentity(root);
  } catch (cause) {
    throw new TaskWorkspaceError(
      "REPOSITORY_UNREACHABLE",
      "The local checkout could not be inspected; retry when Git is available.",
      [],
      { cause },
    );
  }
  if (identity === undefined)
    throw new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "The local checkout is unavailable.");
  return identity;
}

function requireLocalBranch(root: string, branch: string): void {
  if (branch.length === 0 || branch.startsWith("-"))
    throw new TaskWorkspaceError("INVALID_BASE_BRANCH", "The local branch is unavailable.");
  try {
    git(root, "check-ref-format", "--branch", branch);
    if (isUnbornCurrentBranch(root, branch)) return;
    git(root, "show-ref", "--verify", `refs/heads/${branch}`);
  } catch (error) {
    // The deliberate REPOSITORY_UNREACHABLE of an unreadable HEAD is not a missing branch.
    if (error instanceof TaskWorkspaceError) throw error;
    throw new TaskWorkspaceError("INVALID_BASE_BRANCH", "Select an existing local branch.", [], {
      cause: error,
    });
  }
}

function requireAvailableBranchObjects(root: string, branch: string): void {
  let available: boolean;
  try {
    available = targetTreeObjectsAvailable(root, branch);
  } catch (cause) {
    throw new TaskWorkspaceError(
      "REPOSITORY_UNREACHABLE",
      "The selected branch could not be inspected; retry when Git is available.",
      [],
      { cause },
    );
  }
  if (!available)
    throw new TaskWorkspaceError(
      "BRANCH_CONFLICT",
      "The selected branch has unavailable Git objects; hydrate it outside the Workbench.",
    );
}

function verifyLocalSelection(
  store: UiStore,
  { root, branch, preserveCheckout }: LocalWorkspaceSelection,
  workspaceId: string | undefined,
): void {
  const identity = validatedLocalIdentity(store, root);
  requireUnchangedWorkspaceIdentity(workspaceId, `${LOCAL_PREFIX}${identity}`);
  if (preserveCheckout === true) requireCurrentLocalBranch(root, branch, identity);
  requireLocalBranch(root, branch);
  assertSwitchFiltersSafe(root, branch);
}

function requireCurrentLocalBranch(root: string, branch: string, identity: string): void {
  const state = readProductionWorkspaceGitState(root, root);
  if (state === undefined || gitDirectoryIdentity(root, state.gitDir) !== identity)
    throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout could not be verified.");
  assertCurrentLocalBranch(state.branch, branch);
}

function assertCurrentLocalBranch(current: string | undefined, expected: string): void {
  if (current !== expected)
    throw new TaskWorkspaceError(
      "PLACE_CHOICE_REQUIRED",
      "The checkout branch changed. Choose where to continue the task.",
    );
}

function switchLocalBranch(
  request: LocalSelectionRequest,
  prior: ProductionWorkspaceGitState,
  beforeSpawn: () => void,
): void {
  const { root, branch } = request;
  assertSwitchFiltersSafe(root, branch);
  const live = readProductionWorkspaceGitState(root, root);
  if (live?.gitDir !== prior.gitDir || live.head !== prior.head || live.branch !== prior.branch)
    throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout changed during selection.");
  try {
    gitSwitch(root, branch, { beforeSpawn, correlationId: request.correlationId });
  } catch (error) {
    throw new TaskWorkspaceError(
      "BRANCH_CONFLICT",
      "Git could not switch this checkout to the selected branch.",
      [],
      { cause: error },
    );
  }
}

function assertSwitchFiltersSafe(root: string, branch: string): void {
  if (currentBranch(root) !== branch && hasExecutableFilters(root)) {
    throw new TaskWorkspaceError(
      "BRANCH_CONFLICT",
      "The checkout has executable Git filters; switch branches outside the Workbench.",
    );
  }
}

function verifiedLocalHead(root: string, identity: string): string {
  const head = localHead(root);
  if (head === undefined)
    throw new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "Git HEAD is unavailable.");
  if (localIdentity(root) !== identity)
    throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout changed during selection.");
  return head;
}

function localInstance(
  request: LocalSelectionRequest,
  identity: string,
  head: string,
  atIso: string,
  previous: WorkspaceInstance | undefined,
): WorkspaceInstance {
  const { root, branch } = request;
  const workspaceId = `${LOCAL_PREFIX}${identity}`;
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    workspaceId,
    taskId: `coding-workbench-local-${identity.slice(0, 16)}`,
    repositoryId: deriveRepositoryId(root),
    repositoryRoot: root,
    // Re-selecting the branch a task already works on keeps the base it was made from (#3907): a
    // checkout Keiko moved from `main` onto `feature/x` is still based on `main`.
    baseBranch:
      previous?.executionLocation === "local" &&
      previous.workspaceKind !== "folder" &&
      previous.taskBranch === branch
        ? previous.baseBranch
        : branch,
    taskBranch: branch,
    executionLocation: "local",
    managedWorktreePath: root,
    gitdirIdentity: identity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: previous?.createdAt ?? atIso,
    updatedAt: atIso,
    lastVerifiedAt: atIso,
    lastVerifiedHead: head,
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
}

// The log marks only an unborn head; a born one stays unmarked so its lines are unchanged.
function unbornMarker(head: string | undefined): "unborn" | undefined {
  return head !== undefined && isGitZeroObjectId(head) ? "unborn" : undefined;
}

function recordLocalSelection(
  deps: LocalCheckoutEvidenceDeps,
  request: LocalSelectionRequest,
  identity: string,
  outcome: Pick<WorkspaceSelectionOutcome, "startedAt" | "fromState" | "error" | "headState">,
): void {
  recordWorkspaceSelection(deps, {
    ...outcome,
    workspaceId: `${LOCAL_PREFIX}${identity}`,
    taskId: `coding-workbench-local-${identity.slice(0, 16)}`,
    correlationId: request.correlationId,
    placeChoice: request.placeChosen === true ? "person" : undefined,
    baseBranch: request.branch,
  });
}

function activateLocalCheckout(
  request: LocalSelectionRequest,
  identity: string,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getActive: (correlationId?: string) => ActiveWorkspaceView | undefined,
): ActiveWorkspaceView {
  const { root, branch } = request;
  const prior = readProductionWorkspaceGitState(root, root);
  if (prior === undefined || gitDirectoryIdentity(root, prior.gitDir) !== identity)
    throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout changed during selection.");
  if (request.preserveCheckout === true) assertCurrentLocalBranch(prior.branch, branch);
  const head = localSelectionHead(root, branch, prior);
  const atIso = new Date().toISOString();
  const workspaceId = `${LOCAL_PREFIX}${identity}`;
  const previous = instances.getById(workspaceId);
  const rebinds = previous !== undefined && previous.taskBranch !== request.branch;
  const effect = { switchAttempted: false };
  try {
    return pointerStore.transaction(() => {
      instances.upsert(localInstance(request, identity, head, atIso, previous));
      pointerStore.set({
        workspaceId,
        setBy: request.requestedBy,
        atIso,
        rebinds,
        placeChosen: request.placeChosen === true,
      });
      if (rebinds) pointerStore.clearPeerSelections?.(workspaceId);
      if (prior.branch !== branch) {
        switchLocalBranch(request, prior, () => {
          effect.switchAttempted = true;
        });
      }
      const active = getActive(request.correlationId);
      if (active?.instance.lastVerifiedHead !== head)
        throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout could not be verified.");
      request.confirmTaskBranch?.(active);
      return active;
    });
  } catch (error) {
    if (effect.switchAttempted) restoreLocalSelection(root, identity, branch, head, prior, error);
    throw error;
  }
}

function localSelectionHead(
  root: string,
  branch: string,
  prior: ProductionWorkspaceGitState,
): string {
  // An unborn branch has no objects to hydrate, and the checkout already stands on it (#4491).
  if (prior.headState !== "unborn" || prior.branch !== branch)
    requireAvailableBranchObjects(root, branch);
  return prior.branch === branch ? prior.head : localBranchHead(root, branch);
}

function localBranchHead(root: string, branch: string): string {
  return git(root, "rev-parse", "--verify", `refs/heads/${branch}`);
}

function restoreLocalSelection(
  root: string,
  identity: string,
  branch: string,
  head: string,
  prior: ProductionWorkspaceGitState,
  selectionError: unknown,
): void {
  try {
    const current = readProductionWorkspaceGitState(root, root);
    if (current === undefined || gitDirectoryIdentity(root, current.gitDir) !== identity)
      throw new Error("Checkout identity changed");
    // The old refs alone cannot prove that a failed switch left the index and files intact.
    if (current.branch !== branch || current.head !== head)
      throw new Error("Checkout state could not be verified after the switch attempt");
    restoreLocalHead(root, identity, prior);
  } catch (cause) {
    throw new TaskWorkspaceError(
      "POINTER_DRIFT",
      "The checkout could not safely return to its previous Git state. Review the checkout before selecting it again.",
      [],
      { cause: new AggregateError([selectionError, cause], "Local selection rollback failed") },
    );
  }
}

function restoreLocalHead(
  root: string,
  identity: string,
  prior: ProductionWorkspaceGitState,
): void {
  if (prior.headState === "unborn") throw new Error("Original branch was unborn");
  if (prior.branch !== undefined && localBranchHead(root, prior.branch) !== prior.head)
    throw new Error("Original branch moved");
  gitSwitch(root, prior.branch ?? prior.head, { detached: prior.branch === undefined });
  if (verifiedLocalHead(root, identity) !== prior.head || currentBranch(root) !== prior.branch)
    throw new Error("Original checkout could not be verified");
}

function selectLocalCheckout(
  request: LocalSelectionRequest,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getActive: (correlationId?: string) => ActiveWorkspaceView | undefined,
  deps: LocalCheckoutEvidenceDeps,
): ActiveWorkspaceView {
  const startedAt = deps.now();
  let identity = digest(request.root);
  let fromState: TaskWorkspaceLifecycleState | undefined;
  try {
    identity = validatedLocalIdentity(store, request.root, request.correlationId);
    requireUnchangedWorkspaceIdentity(request.expectedWorkspaceId, `${LOCAL_PREFIX}${identity}`);
    fromState = instances.getById(`${LOCAL_PREFIX}${identity}`)?.lifecycleState;
    if (request.preserveCheckout === true)
      requireCurrentLocalBranch(request.root, request.branch, identity);
    requireLocalBranch(request.root, request.branch);
    const active = activateLocalCheckout(request, identity, instances, pointerStore, getActive);
    recordLocalSelection(deps, request, identity, {
      startedAt,
      fromState,
      headState: unbornMarker(active.instance.lastVerifiedHead),
    });
    return active;
  } catch (cause) {
    const error =
      cause instanceof TaskWorkspaceError
        ? cause
        : new TaskWorkspaceError(
            "PROVISIONING_FAILED",
            "The local checkout could not be selected.",
            [],
            { cause },
          );
    recordLocalSelection(deps, request, identity, { startedAt, fromState, error });
    throw error;
  }
}

function localCheckoutInstance(
  instances: WorkspaceInstanceStore,
  workspaceId: string,
): WorkspaceInstance | undefined {
  const instance = instances.getById(workspaceId);
  return instance?.executionLocation === "local" && instance.workspaceKind !== "folder"
    ? instance
    : undefined;
}

function admitLocalTaskBranch(
  instances: WorkspaceInstanceStore,
  workspaceId: string,
): TaskBranchAdmission {
  const instance = localCheckoutInstance(instances, workspaceId);
  if (instance === undefined) return "not-local-checkout";
  if (instance.taskBranch !== instance.baseBranch) return "not-on-base";
  return hasExecutableFilters(instance.repositoryRoot) ? "executable-filters" : "admitted";
}

function proveAdoptedBranch(instance: WorkspaceInstance, branch: string): string {
  const root = instance.repositoryRoot;
  const state = readProductionWorkspaceGitState(root, root);
  if (state === undefined || gitDirectoryIdentity(root, state.gitDir) !== instance.gitdirIdentity)
    throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout could not be verified.");
  if (state.branch !== branch)
    throw new TaskWorkspaceError("BRANCH_CONFLICT", "The local checkout is not on the new branch.");
  return state.head;
}

function adoptLocalTaskBranch(
  request: TaskBranchAdoption,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getBoundWorkspace: NonNullable<WorkspaceLifecycleService["getBoundWorkspace"]>,
): BoundWorkspaceView {
  const instance = localCheckoutInstance(instances, request.workspaceId);
  if (
    instance?.taskBranch !== request.baseBranch ||
    instance.baseBranch !== request.baseBranch ||
    request.branch === request.baseBranch
  )
    throw new TaskWorkspaceError(
      "BRANCH_CONFLICT",
      "The local checkout is not on its base branch.",
    );
  const head = proveAdoptedBranch(instance, request.branch);
  const atIso = new Date().toISOString();
  return pointerStore.transaction(() => {
    instances.upsert({
      ...instance,
      taskBranch: request.branch,
      baseBranch: request.baseBranch,
      updatedAt: atIso,
      lastVerifiedAt: atIso,
      lastVerifiedHead: head,
    });
    const workspace = getBoundWorkspace(request.workspaceId, request.correlationId);
    if (workspace === undefined)
      throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout could not be verified.");
    pointerStore.clearPeerSelections?.(request.workspaceId);
    return workspace;
  });
}

interface LocalBranchFollowServices {
  readonly instances: WorkspaceInstanceStore;
  readonly pointer: ActiveWorkspacePointerStore;
  readonly getBoundWorkspace: NonNullable<WorkspaceLifecycleService["getBoundWorkspace"]>;
  readonly log: LocalCheckoutEvidenceDeps;
}

function followGitWindowBranch(
  request: LocalCheckoutBranchFollow,
  previous: WorkspaceInstance,
  { instances, pointer, getBoundWorkspace, log }: LocalBranchFollowServices,
): void {
  const { branch, correlationId } = request;
  const { workspaceId, taskId } = previous;
  const started = log.now();
  const count = pointer.transaction(() => {
    const stored = localCheckoutInstance(instances, workspaceId);
    if (stored?.taskBranch !== previous.taskBranch || stored.updatedAt !== previous.updatedAt)
      throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout selection changed.");
    const head = proveAdoptedBranch(stored, branch);
    const at = new Date(log.now()).toISOString();
    instances.upsert({
      ...stored,
      taskBranch: branch,
      updatedAt: at,
      lastVerifiedAt: at,
      lastVerifiedHead: head,
    });
    const count = request.followHistory(stored, branch);
    const reread = getBoundWorkspace(workspaceId, correlationId);
    if (reread?.instance.lastVerifiedHead !== head)
      throw new TaskWorkspaceError("POINTER_DRIFT", "The local checkout could not be verified.");
    return count;
  });
  logWorkspaceLifecycle(log, {
    operation: "verify-head",
    outcome: "reconciled",
    workspaceId,
    taskId,
    correlationId,
    attempt: 1,
    durationMs: Math.max(0, log.now() - started),
    worktreeCount: 0,
    reboundTaskCount: count,
  });
}

function prepareGitWindowBranchFollow(
  request: LocalCheckoutBranchFollow,
  services: LocalBranchFollowServices,
): (() => void) | undefined {
  const previous = services.instances
    .listByRepository(deriveRepositoryId(request.root))
    .find(
      (instance) =>
        instance.executionLocation === "local" &&
        instance.workspaceKind !== "folder" &&
        instance.repositoryRoot === request.root,
    );
  if (previous === undefined || previous.taskBranch === request.branch) return undefined;
  // Only an already-verified task branch may follow. An earlier external checkout change still
  // belongs to the person to confirm, even when Git is now asked to switch to a third branch.
  if (services.getBoundWorkspace(previous.workspaceId, request.correlationId) === undefined)
    return undefined;
  return (): void => {
    followGitWindowBranch(request, previous, services);
  };
}

function logInvalidatedLocalWorkspace(
  activityLog: WorkspaceActivityLogSeam,
  workspaceId: string,
  correlationId: string | undefined,
  startedAt: number,
  driftCause: WorkspaceDriftCause,
  cause?: unknown,
): void {
  const error =
    cause === undefined
      ? new TaskWorkspaceError("POINTER_DRIFT", "The local checkout binding changed.")
      : new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "The local checkout is unavailable.", [], {
          cause,
        });
  logWorkspaceLifecycle(activityLog, {
    operation: "activate",
    outcome: error.outcome,
    workspaceId,
    taskId: `coding-workbench-local-${workspaceId.slice(LOCAL_PREFIX.length, LOCAL_PREFIX.length + 16)}`,
    correlationId,
    attempt: 1,
    durationMs: Math.max(0, Date.now() - startedAt),
    worktreeCount: 0,
    errorCode: error.code,
    driftCause,
    error,
  });
}

function setActiveWithLocal(
  request: SetActiveWorkspaceRequest,
  managed: WorkspaceLifecycleService,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getActive: (correlationId?: string) => ActiveWorkspaceView | undefined,
  activityLog: LocalCheckoutEvidenceDeps,
): Promise<ActiveWorkspaceView> {
  const instance = instances.getById(request.workspaceId);
  if (instance?.executionLocation !== "local") return managed.setActive(request);
  if (request.acquireLock)
    throw new TaskWorkspaceError(
      "LOCK_CONTENTION",
      "Local checkouts do not acquire managed locks.",
    );
  // The write guard's last check: nothing awaits between it and the in-place selection.
  request.admit?.(
    instance.workspaceKind === "folder"
      ? { kind: "pointer" }
      : {
          kind: "local-checkout",
          root: instance.repositoryRoot,
          branch: instance.taskBranch,
          checkoutRelease: request.checkoutRelease,
        },
  );
  const selection = {
    root: instance.repositoryRoot,
    requestedBy: request.requestedBy,
    expectedWorkspaceId: request.workspaceId,
    preserveCheckout: request.preserveCheckout,
    placeChosen: request.placeChosen,
    ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
  };
  const deps = [store, instances, pointerStore, getActive, activityLog] as const;
  return Promise.resolve(
    instance.workspaceKind === "folder"
      ? selectFolderWorkspace(selection, ...deps)
      : selectLocalCheckout({ ...selection, branch: instance.taskBranch }, ...deps),
  );
}

interface LocalInvalidationLogger {
  readonly record: (
    pointer: NonNullable<ReturnType<ActiveWorkspacePointerStore["get"]>>,
    correlationId: string | undefined,
    startedAt: number,
    driftCause: WorkspaceDriftCause,
    cause?: unknown,
  ) => void;
  readonly clear: () => void;
}

const MAX_LOGGED_CORRELATIONS = 16;

// An uncorrelated refusal adds nothing once any line exists for the pointer; a correlated one is
// new unless that exact correlation was logged. Past the bound nothing more is logged.
function alreadyLogged(logged: ReadonlySet<string>, correlationId: string | undefined): boolean {
  if (logged.size >= MAX_LOGGED_CORRELATIONS) return true;
  return correlationId === undefined ? logged.size > 0 : logged.has(correlationId);
}

function createLocalInvalidationLogger(
  activityLog: WorkspaceActivityLogSeam,
): LocalInvalidationLogger {
  let lastInvalidatedPointer: string | null = null;
  // The correlation ids already logged for this pointer. A refusal under a new correlation (the
  // start's own request, after a UI pre-read logged the drift under the route's) is a different
  // fact to a reader; polling repeats one correlation or none and stays suppressed. Bounded so a
  // stream of distinct ids cannot grow it or flood the log.
  const loggedCorrelations = new Set<string>();
  const record = (
    pointer: NonNullable<ReturnType<ActiveWorkspacePointerStore["get"]>>,
    correlationId: string | undefined,
    startedAt: number,
    driftCause: WorkspaceDriftCause,
    cause?: unknown,
  ): void => {
    const key = `${pointer.workspaceId}\0${pointer.updatedAt}`;
    const correlated = correlationId !== undefined && correlationId !== UNKNOWN_CORRELATION_ID;
    const sameKey = lastInvalidatedPointer === key;
    if (!sameKey) loggedCorrelations.clear();
    if (sameKey && alreadyLogged(loggedCorrelations, correlated ? correlationId : undefined))
      return;
    lastInvalidatedPointer = key;
    loggedCorrelations.add(correlated ? correlationId : "");
    logInvalidatedLocalWorkspace(
      activityLog,
      pointer.workspaceId,
      correlationId,
      startedAt,
      driftCause,
      cause,
    );
  };
  return {
    record,
    clear: (): void => {
      lastInvalidatedPointer = null;
      loggedCorrelations.clear();
    },
  };
}

function isInPlacePointer(workspaceId: string): boolean {
  return workspaceId.startsWith(LOCAL_PREFIX) || workspaceId.startsWith(FOLDER_PREFIX);
}

function inPlaceView(
  store: UiStore,
  instances: WorkspaceInstanceStore,
  workspaceId: string,
  correlationId: string | undefined,
): InPlaceViewResult {
  return workspaceId.startsWith(FOLDER_PREFIX)
    ? folderView(store, instances, workspaceId, correlationId)
    : localView(store, instances, workspaceId, correlationId);
}

/**
 * Reads the active workspace: an in-place checkout or folder from the pointer, otherwise the
 * managed one. An in-place pointer whose checkout no longer holds reads as no workspace, and the
 * reason is logged once per pointer.
 */
function activeViewReader(
  managed: WorkspaceLifecycleService,
  pointerStore: ActiveWorkspacePointerStore,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  activityLog: LocalCheckoutEvidenceDeps,
): (correlationId?: string) => ActiveWorkspaceView | undefined {
  const invalidationLogger = createLocalInvalidationLogger(activityLog);
  return (correlationId?: string): ActiveWorkspaceView | undefined => {
    const pointer = pointerStore.get();
    if (pointer === undefined || !isInPlacePointer(pointer.workspaceId)) {
      invalidationLogger.clear();
      return managed.getActive(correlationId);
    }
    const startedAt = Date.now();
    let result: InPlaceViewResult;
    try {
      result = inPlaceView(store, instances, pointer.workspaceId, correlationId);
    } catch (cause) {
      invalidationLogger.record(pointer, correlationId, startedAt, "inspection-failed", cause);
      return undefined;
    }
    if ("cause" in result) {
      invalidationLogger.record(pointer, correlationId, startedAt, result.cause);
      return undefined;
    }
    invalidationLogger.clear();
    return { ...result.view, pointer };
  };
}

/** Prove the run's workspace directly. This path cannot redirect or clear a Workbench selection. */
function boundViewReader(
  managed: WorkspaceLifecycleService,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  activityLog: LocalCheckoutEvidenceDeps,
): NonNullable<WorkspaceLifecycleService["getBoundWorkspace"]> {
  return (workspaceId, correlationId): BoundWorkspaceView | undefined => {
    if (!isInPlacePointer(workspaceId))
      return managed.getBoundWorkspace?.(workspaceId, correlationId);
    const startedAt = activityLog.now();
    let result: InPlaceViewResult;
    try {
      result = inPlaceView(store, instances, workspaceId, correlationId);
    } catch (cause) {
      logInvalidatedLocalWorkspace(
        activityLog,
        workspaceId,
        correlationId,
        startedAt,
        "inspection-failed",
        cause,
      );
      throw cause;
    }
    if ("cause" in result) {
      logInvalidatedLocalWorkspace(
        activityLog,
        workspaceId,
        correlationId,
        startedAt,
        result.cause,
      );
      return undefined;
    }
    return result.view;
  };
}

export function withLocalCheckout(
  managed: WorkspaceLifecycleService,
  pointerStore: ActiveWorkspacePointerStore,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  activityLog: LocalCheckoutEvidenceDeps,
): LocalCheckoutLifecycle {
  const getActive = activeViewReader(managed, pointerStore, store, instances, activityLog);
  const getBoundWorkspace = boundViewReader(managed, store, instances, activityLog);
  const branchFollow = { instances, pointer: pointerStore, getBoundWorkspace, log: activityLog };
  return {
    ...managed,
    // Local and folder selections write this pointer, so its observers are the binding's observers.
    onBindingChange: pointerStore.onBindingChange,
    activeWorkspaceId: (): string | undefined => pointerStore.get()?.workspaceId,
    activeRepositoryRoot: (): string | undefined => {
      const pointer = pointerStore.get();
      if (pointer === undefined || !isInPlacePointer(pointer.workspaceId)) {
        return managed.activeRepositoryRoot();
      }
      return instances.getById(pointer.workspaceId)?.repositoryRoot;
    },
    list: (repositoryRoot): readonly WorkspaceInstance[] =>
      managed.list(repositoryRoot).filter((instance) => instance.executionLocation !== "local"),
    listAll: (): readonly WorkspaceInstance[] =>
      managed.listAll().filter((instance) => instance.executionLocation !== "local"),
    selectable: (workspaceId): boolean => instances.getById(workspaceId) !== undefined,
    getActive,
    getBoundWorkspace,
    setActive: (request): Promise<ActiveWorkspaceView> =>
      setActiveWithLocal(request, managed, store, instances, pointerStore, getActive, activityLog),
    admitTaskBranch: (workspaceId): TaskBranchAdmission =>
      admitLocalTaskBranch(instances, workspaceId),
    adoptTaskBranch: (request): BoundWorkspaceView =>
      adoptLocalTaskBranch(request, instances, pointerStore, getBoundWorkspace),
    prepareLocalCheckoutBranchFollow: (request) =>
      prepareGitWindowBranchFollow(request, branchFollow),
    prepareLocalSelection: proveGitAnswers,
    assertOwnFolder: pointerStore.assertOwnFolder,
    verifyLocalSelection: (request, workspaceId): void => {
      verifyLocalSelection(store, request, workspaceId);
    },
    selectLocal: (request): ActiveWorkspaceView =>
      selectLocalCheckout(request, store, instances, pointerStore, getActive, activityLog),
    selectFolder: (request): ActiveWorkspaceView =>
      selectFolderWorkspace(request, store, instances, pointerStore, getActive, activityLog),
  };
}
