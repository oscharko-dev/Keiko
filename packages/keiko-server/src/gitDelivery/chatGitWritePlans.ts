import type {
  ChatGitWriteApprovalPreview,
  ChatGitWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import {
  isChatGitBranchName,
  isChatGitRemoteName,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import { validateGitCommitMessage } from "@oscharko-dev/keiko-contracts/runtime/git-commit-policy";
import type {
  GitSyncOperation,
  GitSyncPreview,
} from "@oscharko-dev/keiko-contracts/runtime/git-sync";
import { defaultGitProcessRunner } from "@oscharko-dev/keiko-git";
import type {
  GitMutationCommand,
  GitMutationLifecycleResult,
  GitPushCommand,
  GitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { UiHandlerDeps } from "../deps.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { GitDeliveryApprovalBinding } from "./approvalStore.js";
import { planChatGitStage, readChatGitCommitIndex } from "./chatGitStagePlan.js";
import type { GitWriteApproval } from "./chatGitWriteApproval.js";
import { resolveGovernedCommitMessagePolicyDecision } from "./commitPolicySettings.js";
import {
  executeGovernedMutation,
  readStagedConflictMarkerFileCountFor,
  readWorktreeSnapshotFor,
  type GitDeliveryExecutionSeams,
} from "./execution.js";
import { executeGovernedPublish } from "./pushExecution.js";
import {
  gitRepositoryInitializationBlocker,
  initializeGitRepository,
} from "./repositoryInitializationRoutes.js";
import { persistGitSyncResult } from "./syncEvidence.js";
import { buildSyncPreview, runSyncExecute, type GitDeliverySyncSeams } from "./syncExecution.js";

/** The closed result of one Chat Git write; `reason` is the owning layer's closed vocabulary. */
export interface ChatGitWriteResult {
  readonly outcome: "completed" | "blocked" | "failed";
  readonly reason?: string;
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
  readonly reason?: string;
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

async function mutateSteps(
  context: ChatGitWriteContext,
  commands: readonly GitMutationCommand[],
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  const seams = {
    ...execution(context),
    beforeIndexUpdate: approval.current,
    beforeCommitRefUpdate: approval.current,
  };
  for (const [index, command] of commands.entries()) {
    const claim = approval.approvals[index];
    if (claim === undefined || !approval.current())
      return { outcome: "blocked", reason: "authority-denied" };
    const result = mutationResult(
      await executeGovernedMutation(
        command,
        claim,
        context.workspace,
        context.deps,
        seams,
        context.correlationId,
      ),
    );
    if (result.outcome !== "completed") return result;
  }
  return { outcome: "completed" };
}

function mutationPlan(
  context: ChatGitWriteContext,
  operation: ChatGitWriteOperation,
  commands: readonly GitMutationCommand[],
  preview: Omit<ChatGitWriteApprovalPreview, "effectDigest" | "operation">,
): ChatGitWritePlan {
  const kind = operation === "git.commit" ? "commit" : "local-mutation";
  return {
    bindings: commands.map((command) => binding(context, kind, command)),
    preview: { operation, ...preview },
    run: (approval) => mutateSteps(context, commands, approval),
  };
}

function requestedPaths(args: Args): readonly string[] | undefined {
  const { paths, all } = args;
  if (all === true) return paths === undefined ? ["."] : undefined;
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  const admitted = paths.filter(isRootRelativeFileIdentifier);
  return admitted.length === paths.length ? admitted : undefined;
}

async function planIndex(
  context: ChatGitWriteContext,
  operation: "git.stage" | "git.unstage",
  args: Args,
): Promise<Planned> {
  const requested = requestedPaths(args);
  if (requested === undefined) return INVALID;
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
  if (command === undefined || command.pathspecs.some((path) => deps.redactor(path) !== path))
    return INVALID;
  const paths = command.pathspecs;
  return mutationPlan(context, operation, [command], {
    paths: paths.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS),
    pathCount: paths.length,
  });
}

const NO_PATHS = { paths: [], pathCount: 0 } as const;

async function planBranch(
  context: ChatGitWriteContext,
  operation: "git.branch-create" | "git.branch-switch",
  args: Args,
): Promise<Planned> {
  const branchName = args.branch;
  if (!isChatGitBranchName(branchName)) return INVALID;
  if (operation === "git.branch-switch")
    return mutationPlan(context, operation, [{ kind: "branch-switch", branchName }], {
      ...NO_PATHS,
      branch: branchName,
    });
  const current = await snapshot(context);
  const head = current.headSha;
  const base = current.currentBranchName;
  if (head === undefined || base === undefined)
    return { refused: "blocked", reason: head === undefined ? "unborn-head" : "detached-head" };
  if (current.existingLocalBranchNames.includes(branchName))
    return { refused: "blocked", reason: "branch-exists" };
  const create = {
    kind: "branch-create" as const,
    branchName,
    baseBranchName: base,
    startPointRefHash: head,
  };
  return mutationPlan(context, operation, [create, { kind: "branch-switch", branchName }], {
    ...NO_PATHS,
    branch: branchName,
    revision: head,
  });
}

/** The commit rules a commit must still meet when it runs: message policy, no conflict markers. */
async function commitGuard(
  context: ChatGitWriteContext,
  message: string,
): Promise<string | undefined> {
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

// The commit is bound to the exact HEAD, branch and index the person reviewed: anything staged or
// moved while the card was open makes the kernel refuse it. The rules run again after the decision.
async function planCommit(context: ChatGitWriteContext, args: Args): Promise<Planned> {
  const { message } = args;
  if (typeof message !== "string" || message.trim().length === 0) return INVALID;
  const { workspace, signal, correlationId, deps } = context;
  const index = await readChatGitCommitIndex({
    context: { workspace, signal, correlationId },
    execution: execution(context),
  });
  if (index === undefined) return { refused: "blocked", reason: "output-truncated" };
  if (index.staged.length === 0) return { refused: "blocked", reason: "nothing-staged" };
  const guard = await commitGuard(context, message);
  if (guard !== undefined) return { refused: "blocked", reason: guard };
  const { verified } = index;
  const command: GitMutationCommand = { kind: "commit", message, allowEmpty: false, verified };
  const shown = index.staged.filter((path) => deps.redactor(path) === path);
  const plan = mutationPlan(context, "git.commit", [command], {
    paths: shown.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS),
    pathCount: index.staged.length,
    branch: verified.branchName,
    message,
  });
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

function syncPreview(
  operation: "git.fetch" | "git.pull",
  before: GitSyncPreview,
  remote: string | undefined,
): Omit<ChatGitWriteApprovalPreview, "effectDigest"> {
  const shown = remote ?? before.upstream?.remote ?? before.remote;
  const branch = operation === "git.pull" ? before.branch : undefined;
  return {
    operation,
    ...NO_PATHS,
    ...(branch === undefined ? {} : { branch }),
    ...(shown === undefined ? {} : { remote: shown }),
  };
}

interface SyncRun {
  readonly kind: GitSyncOperation;
  readonly remote: string | undefined;
  readonly reviewed: GitSyncPreview;
  readonly seams: GitDeliverySyncSeams;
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

async function runSync(
  context: ChatGitWriteContext,
  { kind, remote, reviewed, seams }: SyncRun,
  approval: GitWriteApproval,
): Promise<ChatGitWriteResult> {
  const root = context.workspace.root;
  // The preview is read again after the decision, as the sync route reads it right before it runs.
  const before = await buildSyncPreview(kind, root, remote, seams);
  if (!before.executable)
    return { outcome: "blocked", reason: before.blockReason ?? "unavailable" };
  if (!sameSyncTarget(reviewed, before))
    return { outcome: "blocked", reason: "changed-since-review" };
  const result = await runSyncExecute(
    kind,
    root,
    remote,
    { ...seams, beforeRemoteDispatch: approval.current },
    before,
  );
  persistGitSyncResult(context.deps, {
    operation: kind,
    remote,
    workspaceRoot: root,
    before,
    result,
    recordedAtMs: Date.now(),
  });
  return SYNC_COMPLETED.has(result.outcome)
    ? { outcome: "completed", reason: result.outcome }
    : { outcome: "failed", reason: result.outcome };
}

async function planSync(
  context: ChatGitWriteContext,
  operation: "git.fetch" | "git.pull",
  args: Args,
): Promise<Planned> {
  const remote = args.remote;
  if (remote !== undefined && !isChatGitRemoteName(remote)) return INVALID;
  const kind: GitSyncOperation = operation === "git.fetch" ? "fetch" : "pull";
  const seams = syncSeams(context);
  const reviewed = await buildSyncPreview(kind, context.workspace.root, remote, seams);
  if (!reviewed.executable)
    return { refused: "blocked", reason: reviewed.blockReason ?? "unavailable" };
  const projectId = context.workspace.root;
  return {
    bindings: [{ projectId, operation: kind, command: { kind, remote } }],
    preview: syncPreview(operation, reviewed, remote),
    run: (approval) => runSync(context, { kind, remote, reviewed, seams }, approval),
  };
}

function pushRemote(current: GitWorktreeSnapshot, requested: unknown): string | undefined {
  if (requested !== undefined)
    return isChatGitRemoteName(requested) && current.remoteAliases.includes(requested)
      ? requested
      : undefined;
  if (current.remoteAliases.includes("origin")) return "origin";
  return current.remoteAliases.length === 1 ? current.remoteAliases[0] : undefined;
}

async function planPush(context: ChatGitWriteContext, args: Args): Promise<Planned> {
  if (args.remote !== undefined && !isChatGitRemoteName(args.remote)) return INVALID;
  const current = await snapshot(context);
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
  return {
    bindings: [binding(context, "push", command)],
    preview: { operation: "git.push", ...NO_PATHS, branch, remote: remoteAlias, revision: head },
    run: async (approval): Promise<ChatGitWriteResult> => {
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
        },
        context.correlationId,
      );
      return mutationResult(published.lifecycle);
    },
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

/** Plans one Chat Git write from the model's arguments against the repository as it is now. */
export function planChatGitWrite(
  context: ChatGitWriteContext,
  operation: ChatGitWriteOperation,
  args: Args,
): Promise<Planned> {
  switch (operation) {
    case "git.stage":
    case "git.unstage":
      return planIndex(context, operation, args);
    case "git.branch-create":
    case "git.branch-switch":
      return planBranch(context, operation, args);
    case "git.commit":
      return planCommit(context, args);
    case "git.fetch":
    case "git.pull":
      return planSync(context, operation, args);
    case "git.push":
      return planPush(context, args);
    case "git.init":
      return planInit(context);
  }
}

export function isChatGitWriteRefusal(value: Planned): value is ChatGitWriteRefusal {
  return "refused" in value;
}
