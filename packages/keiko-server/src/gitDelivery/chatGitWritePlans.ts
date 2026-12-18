import {
  type ChatGitChangeKind,
  type ChatGitWriteApprovalPreview,
  type ChatGitWriteOperation,
  CHAT_GIT_DESTINATION_MAX_CHARS,
  isChatGitBranchName,
  isChatGitPullRequestNumber,
  isChatGitPullStrategy,
  isChatGitRemoteName,
  isChatGitStartPoint,
  type ChatGitPullStrategy,
  markedCharacter,
  messageWithHiddenCharactersMarked,
  withHiddenCharactersMarked,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import { validateGitCommitMessage } from "@oscharko-dev/keiko-contracts/runtime/git-commit-policy";
import type {
  GitDeliveryBlockReason,
  GitDeliveryExecutionErrorCode,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { GitPreflightFindingCode } from "@oscharko-dev/keiko-contracts/runtime/git-preflight";
import type {
  GitSyncBlockReason,
  GitSyncOperation,
  GitSyncOutcome,
  GitSyncPreview,
} from "@oscharko-dev/keiko-contracts/runtime/git-sync";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { dirname, join } from "node:path";
import { domainToASCII } from "node:url";
import {
  ambiguousRemoteAuthority,
  GIT_BASE_ARGS,
  createGitProcessRunner,
  defaultGitProcessRunner,
  gitWorktreeWriteRunner,
  isAdmittedPushDestination,
  networkGitEnv,
} from "@oscharko-dev/keiko-git";
import {
  GIT_INDEX_UNMERGED,
  GitWorktreeReadError,
  readGitFetchRemoteUrl,
  readGitPushRemoteUrls,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type {
  GitMutationCommand,
  GitMutationFailureCategory,
  GitMutationLifecycleResult,
  GitPublishLifecycleResult,
  GitPublishRejectionReason,
  GitPushCommand,
  GitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools";
import { isDenied, isWithinWorkspace } from "@oscharko-dev/keiko-workspace";
import {
  gitOperationInProgressKind,
  type GitOperationInProgressKind,
} from "@oscharko-dev/keiko-workspace/internal/git-index";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { UiHandlerDeps } from "../deps.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import type { GitProcessRunner } from "../gitRoutes.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";
import type { GitDeliveryApprovalBinding } from "./approvalStore.js";
import {
  planChatGitStage,
  readChatGitCommitIndex,
  type ChatGitCommitIndex,
} from "./chatGitStagePlan.js";
import type { GitWriteApproval } from "./chatGitWriteApproval.js";
import { resolveGovernedCommitMessagePolicyDecision } from "./commitPolicySettings.js";
import {
  executeGovernedMutation,
  governedMutationRefusal,
  readStagedConflictMarkerFileCountFor,
  readWorktreeSnapshotFor,
  type GitDeliveryExecutionSeams,
} from "./execution.js";
import { executeGovernedPublish, governedPublishRefusal } from "./pushExecution.js";
import {
  gitRepositoryInitializationBlocker,
  initializeGitRepository,
  type InitializationOutcome,
} from "./repositoryInitializationRoutes.js";
import { plannedUpstream, readPullUpstream, type ReviewedUpstream } from "./syncDestinationPin.js";
import {
  fetchedPullRequestHead,
  ownedPullRequestRef,
  pullRequestRefspec,
  removeOwnedPullRequestRef,
} from "./pullRequestFetchHead.js";
import { PULL_REQUEST_SWITCH_TIMEOUT_MS, switchToPullRequestBranch } from "./pullRequestSwitch.js";
import { stoppedPullReport } from "./syncPullRecovery.js";
import { ignoredFileWouldBeWritten } from "./syncIntegration.js";
import { persistGitSyncResult } from "./syncEvidence.js";
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  buildSyncPreview,
  connectedSyncAddress,
  runSyncExecute,
  syncRemote,
  type SyncExecuteResult,
  type GitDeliverySyncSeams,
} from "./syncExecution.js";

/** The closed result of one Chat Git write; `reason` is the owning layer's closed vocabulary. */
/**
 * The reasons the planner names itself. Every other reason keeps its owner's closed type, so a
 * reason the `chat.git.write` line does not declare fails to compile here or its vocabulary test.
 */
export const CHAT_GIT_PLAN_REASONS = [
  "approval-required",
  "authority-denied",
  "branch-created-switch-failed",
  "branch-exists",
  "cherry-pick-in-progress",
  "changed-since-review",
  "checkout-timed-out",
  "destination-ambiguous",
  "destination-not-allowed",
  "destination-too-long",
  "detached-head",
  "ignored-file-overwrite",
  "intent-to-add-staged",
  "merge-in-progress",
  "message-policy",
  "no-changes-to-stage",
  "no-remote",
  "nothing-staged",
  "nothing-staged-to-unstage",
  "operation-in-progress",
  "output-truncated",
  "path-not-found",
  "protected-paths-staged",
  "pull-abort-failed",
  "pull-conflicts",
  "pull-request-not-found",
  "rebase-in-progress",
  "revert-in-progress",
  "start-point-not-found",
  "some-paths-not-staged",
  "some-paths-unchanged",
  "turn-aborted",
  "unavailable",
  "unborn-head",
  "unrepresentable-path",
  "unresolved-conflict-markers",
  "unresolved-conflicts",
] as const;
type ChatGitPlanReason = (typeof CHAT_GIT_PLAN_REASONS)[number];

/** Every reason a planned Chat Git write can settle with, each from its owner's closed type. */
export type ChatGitWriteReason =
  | ChatGitPlanReason
  | GitPreflightFindingCode
  | GitDeliveryBlockReason
  | GitDeliveryExecutionErrorCode
  | GitMutationFailureCategory
  | GitSyncOutcome
  | GitSyncBlockReason
  | GitPublishRejectionReason
  | InitializationOutcome;

export interface ChatGitWriteResult {
  readonly outcome: "completed" | "blocked" | "failed";
  readonly reason?: ChatGitWriteReason;
  /** Files the result names instead of the plan's own, such as the files of a pull conflict. */
  readonly paths?: readonly string[];
  /** The number of files the result concerns when it is not the plan's own, such as a conflict's. */
  readonly pathCount?: number;
}

/** A write ready for the person's decision: the governed steps it runs and what it shows. */
export interface ChatGitWritePlan {
  readonly bindings: readonly GitDeliveryApprovalBinding[];
  readonly preview: Omit<ChatGitWriteApprovalPreview, "effectDigest">;
  readonly run: (approval: GitWriteApproval) => Promise<ChatGitWriteResult>;
}

/** Refused before anyone is asked: invalid arguments, or a state the write cannot run from. */
export interface ChatGitWriteRefusal {
  readonly refused: "invalid" | "blocked";
  readonly reason?: ChatGitWriteReason;
}

export interface ChatGitWriteContext {
  readonly deps: UiHandlerDeps;
  readonly workspace: WorkspaceInfo;
  readonly fs: WorkspaceFs;
  readonly signal: AbortSignal;
  readonly correlationId: string;
  readonly current: () => boolean;
  /** The run identity of the Chat's authority, which every delivery approval is bound to. */
  readonly run: { readonly runId: string; readonly envelopeDigest: string };
}

type Args = Readonly<Record<string, unknown>>;
type Planned = ChatGitWritePlan | ChatGitWriteRefusal;

const INVALID: ChatGitWriteRefusal = { refused: "invalid" };

function execution(context: ChatGitWriteContext): GitDeliveryExecutionSeams {
  return { activityLog: context.deps.activityLog, signal: context.signal };
}

function binding(
  context: ChatGitWriteContext,
  operation: GitDeliveryApprovalBinding["operation"],
  command: unknown,
): GitDeliveryApprovalBinding {
  return { projectId: context.workspace.root, operation, command, ...context.run };
}

function snapshot(context: ChatGitWriteContext): Promise<GitWorktreeSnapshot> {
  return readWorktreeSnapshotFor(
    context.workspace,
    execution(context),
    Date.now,
    context.correlationId,
  );
}

/**
 * A merge, cherry-pick or revert in progress, a detached HEAD or an index with unresolved conflicts
 * leaves no change a card can bind, so the write is refused before anyone is asked. An unreadable
 * sequencer state throws, as the kernel refuses it too.
 */
async function indexStateRefusal(
  context: ChatGitWriteContext,
): Promise<ChatGitWriteReason | undefined> {
  const inProgress = await operationRefusal(context);
  if (inProgress !== undefined) return inProgress;
  const state = await planningSnapshot(context);
  if (isRefusal(state)) return state.reason;
  return state.headDetached ? "detached-head" : undefined;
}

// The reason names the operation, so the person reads which one is waiting and how to go on.
const OPERATION_REASONS = {
  merge: "merge-in-progress",
  rebase: "rebase-in-progress",
  "cherry-pick": "cherry-pick-in-progress",
  revert: "revert-in-progress",
} as const satisfies Readonly<Record<GitOperationInProgressKind, ChatGitPlanReason>>;

/** The merge, rebase, cherry-pick or revert in progress, as the reason a write is refused for it. */
async function operationRefusal(
  context: ChatGitWriteContext,
): Promise<ChatGitPlanReason | undefined> {
  const kind = await gitOperationInProgressKind(context.workspace.root);
  return kind === undefined ? undefined : OPERATION_REASONS[kind];
}

const UNRESOLVED_CONFLICTS: ChatGitWriteRefusal = {
  refused: "blocked",
  reason: "unresolved-conflicts",
};

/**
 * The repository as every planner reads it: an index with unresolved conflicts is refused before
 * anyone is asked, never reported as a failure after the approval.
 */
async function planningSnapshot(
  context: ChatGitWriteContext,
): Promise<GitWorktreeSnapshot | ChatGitWriteRefusal> {
  try {
    return await snapshot(context);
  } catch (error) {
    if (error instanceof Error && error.message === GIT_INDEX_UNMERGED) return UNRESOLVED_CONFLICTS;
    throw error;
  }
}

function isRefusal(value: GitWorktreeSnapshot | ChatGitWriteRefusal): value is ChatGitWriteRefusal {
  return "refused" in value;
}

function mutationResult(lifecycle: GitMutationLifecycleResult): ChatGitWriteResult {
  const { outcome } = lifecycle;
  switch (outcome.status) {
    case "succeeded":
      return { outcome: "completed" };
    case "approval-required":
      return { outcome: "blocked", reason: "approval-required" };
    case "blocked":
      return {
        outcome: "blocked",
        reason:
          outcome.category === "policy-block"
            ? outcome.blockReason
            : (outcome.findings[0]?.code ?? outcome.category),
      };
    default:
      return {
        outcome: "failed",
        reason: outcome.executionResult.errorCode ?? outcome.category,
      };
  }
}

async function mutateStep(
  context: ChatGitWriteContext,
  command: GitMutationCommand,
  claim: GitWriteApproval["approvals"][number] | undefined,
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  if (claim === undefined || !approval.current())
    return { outcome: "blocked", reason: "authority-denied" };
  const seams = {
    ...execution(context),
    beforeIndexUpdate: approval.current,
    beforeCommitRefUpdate: approval.current,
  };
  return mutationResult(
    await executeGovernedMutation(
      command,
      claim,
      context.workspace,
      context.deps,
      seams,
      context.correlationId,
    ),
  );
}

// Every step runs through the kernel's gates in turn. A later step that does not complete leaves
// the earlier ones done, so the result says so when the plan names that state.
async function mutateSteps(
  context: ChatGitWriteContext,
  { commands, laterStepReason }: Pick<MutationSteps, "commands" | "laterStepReason">,
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  for (const [index, command] of commands.entries()) {
    const result = await mutateStep(context, command, approval.approvals[index], approval);
    if (result.outcome === "completed") continue;
    return index > 0 && laterStepReason !== undefined
      ? { outcome: result.outcome, reason: laterStepReason }
      : result;
  }
  return { outcome: "completed" };
}

interface MutationSteps {
  readonly operation: ChatGitWriteOperation;
  readonly commands: readonly [GitMutationCommand, ...GitMutationCommand[]];
  readonly preview: Omit<ChatGitWriteApprovalPreview, "effectDigest" | "operation">;
  /** What a later step that does not complete leaves behind, as the result's reason. */
  readonly laterStepReason?: ChatGitPlanReason;
}

// A write the kernel's preflight or policy gate would refuse is refused before the person is asked,
// never after the approval (#4615): a commit on a protected branch names that rule up front. Only
// the first step is checked against the repository as it is now; a later step runs from the state
// the earlier one leaves behind, and the kernel's gates still run for every step.
async function mutationPlan(
  context: ChatGitWriteContext,
  steps: MutationSteps,
  current?: GitWorktreeSnapshot,
): Promise<Planned> {
  const { operation, commands, preview } = steps;
  const state = current ?? (await planningSnapshot(context));
  if (isRefusal(state)) return state;
  const reason = governedMutationRefusal(commands[0], state, execution(context));
  if (reason !== undefined) return { refused: "blocked", reason };
  const kind = operation === "git.commit" ? "commit" : "local-mutation";
  return {
    bindings: commands.map((command) => binding(context, kind, command)),
    preview: { operation, ...preview },
    run: (approval) => mutateSteps(context, steps, approval),
  };
}

function requestedPaths(args: Args): readonly string[] | undefined {
  const { paths, all } = args;
  if (all === true) return paths === undefined ? ["."] : undefined;
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  const admitted = paths.filter(isRootRelativeFileIdentifier);
  return admitted.length === paths.length ? admitted : undefined;
}

// Only a path Keiko may use, whose folder lies inside the connected folder (no link leads out of
// it), can be missing or have nothing to stage or unstage; any other path stays an invalid request
// (#4615). The whole folder (".") is its own folder.
function requestedPath(
  context: ChatGitWriteContext,
  path: string,
): "present" | "missing" | "unusable" {
  const { fs, workspace } = context;
  const target = path === "." ? workspace.root : join(workspace.root, path);
  const folder = path === "." ? workspace.root : dirname(target);
  if (isDenied(path) || !fs.exists(folder)) return "unusable";
  if (!isWithinWorkspace(fs.realPath(workspace.root), fs.realPath(folder))) return "unusable";
  return fs.exists(target) ? "present" : "missing";
}

const SELECTION_REASONS = {
  "git.stage": {
    "nothing-selected": "no-changes-to-stage",
    "partly-selected": "some-paths-unchanged",
  },
  "git.unstage": {
    "nothing-selected": "nothing-staged-to-unstage",
    "partly-selected": "some-paths-not-staged",
  },
} as const;

function selectionRefused(
  context: ChatGitWriteContext,
  operation: "git.stage" | "git.unstage",
  requested: readonly string[],
  refusal: "nothing-selected" | "partly-selected",
): Planned {
  const paths = new Set(requested.map((path) => requestedPath(context, path)));
  if (paths.has("unusable")) return INVALID;
  if (paths.has("missing")) return { refused: "blocked", reason: "path-not-found" };
  return { refused: "blocked", reason: SELECTION_REASONS[operation][refusal] };
}

async function planIndex(
  context: ChatGitWriteContext,
  operation: "git.stage" | "git.unstage",
  args: Args,
): Promise<Planned> {
  const requested = requestedPaths(args);
  if (requested === undefined) return INVALID;
  const state = await indexStateRefusal(context);
  if (state !== undefined) return { refused: "blocked", reason: state };
  const { workspace, signal, correlationId, deps } = context;
  const command = await planChatGitStage(
    {
      context: { workspace, signal, correlationId },
      execution: execution(context),
      fs: context.fs,
      current: context.current,
    },
    operation === "git.stage" ? "stage" : "unstage",
    requested,
  );
  if (command === "nothing-selected" || command === "partly-selected")
    return selectionRefused(context, operation, requested, command);
  if (command === "output-truncated" || command === "unrepresentable-path")
    return { refused: "blocked", reason: command };
  if (command === undefined || command.pathspecs.some((path) => deps.redactor(path) !== path))
    return INVALID;
  const paths = command.pathspecs;
  return mutationPlan(context, {
    operation,
    commands: [command],
    preview: { paths: shownPaths(paths), pathCount: paths.length },
  });
}

const NO_PATHS = { paths: [], pathCount: 0 } as const;

/**
 * The paths a card lists, up to its bound: a character that would hide, reorder or imitate part of
 * a name shows as a mark naming its code point, so two files never read as the same one. The card
 * says how many files the change takes when it lists fewer.
 */
function shownPaths(paths: readonly string[]): readonly string[] {
  return paths
    .slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS)
    .map((path) => withHiddenCharactersMarked(path));
}

// The commit card marks each listed file and counts every deletion, listed or not, so a person sees
// that the commit removes a file before approving it.
function commitChanges(
  index: ChatGitCommitIndex,
): Pick<ChatGitWriteApprovalPreview, "paths" | "pathCount" | "changeKinds" | "deletedCount"> {
  const listed = index.staged.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS);
  const added = new Set(index.added);
  const deleted = new Set(index.deleted);
  const kind = (path: string): ChatGitChangeKind => {
    if (deleted.has(path)) return "deleted";
    return added.has(path) ? "added" : "modified";
  };
  return {
    paths: shownPaths(listed),
    pathCount: index.staged.length,
    changeKinds: listed.map(kind),
    deletedCount: deleted.size,
  };
}

async function planBranch(
  context: ChatGitWriteContext,
  operation: "git.branch-create" | "git.branch-switch",
  args: Args,
): Promise<Planned> {
  const branchName = args.branch;
  if (!isChatGitBranchName(branchName)) return INVALID;
  if (args.startPoint !== undefined && !isChatGitStartPoint(args.startPoint)) return INVALID;
  const inProgress = await operationRefusal(context);
  if (inProgress !== undefined) return { refused: "blocked", reason: inProgress };
  if (operation === "git.branch-switch")
    return mutationPlan(context, {
      operation,
      commands: [{ kind: "branch-switch", branchName }],
      preview: { ...NO_PATHS, branch: branchName },
    });
  return planBranchCreate(context, branchName, args.startPoint);
}

/**
 * The commit a revision names, or undefined when it names none. Git reads it after
 * `--end-of-options`, so it can never be taken as an option, and only a commit is accepted.
 */
async function resolveCommit(
  context: ChatGitWriteContext,
  revision: string,
): Promise<string | undefined> {
  const root = context.workspace.root;
  const log = context.deps.activityLog ?? processServerLogSink();
  const runner = observedGitRunner(defaultGitProcessRunner, log, context.correlationId);
  const result = await runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      root,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${revision}^{commit}`,
    ],
    {
      cwd: root,
      maxBytes: 1_024,
      timeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
      abortSignal: context.signal,
      // A name that is no commit exits 1: the answer, not a failed run.
      expectedExitCodes: [1],
    },
  );
  const sha = result.exitCode === 0 ? result.stdout.trim() : "";
  return isGitObjectId(sha) ? sha : undefined;
}

const ABBREVIATED_OBJECT_ID = /^[0-9a-f]{4,64}$/iu;

/**
 * The commit a start point names, or undefined when it names none. The name was admitted as a safe
 * branch, remote-tracking branch or commit name and is read as the branch it says first, then as a
 * remote-tracking branch, then as a tag, then as a commit id (full or abbreviated), so a tag of the
 * same name never stands in for the branch the person named.
 */
async function resolveStartPoint(
  context: ChatGitWriteContext,
  startPoint: string,
): Promise<string | undefined> {
  const candidates = [
    `refs/heads/${startPoint}`,
    `refs/remotes/${startPoint}`,
    `refs/tags/${startPoint}`,
    // A full or abbreviated commit id; Git refuses an abbreviation that names several objects.
    ...(ABBREVIATED_OBJECT_ID.test(startPoint) ? [startPoint] : []),
  ];
  return await firstResolved(context, candidates);
}

/** The commit of the first candidate that resolves, tried in order. */
async function firstResolved(
  context: ChatGitWriteContext,
  candidates: readonly string[],
): Promise<string | undefined> {
  const [candidate, ...rest] = candidates;
  if (candidate === undefined) return undefined;
  return (await resolveCommit(context, candidate)) ?? (await firstResolved(context, rest));
}

/**
 * The branch creation: from the current branch's own commit it names that branch as its base; from
 * a start point or a detached HEAD it starts at a revision, and the base only labels it.
 */
function branchCreateCommand(
  branchName: string,
  start: string,
  startPoint: string | undefined,
  currentBranch: string | undefined,
): GitMutationCommand {
  const base = startPoint === undefined ? currentBranch : undefined;
  return {
    kind: "branch-create",
    branchName,
    baseBranchName: base ?? startPoint ?? "HEAD",
    startPointRefHash: start,
    ...(base === undefined ? { startPointKind: "revision" as const } : {}),
  };
}

/**
 * Creates a branch and switches to it. It starts at the current commit, also on a detached HEAD
 * (the way to save work done there), or at a named start point: a branch, remote-tracking branch
 * or commit.
 */
async function planBranchCreate(
  context: ChatGitWriteContext,
  branchName: string,
  startPoint: string | undefined,
): Promise<Planned> {
  const current = await planningSnapshot(context);
  if (isRefusal(current)) return current;
  const head = current.headSha;
  if (head === undefined) return { refused: "blocked", reason: "unborn-head" };
  if (current.existingLocalBranchNames.includes(branchName))
    return { refused: "blocked", reason: "branch-exists" };
  const start = startPoint === undefined ? head : await resolveStartPoint(context, startPoint);
  if (start === undefined) return { refused: "blocked", reason: "start-point-not-found" };
  const create = branchCreateCommand(branchName, start, startPoint, current.currentBranchName);
  return mutationPlan(
    context,
    {
      operation: "git.branch-create",
      commands: [create, { kind: "branch-switch", branchName }],
      preview: {
        ...NO_PATHS,
        branch: branchName,
        revision: start,
        ...(startPoint === undefined ? {} : { startPoint }),
      },
      laterStepReason: "branch-created-switch-failed",
    },
    current,
  );
}

/** The commit rules a commit must still meet when it runs: message policy, no conflict markers. */
async function commitGuard(
  context: ChatGitWriteContext,
  message: string,
): Promise<ChatGitPlanReason | undefined> {
  const { deps, workspace } = context;
  const { policy } = await resolveGovernedCommitMessagePolicyDecision(
    deps,
    workspace.root,
    undefined,
    context.correlationId,
  );
  if (!validateGitCommitMessage(message, policy).ok) return "message-policy";
  const markers = await readStagedConflictMarkerFileCountFor(
    workspace,
    execution(context),
    Date.now,
    context.correlationId,
  );
  return markers > 0 ? "unresolved-conflict-markers" : undefined;
}

/**
 * What the commit would take, every file of it one the card may name: a staged file the card cannot
 * show (one Keiko may not read, or a name the credential floor would alter) would still go into the
 * commit, so the commit is refused instead of reviewed with a partial list. A card lists up to its
 * bound of files and says how many the commit takes.
 */
async function reviewableCommitIndex(
  context: ChatGitWriteContext,
): Promise<ChatGitCommitIndex | ChatGitWriteReason> {
  const state = await indexStateRefusal(context);
  if (state !== undefined) return state;
  const { workspace, signal, correlationId, deps } = context;
  const index = await readChatGitCommitIndex({
    context: { workspace, signal, correlationId },
    execution: execution(context),
  });
  // A branch name Keiko cannot bind safely: the repository is not one this card can describe.
  if (index === undefined) return "unavailable";
  // What the card cannot show is named first: with only such a file staged, the commit would still
  // take it, so "nothing staged" would be false.
  if (index.unrepresentableStagedCount > 0) return "unrepresentable-path";
  if (index.hiddenStagedCount > 0 || index.staged.some((path) => deps.redactor(path) !== path))
    return "protected-paths-staged";
  if (index.staged.length === index.intentToAddCount) return "nothing-staged";
  return index.intentToAddCount > 0 ? "intent-to-add-staged" : index;
}

// The commit is bound to the exact HEAD, branch and index the person reviewed: anything staged or
// moved while the card was open makes the kernel refuse it. The rules run again after the decision.
async function planCommit(context: ChatGitWriteContext, args: Args): Promise<Planned> {
  const { message } = args;
  // Git cannot record a NUL in a commit message, and the kernel refuses one after the approval.
  if (typeof message !== "string" || message.trim().length === 0 || message.includes("\0"))
    return INVALID;
  const index = await reviewableCommitIndex(context);
  if (typeof index === "string") return { refused: "blocked", reason: index };
  const guard = await commitGuard(context, message);
  if (guard !== undefined) return { refused: "blocked", reason: guard };
  const { verified } = index;
  const command: GitMutationCommand = { kind: "commit", message, allowEmpty: false, verified };
  const plan = await mutationPlan(context, {
    operation: "git.commit",
    commands: [command],
    preview: {
      ...commitChanges(index),
      branch: verified.branchName,
      message: messageWithHiddenCharactersMarked(message),
    },
  });
  if (isChatGitWriteRefusal(plan)) return plan;
  return {
    ...plan,
    run: async (approval): Promise<ChatGitWriteResult> => {
      const blocked = await commitGuard(context, message);
      return blocked === undefined ? plan.run(approval) : { outcome: "blocked", reason: blocked };
    },
  };
}

function syncSeams(context: ChatGitWriteContext): GitDeliverySyncSeams {
  const { deps } = context;
  return {
    correlationId: context.correlationId,
    activityLog: deps.activityLog,
    abortSignal: context.signal,
    githubCredentialWebUrls: deps.githubConnections?.listNativeSyncWebUrls,
    githubNativeSync: deps,
  };
}

const SYNC_COMPLETED = new Set(["succeeded", "up-to-date"]);
const CHANGED_SINCE_REVIEW: ChatGitWriteResult = {
  outcome: "blocked",
  reason: "changed-since-review",
};

function syncPreview(
  operation: "git.fetch" | "git.pull",
  before: GitSyncPreview,
  remoteAlias: string,
  strategy: ChatGitPullStrategy | undefined,
  upstream: ReviewedUpstream | undefined,
): Omit<ChatGitWriteApprovalPreview, "effectDigest"> {
  const branch = operation === "git.pull" ? before.branch : undefined;
  return {
    operation,
    ...NO_PATHS,
    ...(branch === undefined ? {} : { branch }),
    remote: remoteAlias,
    // The branch that comes in: what the pull merges, as the branch tracks it now.
    ...(operation === "git.pull" && upstream !== undefined ? { upstream: upstream.name } : {}),
    ...(strategy === undefined ? {} : { strategy }),
  };
}

interface SyncRun {
  readonly kind: GitSyncOperation;
  readonly remote: string | undefined;
  readonly reviewed: GitSyncPreview;
  readonly seams: GitDeliverySyncSeams;
  /** The remote the card named and the fetch address it showed for it. */
  readonly destination: { readonly remoteAlias: string; readonly urls: readonly string[] };
  /** The upstream a pull's card showed and the remote branch it names; none for a fetch. */
  readonly upstream: ReviewedUpstream | undefined;
  /** How a pull joins a diverged branch; a plain pull only fast-forwards. */
  readonly pullStrategy?: ChatGitPullStrategy;
  /** The one refspec a fetch is limited to: a pull request's head. */
  readonly fetchRefspec?: string;
  /** What follows a fetch that settled, such as switching to the branch it brought in. */
  readonly afterFetch?: (approval: GitWriteApproval) => Promise<ChatGitWriteResult>;
}

/**
 * The remote a fetch or pull reads from, and the address its transport reaches, are still the ones
 * the card showed: a pull given no remote follows the branch's configured remote, which the person
 * could re-point while the card was open.
 */
async function sameFetchDestination(
  context: ChatGitWriteContext,
  { remote, seams, destination }: SyncRun,
  now: GitSyncPreview,
): Promise<boolean> {
  const alias = remote ?? (await syncRemote(context.workspace.root, now.branch, seams));
  if (alias !== destination.remoteAlias) return false;
  const urls = await fetchDestinations(context, alias, now, seams);
  const { urls: shown } = destination;
  return (
    Array.isArray(urls) && urls.length === shown.length && urls.every((url, i) => url === shown[i])
  );
}

/** The branch, remote and upstream the card showed are still the ones the sync would use. */
function sameSyncTarget(reviewed: GitSyncPreview, now: GitSyncPreview): boolean {
  return (
    reviewed.branch === now.branch &&
    reviewed.remote === now.remote &&
    reviewed.upstream?.remote === now.upstream?.remote &&
    reviewed.upstream?.branch === now.upstream?.branch
  );
}

/** Why a pull may not start now: the person's own operation first, then a dirty tree. */
async function pullStartRefusal(
  context: ChatGitWriteContext,
  sync: SyncRun,
  dirty: boolean,
): Promise<ChatGitWriteResult | undefined> {
  if (sync.kind !== "pull") return undefined;
  // Only a merge or rebase this pull starts is undone; one the person started stays theirs.
  const inProgress = await operationRefusal(context);
  if (inProgress !== undefined) return { outcome: "blocked", reason: inProgress };
  // A pull that joins a diverged branch starts from a clean tree, so an abort restores it exactly.
  return sync.pullStrategy !== undefined && dirty
    ? { outcome: "blocked", reason: "dirty-worktree" }
    : undefined;
}

async function runSync(
  context: ChatGitWriteContext,
  sync: SyncRun,
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  const { kind, remote, reviewed, seams } = sync;
  const root = context.workspace.root;
  // The preview is read again after the decision, as the sync route reads it right before it runs.
  const before = await buildSyncPreview(kind, root, remote, seams);
  if (!before.executable)
    return { outcome: "blocked", reason: before.blockReason ?? "unavailable" };
  const startRefusal = await pullStartRefusal(context, sync, before.dirty);
  if (startRefusal !== undefined) return startRefusal;
  // A remote re-pointed while the card was open is refused before the network, never fetched from.
  if (!sameSyncTarget(reviewed, before) || !(await sameFetchDestination(context, sync, before)))
    return CHANGED_SINCE_REVIEW;
  const [url] = sync.destination.urls;
  if (url === undefined) return CHANGED_SINCE_REVIEW;
  // Pointed elsewhere after this check, the remote is not read again: Git reaches the reviewed
  // address through a private remote pinned to it, or the run stops before the network.
  const changed = { destination: false };
  const destinationPin = {
    remoteAlias: sync.destination.remoteAlias,
    url,
    upstream: sync.upstream,
    pullStrategy: sync.pullStrategy,
    fetchRefspec: sync.fetchRefspec,
    onChanged: (): void => {
      changed.destination = true;
    },
  };
  const result = await runSyncExecute(
    kind,
    root,
    remote,
    {
      ...seams,
      reserveCheckoutMutation: context.deps.reserveCodingCheckoutMutation,
      beforeRemoteDispatch: approval.current,
      destinationPin,
    },
    before,
  );
  if (changed.destination) return CHANGED_SINCE_REVIEW;
  persistGitSyncResult(context.deps, {
    operation: kind,
    remote,
    workspaceRoot: root,
    before,
    result,
    recordedAtMs: Date.now(),
  });
  return settledSync(sync, result, approval);
}

function settledSync(
  sync: SyncRun,
  result: SyncExecuteResult,
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> | ChatGitWriteResult {
  if (result.conflict !== undefined) return stoppedPullReport(result.conflict, result.outcome);
  // Only a fetch of one pull request's head can miss it; any other missing ref keeps its outcome.
  if (sync.fetchRefspec !== undefined && result.remoteRefMissing === true)
    return { outcome: "blocked", reason: "pull-request-not-found" };
  if (result.outcome === "checkout-busy") return { outcome: "blocked", reason: result.outcome };
  if (!SYNC_COMPLETED.has(result.outcome)) return { outcome: "failed", reason: result.outcome };
  return sync.afterFetch === undefined
    ? { outcome: "completed", reason: result.outcome }
    : sync.afterFetch(approval);
}

interface SyncTarget {
  readonly reviewed: GitSyncPreview;
  /** The remote the card names and whose fetch address it shows. */
  readonly remoteAlias: string;
  /** The remote Git is given: a fetch always names it, a pull keeps its branch's upstream. */
  readonly runRemote: string | undefined;
}

/**
 * Git fetches from the branch's configured remote, else from the only remote, else from `origin`.
 * A fetch names that remote to Git, so the run reads from the remote, and the address, the card
 * showed; a pull needs an upstream and keeps Git's own reading of it.
 */
async function syncTarget(
  context: ChatGitWriteContext,
  kind: GitSyncOperation,
  remote: string | undefined,
  seams: GitDeliverySyncSeams,
): Promise<SyncTarget | ChatGitWriteRefusal> {
  const root = context.workspace.root;
  const first = await buildSyncPreview(kind, root, remote, seams);
  const firstBlock = previewBlock(first);
  if (firstBlock !== undefined) return firstBlock;
  // The configured remote, never the prefix of the remote-tracking ref: a fetch refspec may map the
  // branches of `origin` under any other name.
  const remoteAlias = remote ?? (await syncRemote(root, first.branch, seams));
  if (remoteAlias === undefined || remoteAlias === ".")
    return { refused: "blocked", reason: "no-remote" };
  const runRemote = kind === "fetch" ? remoteAlias : remote;
  if (runRemote === remote) return { reviewed: first, remoteAlias, runRemote };
  const reviewed = await buildSyncPreview(kind, root, runRemote, seams);
  return previewBlock(reviewed) ?? { reviewed, remoteAlias, runRemote };
}

function previewBlock(preview: GitSyncPreview): ChatGitWriteRefusal | undefined {
  if (preview.executable) return undefined;
  return { refused: "blocked", reason: preview.blockReason ?? "unavailable" };
}

/** The address a fetch or pull reaches, in full, for the card and for the run to be held to. */
async function reviewedFetchDestination(
  context: ChatGitWriteContext,
  reviewed: GitSyncPreview,
  remoteAlias: string,
  seams: GitDeliverySyncSeams,
): Promise<
  { readonly destination: SyncRun["destination"]; readonly preview: string } | ChatGitWriteRefusal
> {
  // The person approves a fetch from the address the remote has now, as its transport reaches it.
  const review = reviewDestinations(
    context,
    await fetchDestinations(context, remoteAlias, reviewed, seams),
    "fetch",
  );
  if ("reason" in review) return { refused: "blocked", reason: review.reason };
  return { destination: { remoteAlias, urls: review.urls }, preview: review.preview };
}

interface SyncReview {
  readonly destination: SyncRun["destination"];
  readonly preview: string;
  readonly upstream: ReviewedUpstream | undefined;
}

/** What a fetch or pull's card shows and the run is held to, or the refusal before anyone is asked. */
async function syncReview(
  context: ChatGitWriteContext,
  sync: {
    readonly kind: GitSyncOperation;
    readonly strategy: ChatGitPullStrategy | undefined;
    readonly reviewed: GitSyncPreview;
    readonly remoteAlias: string;
    readonly seams: GitDeliverySyncSeams;
  },
): Promise<SyncReview | ChatGitWriteRefusal> {
  const { kind, strategy, reviewed, remoteAlias, seams } = sync;
  // A pull during the person's own merge, rebase, cherry-pick or revert names that operation, even
  // when it left changed files behind; a fetch leaves the working tree alone and stays possible.
  const inProgress = kind === "pull" ? await operationRefusal(context) : undefined;
  if (inProgress !== undefined) return { refused: "blocked", reason: inProgress };
  // Joining a diverged branch starts from a clean tree: a conflict is then undone exactly.
  if (strategy !== undefined && reviewed.dirty)
    return { refused: "blocked", reason: "dirty-worktree" };
  const upstream =
    kind === "pull" ? await reviewedPullUpstream(context, reviewed, remoteAlias) : undefined;
  if (kind === "pull" && upstream === undefined)
    return { refused: "blocked", reason: "unavailable" };
  const review = await reviewedFetchDestination(context, reviewed, remoteAlias, seams);
  return "refused" in review ? review : { ...review, upstream };
}

/** A strategy only a pull takes, and only one of the offered ones; `"invalid"` otherwise. */
function pullStrategyArg(
  operation: "git.fetch" | "git.pull",
  strategy: unknown,
): ChatGitPullStrategy | undefined | "invalid" {
  if (strategy === undefined) return undefined;
  return operation === "git.pull" && isChatGitPullStrategy(strategy) ? strategy : "invalid";
}

async function planSync(
  context: ChatGitWriteContext,
  operation: "git.fetch" | "git.pull",
  args: Args,
): Promise<Planned> {
  if (args.remote !== undefined && !isChatGitRemoteName(args.remote)) return INVALID;
  const strategy = pullStrategyArg(operation, args.strategy);
  if (strategy === "invalid") return INVALID;
  const kind: GitSyncOperation = operation === "git.fetch" ? "fetch" : "pull";
  const seams = syncSeams(context);
  const target = await syncTarget(context, kind, args.remote, seams);
  if ("refused" in target) return target;
  const { reviewed, remoteAlias, runRemote: remote } = target;
  const checked = await syncReview(context, { kind, strategy, reviewed, remoteAlias, seams });
  if ("refused" in checked) return checked;
  const { destination, upstream } = checked;
  const run: SyncRun = {
    kind,
    remote,
    reviewed,
    seams,
    destination,
    upstream,
    ...(strategy === undefined ? {} : { pullStrategy: strategy }),
  };
  return {
    bindings: [syncBinding(context, run)],
    preview: {
      ...syncPreview(operation, reviewed, remoteAlias, strategy, upstream),
      destination: checked.preview,
    },
    run: (approval) => runSync(context, run, approval),
  };
}

/** The approval binds the kind, the remote and the strategy; a plain pull and a fetch bind none. */
function syncBinding(context: ChatGitWriteContext, run: SyncRun): GitDeliveryApprovalBinding {
  const { kind, remote, pullStrategy } = run;
  return {
    projectId: context.workspace.root,
    operation: kind,
    command: { kind, remote, ...(pullStrategy === undefined ? {} : { strategy: pullStrategy }) },
  };
}

/**
 * The publish rejections a Chat result does not carry as they are: `unknown` keeps the kernel's own
 * result, and `destination-changed` (the read that decides where Git pushes found other addresses
 * than the card showed, so nothing was sent) settles as the refusal a branch re-pointed while the
 * card was open gives.
 */
export const CHAT_GIT_SETTLED_PUBLISH_REJECTIONS: ReadonlyMap<
  string,
  ChatGitWriteResult | undefined
> = new Map([
  ["unknown", undefined],
  ["destination-changed", { outcome: "blocked", reason: "changed-since-review" }],
]);

/** A push the remote rejected names the remote's own reason, not the kernel's generic category. */
function publishResult(published: GitPublishLifecycleResult): ChatGitWriteResult {
  const result = mutationResult(published.lifecycle);
  const rejected = published.rejection?.reason;
  if (result.outcome === "completed" || rejected === undefined) return result;
  if (CHAT_GIT_SETTLED_PUBLISH_REJECTIONS.has(rejected))
    return CHAT_GIT_SETTLED_PUBLISH_REJECTIONS.get(rejected) ?? result;
  return { ...result, reason: rejected };
}

function pushRemote(current: GitWorktreeSnapshot, requested: unknown): string | undefined {
  if (requested !== undefined)
    return isChatGitRemoteName(requested) && current.remoteAliases.includes(requested)
      ? requested
      : undefined;
  if (current.remoteAliases.includes("origin")) return "origin";
  return current.remoteAliases.length === 1 ? current.remoteAliases[0] : undefined;
}

/** The push URLs Git resolves, or why they cannot be shown unambiguously. */
type PushDestinations = readonly string[] | "too-long" | "ambiguous";

/**
 * Where a push to this remote goes, as Git resolves it now: every push URL, read without a
 * credential. More addresses than one bounded read holds are too long to show; an answer that does
 * not read as addresses (an empty one, a carriage return) cannot be shown unambiguously.
 */
async function readPushDestinations(
  context: ChatGitWriteContext,
  remoteAlias: string,
): Promise<PushDestinations> {
  try {
    return await readPushDestinationUrls(context, remoteAlias);
  } catch (error) {
    if (!(error instanceof GitWorktreeReadError)) throw error;
    if (error.reason === "truncated") return "too-long";
    if (error.reason === undefined) return "ambiguous";
    throw error;
  }
}

function readPushDestinationUrls(
  context: ChatGitWriteContext,
  remoteAlias: string,
): Promise<readonly string[]> {
  return readGitPushRemoteUrls(remoteReadDeps(context), remoteAlias);
}

/**
 * The upstream a pull's card shows and the remote branch it names, read once in the network run's
 * own configuration scope; the run is held to both, so a custom fetch mapping is kept as it is.
 */
async function reviewedPullUpstream(
  context: ChatGitWriteContext,
  preview: GitSyncPreview,
  remoteAlias: string,
): Promise<ReviewedUpstream | undefined> {
  if (preview.branch === undefined) return undefined;
  const log = context.deps.activityLog ?? processServerLogSink();
  const read = observedGitRunner(createGitProcessRunner(networkGitEnv), log, context.correlationId);
  const live = await readPullUpstream(read, remoteAlias, preview.branch, {
    cwd: context.workspace.root,
    timeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
    maxBytes: 16_384,
    abortSignal: context.signal,
  });
  return plannedUpstream(live, preview.upstream?.ref, remoteAlias);
}

/**
 * Where a fetch or pull from this remote goes, as the transport the run selects reaches it: the
 * connected GitHub transport fetches from the repository its Pod binds, which no user URL rewrite
 * reaches; Git fetches from the remote's URL as Git resolves it now, the user's rewrites included.
 */
async function fetchDestinations(
  context: ChatGitWriteContext,
  remoteAlias: string,
  preview: GitSyncPreview,
  seams: GitDeliverySyncSeams,
): Promise<PushDestinations> {
  const connected = await connectedSyncAddress(context.workspace.root, preview, seams);
  return connected === undefined ? readFetchDestinations(context, remoteAlias) : [connected];
}

/** Where Git fetches from this remote, as Git resolves it now: the one fetch URL. */
async function readFetchDestinations(
  context: ChatGitWriteContext,
  remoteAlias: string,
): Promise<PushDestinations> {
  try {
    return [await readGitFetchRemoteUrl(remoteReadDeps(context), remoteAlias)];
  } catch (error) {
    if (!(error instanceof GitWorktreeReadError)) throw error;
    if (error.reason === "truncated") return "too-long";
    if (error.reason === undefined) return "ambiguous";
    throw error;
  }
}

function remoteReadDeps(context: ChatGitWriteContext): Parameters<typeof readGitPushRemoteUrls>[0] {
  const log = context.deps.activityLog ?? processServerLogSink();
  return {
    workspace: context.workspace,
    processEnv: process.env,
    signal: context.signal,
    onTerminated: (evidence): void => {
      logCommandTermination(log, context.correlationId, evidence);
    },
  };
}

// Git's own reading of a remote address: a URL has "scheme://"; otherwise a colon before the first
// slash makes it the scp form "[user@]host:path", unless it is a drive on Windows ("c:/x" is the
// ssh host "c" elsewhere); anything else is a local path. In the scp form the login ends at the
// first colon, unless it is bracketed ("[::1]:path", "user@[::1]:path"), and ssh connects to the
// host after the login's last "@".
const URL_FORM = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
const CURL_URL = /^(?:https?|ftps?):\/\//iu;
const SCP_FORM = /^((?:[^/[\]]*@)?\[[^\]/]*\]|[^:/[\]]+):(.*)$/u;
const BRACKET = /[[\]]/u;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/u;

const NON_ASCII = /[^\u0020-\u007E]/gu;
const PRINTABLE_ASCII = /^[\u0020-\u007E]*$/u;

/**
 * A push URL as a person reads it: host and path, never a user name, password, query or fragment.
 * A character that would hide or reorder the text shows as a mark naming its code point, so a
 * destination cannot hide or reorder its host. Undefined when Git's host cannot be shown
 * unambiguously.
 */
export function pushDestinationText(
  url: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return destinationOf(url, platform);
}

/** Every character outside printable ASCII shown as its mark, in one pass. */
function withNonAsciiMarked(text: string): string {
  return text.replace(NON_ASCII, (character) => markedCharacter(character));
}

/**
 * A browser URL parser reads a backslash as "/" and drops a tab or a zero-width mark; Git passes
 * them on as written. Such a URL is read as Git reads it, so the card names no other host.
 */
function rewrittenByUrlParser(url: string): boolean {
  return url.includes("\\") || withHiddenCharactersMarked(url) !== url;
}

/**
 * An scp address with a bracket before its colon that is not a bracketed host: Git ends a host that
 * starts with "[" at the first "]", so the card could not name Git's host unambiguously.
 */
function strayScpBracket(url: string): boolean {
  const slash = url.indexOf("/");
  const authority = slash === -1 ? url : url.slice(0, slash);
  const colon = authority.indexOf(":");
  return colon !== -1 && BRACKET.test(authority.slice(0, colon));
}

function destinationOf(url: string, platform: NodeJS.Platform): string | undefined {
  if (URL_FORM.test(url)) return urlDestination(url);
  const scp = platform === "win32" && DRIVE_PATH.test(url) ? null : SCP_FORM.exec(url);
  if (scp === null) return strayScpBracket(url) ? undefined : withHiddenCharactersMarked(url);
  const [, login = "", path = ""] = scp;
  // "evil:x@github.com:team/r.git" goes to the host "evil": a path with an "@" of its own reads as
  // another login, so the card could not name Git's host unambiguously.
  if (path.includes("@")) return undefined;
  return `${asciiHost(login.slice(login.lastIndexOf("@") + 1))}:${withHiddenCharactersMarked(path)}`;
}

/** A "scheme://" address as the transport Git hands it to reads it. */
function urlDestination(url: string): string | undefined {
  if (ambiguousRemoteAuthority(url)) return undefined;
  if (!CURL_URL.test(url)) return sshHostAndPath(url);
  const parsed = rewrittenByUrlParser(url) ? null : URL.parse(url);
  if (parsed === null) return withNonAsciiMarked(hostAndPath(url));
  return parsed.host === "" ? parsed.pathname : parsed.host + parsed.pathname;
}

/**
 * A URL Git hands to ssh or its own transport, as they read it: the host is everything before the
 * first "/" after the login (the authority is unambiguous here), and the path is sent as written,
 * query and fragment included.
 */
function sshHostAndPath(url: string): string {
  const address = url.slice(url.indexOf("://") + 3);
  const slash = address.indexOf("/");
  const authority = slash === -1 ? address : address.slice(0, slash);
  const path = slash === -1 ? "" : address.slice(slash);
  return (
    asciiHost(authority.slice(authority.lastIndexOf("@") + 1)) + withHiddenCharactersMarked(path)
  );
}

/** A URL read as Git and curl read it: the login ends at the authority's last "@". */
function hostAndPath(url: string): string {
  const address = url.slice(url.indexOf("://") + 3);
  const authorityEnd = address.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? address : address.slice(0, authorityEnd);
  const rest = address.slice(authority.lastIndexOf("@") + 1);
  const queryStart = rest.search(/[?#]/u);
  return queryStart === -1 ? rest : rest.slice(0, queryStart);
}

/**
 * A host as an address bar shows it: an international name in its ASCII form, so a look-alike
 * letter (a Cyrillic "і" in "gіthub.com") never reads as the host it imitates.
 */
function asciiHost(host: string): string {
  if (PRINTABLE_ASCII.test(host)) return host;
  const ascii = withHiddenCharactersMarked(host) === host ? domainToASCII(host) : "";
  return ascii === "" ? withNonAsciiMarked(host) : ascii;
}

type DestinationReview =
  | { readonly urls: readonly string[]; readonly preview: string }
  | { readonly reason: ChatGitPlanReason };

/**
 * Every destination, in full: a push, fetch or pull to a destination the card cannot show whole and
 * unambiguously is refused, so the person never approves an address, or a second address, they
 * could not read.
 */
function reviewDestinations(
  context: ChatGitWriteContext,
  urls: PushDestinations,
  direction: "push" | "fetch",
): DestinationReview {
  if (urls === "too-long") return { reason: "destination-too-long" };
  if (urls === "ambiguous") return { reason: "destination-ambiguous" };
  const shown = urls.map((url) => pushDestinationText(url));
  if (shown.includes(undefined)) return { reason: "destination-ambiguous" };
  // The push executor's own admission rule: an address it would refuse is refused before the card.
  if (direction === "push" && !urls.every((url) => isAdmittedPushDestination(url)))
    return { reason: "destination-not-allowed" };
  const redacted = context.deps.redactor(shown.join(", "));
  const preview = typeof redacted === "string" ? redacted : "";
  if (preview === "") return { reason: "no-remote" };
  if (preview.length > CHAT_GIT_DESTINATION_MAX_CHARS) return { reason: "destination-too-long" };
  return { urls, preview };
}

async function planPush(context: ChatGitWriteContext, args: Args): Promise<Planned> {
  if (args.remote !== undefined && !isChatGitRemoteName(args.remote)) return INVALID;
  const current = await planningSnapshot(context);
  if (isRefusal(current)) return current;
  const head = current.headSha;
  const branch = current.currentBranchName;
  if (head === undefined || branch === undefined)
    return { refused: "blocked", reason: head === undefined ? "unborn-head" : "detached-head" };
  const remoteAlias = pushRemote(current, args.remote);
  if (remoteAlias === undefined) return { refused: "blocked", reason: "no-remote" };
  const command: GitPushCommand = {
    kind: "push",
    sourceBranchName: branch,
    remoteAlias,
    remoteBranchName: branch,
    forcePush: false,
    setUpstreamTracking: !current.hasUpstream,
    verifiedCommitSha: head,
  };
  const refusal = governedPublishRefusal(command, current, {});
  if (refusal !== undefined) return { refused: "blocked", reason: refusal };
  // The person approves a push to the address the remote has now.
  const destinations = reviewDestinations(
    context,
    await readPushDestinations(context, remoteAlias),
    "push",
  );
  if ("reason" in destinations) return { refused: "blocked", reason: destinations.reason };
  return {
    bindings: [binding(context, "push", command)],
    preview: {
      operation: "git.push",
      ...NO_PATHS,
      branch,
      remote: remoteAlias,
      destination: destinations.preview,
      revision: head,
    },
    run: runPush(context, command, destinations.urls),
  };
}

// The approved push, to the destinations the person reviewed: the one read that decides where Git
// pushes compares them, so a remote re-pointed while the card was open is refused, never pushed to.
function runPush(
  context: ChatGitWriteContext,
  command: GitPushCommand,
  destinations: readonly string[],
): ChatGitWritePlan["run"] {
  return async (approval): Promise<ChatGitWriteResult> => {
    const claim = approval.approvals[0];
    if (claim === undefined) return { outcome: "blocked", reason: "authority-denied" };
    const published = await executeGovernedPublish(
      command,
      claim,
      context.workspace,
      context.deps,
      {
        activityLog: context.deps.activityLog,
        beforeRemoteDispatch: approval.current,
        beforeUpstreamTracking: approval.current,
        reviewedPushUrls: destinations,
      },
      context.correlationId,
    );
    return publishResult(published);
  };
}

/** Whether the working tree holds any change a checkout could carry along or overwrite. */
function hasLocalChanges(state: GitWorktreeSnapshot): boolean {
  return state.stagedFileCount + state.unstagedFileCount + state.untrackedFileCount > 0;
}

const PULL_REQUEST_CHECKOUT_TIMEOUT_MS = 30_000;

type CheckoutGit = (
  run: GitProcessRunner,
  args: readonly string[],
  expectedExitCodes: readonly number[],
  timeoutMs?: number,
) => ReturnType<GitProcessRunner>;

/** A runner whose every run the Activity Log records under the checkout's correlation id. */
type ObserveGit = (base: GitProcessRunner) => GitProcessRunner;

/** Git on the connected repository for a checkout; the caller hands it an observed runner. */
function checkoutGit(context: ChatGitWriteContext, root = context.workspace.root): CheckoutGit {
  return (run, args, expectedExitCodes, timeoutMs = PULL_REQUEST_CHECKOUT_TIMEOUT_MS) =>
    run([...GIT_BASE_ARGS, "-C", root, ...args], {
      cwd: root,
      maxBytes: 16_384,
      timeoutMs,
      abortSignal: context.signal,
      expectedExitCodes,
    });
}

/**
 * Switches to a new local branch at the commit the fetch brought in. Run after the fetch settled:
 * the tree is read once more, a change made while the card was open refuses the switch, and the
 * switch itself refuses to overwrite anything. The commit is read from the ref only this checkout
 * owns, which is removed again however the switch ends.
 */
function switchToFetchedBranch(
  context: ChatGitWriteContext,
  branch: string,
  ownedRef: string,
): (approval: GitWriteApproval) => Promise<ChatGitWriteResult> {
  return async (approval) => {
    const log = context.deps.activityLog ?? processServerLogSink();
    const observe = (base: GitProcessRunner): GitProcessRunner =>
      observedGitRunner(base, log, context.correlationId);
    const runWith = checkoutGit(context);
    try {
      return await switchFetched(
        { context, log, runWith, observe },
        { branch, ownedRef },
        approval,
      );
    } finally {
      await removeOwnedPullRequestRef(
        (args) => runWith(observe(gitWorktreeWriteRunner), args, [0, 1]),
        ownedRef,
      );
    }
  };
}

interface FetchedBranchSelection {
  readonly context: ChatGitWriteContext;
  readonly log: ServerLogSink;
  readonly runWith: CheckoutGit;
  readonly observe: ObserveGit;
}

async function switchFetched(
  { context, log, runWith, observe }: FetchedBranchSelection,
  { branch, ownedRef }: { branch: string; ownedRef: string },
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  // The fetch's own ref, so a fetch run by anything else meanwhile cannot supply the commit.
  const sha = await fetchedPullRequestHead(
    (args) => runWith(observe(defaultGitProcessRunner), args, [0, 1]),
    ownedRef,
  );
  if (sha === undefined) return CHANGED_SINCE_REVIEW;
  // The switch runs as the person's own pull does, their configuration applying and hooks off, and
  // is not held to the fetch's short time: a checkout of a large tree takes as long as it takes.
  return switchToPullRequestBranch({
    reserveCheckoutMutation: context.deps.reserveCodingCheckoutMutation,
    root: context.workspace.root,
    branch,
    sha,
    activityLog: log,
    correlationId: context.correlationId,
    signal: context.signal,
    current: approval.current,
    checkCheckout: (root) => checkPullRequestCheckout(context, root, branch),
    run: (args, root) =>
      checkoutGit(context, root)(
        observe(gitWorktreeWriteRunner),
        args,
        [],
        PULL_REQUEST_SWITCH_TIMEOUT_MS,
      ),
    ignoredInTheWay: (root) =>
      ignoredFileWouldBeWritten(observe(defaultGitProcessRunner), sha, {
        cwd: root,
        maxBytes: 1_048_576,
        timeoutMs: SWITCH_CHECK_TIMEOUT_MS,
      }),
  });
}

async function checkPullRequestCheckout(
  context: ChatGitWriteContext,
  root: string,
  branch: string,
): Promise<ChatGitWriteResult | undefined> {
  const checkout = { ...context, workspace: { ...context.workspace, root } };
  const inProgress = await operationRefusal(checkout);
  if (inProgress !== undefined) return { outcome: "blocked", reason: inProgress };
  const state = await planningSnapshot(checkout);
  if (isRefusal(state)) return { outcome: "blocked", reason: state.reason ?? "unavailable" };
  // HEAD must still be on a branch, as the plan required, and the tree as clean as it was.
  return pullRequestStartRefusal(state, branch) === undefined ? undefined : CHANGED_SINCE_REVIEW;
}

/** The reads that tell an ignored file in the switch's way from an untracked one. */
const SWITCH_CHECK_TIMEOUT_MS = 60_000;

interface PullRequestRequest {
  readonly number: number;
  readonly branch: string;
  readonly remote: string | undefined;
}

/** The pull request, new branch and remote the model named, or undefined when any is not valid. */
function pullRequestRequest(args: Args): PullRequestRequest | undefined {
  const { number, remote } = args;
  if (!isChatGitPullRequestNumber(number)) return undefined;
  if (remote !== undefined && !isChatGitRemoteName(remote)) return undefined;
  const branch = args.branch ?? `pull/${String(number)}`;
  return isChatGitBranchName(branch) ? { number, branch, remote } : undefined;
}

/** Why the checkout cannot start from the repository as it is, before anyone is asked. */
function pullRequestStartRefusal(
  current: GitWorktreeSnapshot,
  branch: string,
): ChatGitWriteReason | undefined {
  if (current.headSha === undefined) return "unborn-head";
  if (current.currentBranchName === undefined) return "detached-head";
  if (current.existingLocalBranchNames.includes(branch)) return "branch-exists";
  return hasLocalChanges(current) ? "dirty-worktree" : undefined;
}

/**
 * Checks out a pull request: fetches its head from a named remote and switches to a new local
 * branch at it. Refused before anyone is asked when the tree is not clean or HEAD is not on a
 * branch, so nothing is carried along and no commit is left behind.
 */
async function planPullRequestCheckout(context: ChatGitWriteContext, args: Args): Promise<Planned> {
  const request = pullRequestRequest(args);
  if (request === undefined) return INVALID;
  const { number, branch } = request;
  const inProgress = await operationRefusal(context);
  if (inProgress !== undefined) return { refused: "blocked", reason: inProgress };
  const current = await planningSnapshot(context);
  if (isRefusal(current)) return current;
  const refusal = pullRequestStartRefusal(current, branch);
  if (refusal !== undefined) return { refused: "blocked", reason: refusal };
  const alias = pushRemote(current, request.remote);
  if (alias === undefined) return { refused: "blocked", reason: "no-remote" };
  const seams = syncSeams(context);
  const target = await syncTarget(context, "fetch", alias, seams);
  if ("refused" in target) return target;
  const review = await reviewedFetchDestination(context, target.reviewed, alias, seams);
  if ("refused" in review) return review;
  const ownedRef = ownedPullRequestRef();
  const run: SyncRun = {
    kind: "fetch",
    remote: alias,
    reviewed: target.reviewed,
    seams,
    destination: review.destination,
    upstream: undefined,
    fetchRefspec: pullRequestRefspec(number, ownedRef),
    afterFetch: switchToFetchedBranch(context, branch, ownedRef),
  };
  return {
    bindings: [
      {
        projectId: context.workspace.root,
        operation: "fetch",
        command: { kind: "pr-checkout", remote: alias, number, branch },
      },
    ],
    preview: {
      operation: "git.pr-checkout",
      ...NO_PATHS,
      branch,
      remote: alias,
      destination: review.preview,
      pullRequest: number,
    },
    run: (approval) => runSync(context, run, approval),
  };
}

async function planInit(context: ChatGitWriteContext): Promise<Planned> {
  const log = context.deps.activityLog ?? processServerLogSink();
  const runner = observedGitRunner(defaultGitProcessRunner, log, context.correlationId);
  const root = context.workspace.root;
  const blocker = await gitRepositoryInitializationBlocker(runner, root);
  if (blocker !== undefined) return { refused: "blocked", reason: blocker };
  return {
    bindings: [],
    preview: { operation: "git.init", ...NO_PATHS, branch: "main" },
    run: async (approval): Promise<ChatGitWriteResult> => {
      if (!approval.current()) return { outcome: "blocked", reason: "authority-denied" };
      const outcome = await initializeGitRepository(runner, root);
      return outcome === "succeeded"
        ? { outcome: "completed" }
        : { outcome: "failed", reason: outcome };
    },
  };
}

type Planner = (context: ChatGitWriteContext, args: Args) => Promise<Planned>;

// One planner per operation; the table is total, so a new operation cannot go unplanned.
const PLANNERS: Readonly<Record<ChatGitWriteOperation, Planner>> = {
  "git.stage": (context, args) => planIndex(context, "git.stage", args),
  "git.unstage": (context, args) => planIndex(context, "git.unstage", args),
  "git.branch-create": (context, args) => planBranch(context, "git.branch-create", args),
  "git.branch-switch": (context, args) => planBranch(context, "git.branch-switch", args),
  "git.commit": planCommit,
  "git.fetch": (context, args) => planSync(context, "git.fetch", args),
  "git.pull": (context, args) => planSync(context, "git.pull", args),
  "git.pr-checkout": planPullRequestCheckout,
  "git.push": planPush,
  "git.init": (context) => planInit(context),
};

/** Plans one Chat Git write from the model's arguments against the repository as it is now. */
export function planChatGitWrite(
  context: ChatGitWriteContext,
  operation: ChatGitWriteOperation,
  args: Args,
): Promise<Planned> {
  return PLANNERS[operation](context, args);
}

export function isChatGitWriteRefusal(value: Planned): value is ChatGitWriteRefusal {
  return "refused" in value;
}
