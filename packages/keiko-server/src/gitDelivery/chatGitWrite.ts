import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import {
  CHAT_GIT_COMMIT_MESSAGE_MAX_CHARS,
  CHAT_GIT_PULL_REQUEST_MAX,
  CHAT_GIT_PULL_STRATEGIES,
  CHAT_GIT_WRITE_OPERATIONS,
  isChatGitWriteOperation,
  type ChatGitWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { CODING_RUNTIME_GIT_MAX_STAGE_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import type {
  CatalogJsonObject,
  ToolDescriptor,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { object, text } from "@oscharko-dev/keiko-connectors/jira-tool-schemas";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  compileExternalCatalogSchema,
  createToolDescriptor,
  createToolRef,
} from "@oscharko-dev/keiko-tool-catalog";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { ConnectedFolderToolContext } from "../connectedFolderTool.js";
import { CONNECTED_FOLDER_GIT_WRITE_TOOL } from "../connectedFolderToolName.js";
import { connectedRepositoryChatAuthority } from "../connected-folder-chat-authority.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { optionsWithDefaults, resolveConnectedGitRepository } from "../gitRoutes.js";
import { processServerLogSink } from "../process-log-sink.js";
import { approveChatGitWrite, type WaitForChatGitApproval } from "./chatGitWriteApproval.js";
import {
  MAX_RESULT_BYTES,
  MAX_RESULT_PATH_CHARS,
  resultPathsWithin,
} from "./chatGitWriteResultPaths.js";
import {
  isChatGitWriteRefusal,
  planChatGitWrite,
  type ChatGitWriteContext,
  type ChatGitWriteResult,
} from "./chatGitWritePlans.js";
import { resolveProjectWorkspace } from "./execution.js";

export interface ChatGitWriteSession {
  readonly chatId: string;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly wait: WaitForChatGitApproval;
  /**
   * The folder and remote pairs whose plain pull Git refused as not-fast-forward in this turn.
   * Fetching or pulling that remote again does not change a diverged branch, so a repeat gets that
   * answer without another card (#4615); another remote is asked about as usual, and a pull with a
   * strategy, or any other completed write in that folder, ends it.
   */
  readonly divergedSyncs?: Map<string, Set<string>> | undefined;
}

const LOG = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.git.write",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/chatGitWrite.result",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "git.stage",
        "git.unstage",
        "git.commit",
        "git.branch-create",
        "git.branch-switch",
        "git.fetch",
        "git.pull",
        "git.pr-checkout",
        "git.push",
        "git.init",
        "invalid",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused", "blocked", "approval-refused", "failed"],
    },
    pathCount: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: true },
    // Why a write did not complete, or how a sync completed, from the Chat, plan, sync and
    // initialization owners' closed vocabularies; anything outside them is recorded as `other`.
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "invalid-arguments",
        "turn-aborted",
        "declined",
        "expired",
        "revoked",
        "folder-unavailable",
        "repository-unavailable",
        "authority-unavailable",
        "session-unavailable",
        "internal",
        "message-policy",
        "nothing-staged",
        "unresolved-conflict-markers",
        "unborn-head",
        "detached-head",
        "branch-exists",
        "branch-created-switch-failed",
        "start-point-not-found",
        "merge-in-progress",
        "rebase-in-progress",
        "cherry-pick-in-progress",
        "revert-in-progress",
        "pull-conflicts",
        "pull-abort-failed",
        "pull-request-not-found",
        "ignored-file-overwrite",
        "no-remote",
        "already-initialized",
        "changed-since-review",
        "checkout-timed-out",
        "succeeded",
        "no-upstream",
        "authority-denied",
        "checkout-busy",
        "auth-failed",
        "github-connection-required",
        "fetch-first",
        "permission-denied",
        "protected-ref",
        "untrusted-host-key",
        "certificate-not-trusted",
        "remote-unavailable",
        "repository-not-found",
        "timeout",
        "output-truncated",
        "destination-too-long",
        "destination-ambiguous",
        "destination-not-allowed",
        "protected-paths-staged",
        "unrepresentable-path",
        "unresolved-conflicts",
        "intent-to-add-staged",
        "path-not-found",
        "some-paths-unchanged",
        "some-paths-not-staged",
        "git-missing",
        "unsafe-repository",
        "git-error",
        "unavailable",
        "invalid-request",
        "not-authorized",
        "timed-out",
        "execution-failed",
        "other",
      ],
    },
    // How a pull settled, where only the sync owner names it (`GitSyncOutcome`); every other sync
    // outcome is a reason above because another owner settles with it too.
    syncOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["up-to-date", "dirty-worktree", "not-fast-forward", "upstream-branch-missing"],
    },
    // The Git Delivery kernel's closed reason: policy block, preflight finding, execution error or
    // lifecycle category.
    kernelReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "approval-expired",
        "approvals-missing",
        "approver-not-authorized",
        "branch-protection",
        "checks-failing",
        "conflicts",
        "head-hash-mismatch",
        "merge-queue-position",
        "no-applicable-rule",
        "policy-pack-blocked",
        "protected-branch",
        "provider-capability-absent",
        "provider-policy",
        "risk-class-ceiling",
        "branch-already-exists",
        "base-branch-missing",
        "switch-target-missing",
        "no-changes-to-stage",
        "nothing-staged-to-unstage",
        "takes-unnamed-changes",
        "nothing-staged-to-commit",
        "untracked-files-impacted",
        "no-upstream-configured",
        "nothing-to-push",
        "sending-switched-off",
        "non-fast-forward",
        "remote-alias-missing",
        "remote-unreachable",
        "transport-unavailable",
        "sign-in-waiting",
        "no-answer",
        "operation-in-progress",
        "no-operation-to-abort",
        "recovery-target-unset",
        "dirty-worktree-impacts-recovery",
        "verified-commit-drifted",
        "source-branch-not-checked-out",
        "provider-rejected",
        "network-failure",
        "conflict",
        "precondition-failed",
        "switch-overwrite",
        "signature-failed",
        "internal-error",
        "approval-required",
        "policy-block",
        "preflight-block",
        "execution-failure",
        "provider-failure",
        "recovery-required",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["connected-folder-tool"],
  proofIds: ["chat.git.write.body-free"],
  releaseImpact: "minor",
});

type Outcome = (typeof LOG.fields.outcome.values)[number];
type Reason = (typeof LOG.fields.reason.values)[number];
type RefusalCause = Extract<
  Reason,
  | "invalid-arguments"
  | "turn-aborted"
  | "folder-unavailable"
  | "repository-unavailable"
  | "authority-unavailable"
  | "session-unavailable"
>;

const ERROR_KIND = {
  refused: "invalid-request",
  blocked: "conflict",
  "approval-refused": "authority-denied",
  failed: "unknown",
} as const satisfies Readonly<Record<Exclude<Outcome, "completed">, ActivityLogErrorKind>>;

// A reason that names its own error class keeps it whatever the outcome, so a timeout, a refused
// login or an unreachable remote reads as what it is instead of the outcome's generic class.
const REASON_ERROR_KIND: Partial<Readonly<Record<Reason, ActivityLogErrorKind>>> = {
  "invalid-arguments": "invalid-request",
  "invalid-request": "invalid-request",
  "turn-aborted": "cancelled",
  "folder-unavailable": "unavailable",
  "repository-unavailable": "unavailable",
  "authority-unavailable": "authority-denied",
  "session-unavailable": "authority-denied",
  internal: "internal",
  "authority-denied": "authority-denied",
  "checkout-busy": "conflict",
  "auth-failed": "authority-denied",
  "not-authorized": "authority-denied",
  "permission-denied": "permission-denied",
  "github-connection-required": "authority-denied",
  "remote-unavailable": "unavailable",
  "repository-not-found": "unavailable",
  unavailable: "unavailable",
  "git-missing": "unavailable",
  timeout: "timeout",
  "timed-out": "timeout",
  "checkout-timed-out": "timeout",
  "changed-since-review": "target-mutated",
  "branch-exists": "target-exists",
  "start-point-not-found": "invalid-request",
  "pull-request-not-found": "unavailable",
  "merge-in-progress": "conflict",
  "rebase-in-progress": "conflict",
  "cherry-pick-in-progress": "conflict",
  "revert-in-progress": "conflict",
  "pull-conflicts": "conflict",
  "ignored-file-overwrite": "conflict",
  "destination-ambiguous": "unsafe-target",
  "destination-not-allowed": "unsafe-target",
  "unsafe-repository": "unsafe-target",
  "untrusted-host-key": "unsafe-target",
  "certificate-not-trusted": "unsafe-target",
};

type KernelReason = (typeof LOG.fields.kernelReason.values)[number];
type SyncOutcome = (typeof LOG.fields.syncOutcome.values)[number];
const REASONS: ReadonlySet<string> = new Set(LOG.fields.reason.values);
const SYNC_OUTCOMES: ReadonlySet<string> = new Set(LOG.fields.syncOutcome.values);
const KERNEL_REASONS: ReadonlySet<string> = new Set(LOG.fields.kernelReason.values);

interface ClosedReason {
  readonly reason?: Reason;
  readonly syncOutcome?: SyncOutcome;
  readonly kernelReason?: KernelReason;
}

function closedReason(value: string | undefined): ClosedReason {
  if (value === undefined) return {};
  if (REASONS.has(value)) return { reason: value as Reason };
  if (SYNC_OUTCOMES.has(value)) return { syncOutcome: value as SyncOutcome };
  if (KERNEL_REASONS.has(value)) return { kernelReason: value as KernelReason };
  return { reason: "other" };
}

// The sync outcomes that name their own error class.
const SYNC_OUTCOME_ERROR_KIND: Partial<Readonly<Record<SyncOutcome, ActivityLogErrorKind>>> = {
  "upstream-branch-missing": "unavailable",
};

// The Git Delivery kernel's reasons that name their own error class, read the same way.
export const KERNEL_REASON_ERROR_KIND: Partial<
  Readonly<Record<KernelReason, ActivityLogErrorKind>>
> = {
  "transport-unavailable": "unavailable",
  "sign-in-waiting": "timeout",
  "remote-unreachable": "unavailable",
  "no-answer": "unavailable",
  "network-failure": "unavailable",
  "approver-not-authorized": "authority-denied",
  "head-hash-mismatch": "target-mutated",
  "verified-commit-drifted": "target-mutated",
  "branch-already-exists": "target-exists",
};

function ownErrorKind({
  reason,
  syncOutcome,
  kernelReason,
}: ClosedReason): ActivityLogErrorKind | undefined {
  if (reason !== undefined) return REASON_ERROR_KIND[reason];
  if (syncOutcome !== undefined) return SYNC_OUTCOME_ERROR_KIND[syncOutcome];
  return kernelReason === undefined ? undefined : KERNEL_REASON_ERROR_KIND[kernelReason];
}

function errorKind(
  outcome: Exclude<Outcome, "completed">,
  closed: ClosedReason,
): ActivityLogErrorKind {
  return ownErrorKind(closed) ?? ERROR_KIND[outcome];
}

interface WriteAttempt {
  readonly deps: UiHandlerDeps;
  readonly context: ConnectedFolderToolContext;
  readonly operation: ChatGitWriteOperation | "invalid";
  readonly startedAt: number;
}

const MAX_REASON_CHARS = 64;

/**
 * What the model reads back. A refusal that names files (the files of a pull conflict) lets the
 * answer say which; a completed change names the files it took, so the model's next step rests on
 * what Git did, not on a count. The Activity Log line stays path-free.
 */
function resultData(
  data: Readonly<Record<string, string | number>>,
  detail: { readonly paths?: readonly string[]; readonly reportedPaths?: readonly string[] },
  completed: boolean,
): ManagedMcpToolResult {
  const listed = resultPathsWithin(data, (completed ? detail.paths : detail.reportedPaths) ?? []);
  const body = listed.length === 0 ? data : { ...data, paths: listed };
  return completed ? { data: body } : { data: body, isError: true };
}

function result(
  { deps, context, operation, startedAt }: WriteAttempt,
  outcome: Outcome,
  detail: {
    readonly pathCount?: number;
    readonly reason?: string | undefined;
    readonly paths?: readonly string[];
    readonly reportedPaths?: readonly string[];
  } = {},
): ManagedMcpToolResult {
  const pathCount = detail.pathCount ?? 0;
  const closed = closedReason(detail.reason);
  const reason = closed.reason ?? closed.syncOutcome ?? closed.kernelReason;
  const durationMs = Math.round(performance.now() - startedAt);
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      LOG,
      {
        correlationId: context.correlationId,
        ...(outcome === "completed"
          ? {}
          : { level: "warn", errorKind: errorKind(outcome, closed) }),
      },
      { operation, outcome, pathCount, durationMs, ...closed },
    ),
  );
  const data = { operation, outcome, pathCount, ...(reason === undefined ? {} : { reason }) };
  return resultData(data, detail, outcome === "completed");
}

/** Every write but initialization needs the connected folder to be its repository's own root. */
async function connectedRepositoryRoot(
  deps: UiHandlerDeps,
  root: string,
  context: ConnectedFolderToolContext,
): Promise<boolean> {
  const options = optionsWithDefaults(
    { ...deps.gitRouteOptions, abortSignal: context.signal },
    context.correlationId,
  );
  const repository = await resolveConnectedGitRepository(
    root,
    context.correlationId,
    deps,
    options,
  );
  return !("available" in repository);
}

interface BoundWrite {
  readonly plan: ChatGitWriteContext;
  readonly envelope: Extract<
    ReturnType<typeof connectedRepositoryChatAuthority.resolve>,
    { readonly ok: true }
  >["envelope"];
}

/** The repository and authority the write runs on, re-read now, or why it cannot run. */
async function writeContext(
  attempt: WriteAttempt & { readonly operation: ChatGitWriteOperation },
  session: ChatGitWriteSession,
): Promise<BoundWrite | RefusalCause> {
  const { deps, context } = attempt;
  const { connectedFolder, correlationId, signal } = context;
  const current = (): boolean => !signal.aborted && context.beforeEffect();
  if (!current()) return "turn-aborted";
  if (connectedFolder === undefined || connectedFolder.scope.relativePaths.length > 0)
    return "folder-unavailable";
  const root = connectedFolder.scope.workspace.selectedRoot;
  if (attempt.operation !== "git.init" && !(await connectedRepositoryRoot(deps, root, context)))
    return "repository-unavailable";
  const resolved = connectedRepositoryChatAuthority.resolve(
    deps,
    session.chatId,
    session.authority,
    new Date().toISOString(),
    correlationId,
  );
  const workspace = resolveProjectWorkspace(deps, root);
  if (!resolved.ok) return "authority-unavailable";
  if (workspace === undefined) return "repository-unavailable";
  const { envelope } = resolved;
  return {
    envelope,
    plan: {
      deps,
      workspace,
      fs: connectedFolder.fs ?? nodeWorkspaceFs,
      signal,
      correlationId,
      current,
      run: { runId: envelope.runId, envelopeDigest: session.authority.envelopeDigest },
    },
  };
}

function finished(
  attempt: WriteAttempt,
  outcome: ChatGitWriteResult,
  preview: { readonly pathCount: number; readonly paths: readonly string[] },
): ManagedMcpToolResult {
  const { paths } = preview;
  return result(attempt, outcome.outcome, {
    pathCount: outcome.pathCount ?? preview.pathCount,
    reason: outcome.reason,
    paths,
    ...(outcome.paths === undefined ? {} : { reportedPaths: outcome.paths }),
  });
}

function plainSync(operation: ChatGitWriteOperation, args: CatalogJsonObject): boolean {
  return operation === "git.fetch" || (operation === "git.pull" && args.strategy === undefined);
}

/** The remote a sync names; "" when it names none and so reads the branch's own remote. */
function syncRemoteName(args: CatalogJsonObject): string {
  return typeof args.remote === "string" ? args.remote : "";
}

function repeatsDivergedPull(
  session: ChatGitWriteSession,
  root: string,
  operation: ChatGitWriteOperation,
  args: CatalogJsonObject,
): boolean {
  const remotes = session.divergedSyncs?.get(root);
  return plainSync(operation, args) && remotes?.has(syncRemoteName(args)) === true;
}

function noteDivergence(
  session: ChatGitWriteSession,
  root: string,
  write: { readonly operation: ChatGitWriteOperation; readonly args: CatalogJsonObject },
  outcome: ChatGitWriteResult,
): void {
  const diverged = session.divergedSyncs;
  if (diverged === undefined) return;
  if (write.operation === "git.pull" && plainSync(write.operation, write.args)) {
    if (outcome.reason !== "not-fast-forward") return;
    const remotes = diverged.get(root) ?? new Set<string>();
    diverged.set(root, remotes.add(syncRemoteName(write.args)));
  } else if (outcome.outcome === "completed" && write.operation !== "git.fetch") {
    diverged.delete(root);
  }
}

/** Whether the approved change has started: from then on, Git may have changed the repository. */
interface WriteProgress {
  started: boolean;
}

async function applyWrite(
  attempt: WriteAttempt & { readonly operation: ChatGitWriteOperation },
  session: ChatGitWriteSession,
  args: CatalogJsonObject,
  progress: WriteProgress,
): Promise<ManagedMcpToolResult> {
  const { deps, context, operation } = attempt;
  if (context.actionId === undefined)
    return result(attempt, "refused", { reason: "session-unavailable" });
  const bound = await writeContext(attempt, session);
  if (typeof bound === "string") return result(attempt, "refused", { reason: bound });
  const root = context.connectedFolder?.scope.workspace.selectedRoot ?? "";
  if (repeatsDivergedPull(session, root, operation, args))
    return result(attempt, "blocked", { reason: "not-fast-forward" });
  const planned = await planChatGitWrite(bound.plan, operation, args);
  if (isChatGitWriteRefusal(planned))
    return planned.refused === "invalid"
      ? result(attempt, "refused", { reason: "invalid-arguments" })
      : result(attempt, "blocked", { reason: planned.reason });
  const { pathCount } = planned.preview;
  const decision = await approveChatGitWrite({
    deps,
    envelope: bound.envelope,
    authority: session.authority,
    bindings: planned.bindings,
    preview: planned.preview,
    argumentsDigest: sha256Hex(canonicalise(args)),
    invocationId: context.actionId,
    correlationId: context.correlationId,
    current: bound.plan.current,
    signal: context.signal,
    wait: session.wait,
  });
  if ("refused" in decision)
    return result(attempt, "approval-refused", { pathCount, reason: decision.refused });
  if (!decision.current())
    return result(attempt, "approval-refused", { pathCount, reason: "authority-denied" });
  progress.started = true;
  const outcome = await planned.run(decision);
  noteDivergence(session, root, { operation, args }, outcome);
  return finished(attempt, outcome, planned.preview);
}

async function execute(
  deps: UiHandlerDeps,
  args: CatalogJsonObject,
  context: ConnectedFolderToolContext,
): Promise<ManagedMcpToolResult> {
  const startedAt = performance.now();
  const operation = args.operation;
  if (!isChatGitWriteOperation(operation))
    return result({ deps, context, operation: "invalid", startedAt }, "refused", {
      reason: "invalid-arguments",
    });
  const attempt = { deps, context, operation, startedAt };
  const session = context.gitWrite;
  if (session === undefined) return result(attempt, "refused", { reason: "session-unavailable" });
  const progress: WriteProgress = { started: false };
  try {
    return await applyWrite(attempt, session, args, progress);
  } catch (error) {
    // Stopped before the approved run, nothing changed; stopped during it, Git may have.
    if (context.signal.aborted)
      return result(attempt, progress.started ? "failed" : "refused", { reason: "turn-aborted" });
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: context.correlationId,
        operation: "chat.git.write",
        source: "chat-git-write",
        error,
        redact: () => "server-operation-failed",
      }),
    );
    return result(attempt, progress.started ? "failed" : "refused", { reason: "internal" });
  }
}

const DESCRIPTION = [
  "Change the registered repository connected to this Chat, on any Git remote.",
  "git.stage and git.unstage take exact relative file `paths`, or `all: true` for every change; unstaging keeps worktree changes.",
  "git.commit commits the staged changes with `message`.",
  "git.branch-create creates `branch` and switches to it; it starts at the current commit, also on a detached HEAD, or at an optional `startPoint` (a local branch, a remote-tracking branch such as origin/main, or a commit); git.branch-switch switches to `branch`.",
  "git.fetch and git.pull take an optional `remote`; a pull fast-forwards the current branch unless it names a `strategy`; a pull with a `strategy` creates or rewrites commits, so the person is asked first in every mode.",
  "A pull refused as not-fast-forward means the branches have diverged: fetching or pulling again does not change that. Ask the person whether to pull with `strategy` rebase or merge; on a conflict Keiko undoes the pull, changes nothing and returns the conflicted files in `paths`.",
  "git.pr-checkout takes a pull request `number`, an optional `remote` (default origin) and an optional new local `branch` (default pull/<number>); it fetches the pull request and switches to that new branch, and needs a clean working tree.",
  "git.push pushes the current commit of the current branch to an optional `remote` without force and tracks it when it had no upstream.",
  "git.init initializes the connected folder with branch main.",
  "A commit or push on a protected branch such as main is refused before anyone is asked; create a branch first.",
  "The Chat's access mode decides whether the person approves first; commit and push always ask.",
].join(" ");

const WRITE_INPUT = object(
  {
    operation: { type: "string", enum: [...CHAT_GIT_WRITE_OPERATIONS] },
    paths: {
      type: "array",
      items: text(1024),
      minItems: 1,
      maxItems: CODING_RUNTIME_GIT_MAX_STAGE_PATHS,
    },
    all: { type: "boolean" },
    message: text(CHAT_GIT_COMMIT_MESSAGE_MAX_CHARS),
    branch: text(255),
    startPoint: text(255),
    strategy: { type: "string", enum: [...CHAT_GIT_PULL_STRATEGIES] },
    number: { type: "integer", minimum: 1, maximum: CHAT_GIT_PULL_REQUEST_MAX },
    remote: text(100),
  },
  ["operation"],
);

let descriptor: ToolDescriptor | undefined;
function writeDescriptor(): ToolDescriptor {
  descriptor ??= createToolDescriptor({
    toolRef: createToolRef("keiko.git.write", 1),
    description: DESCRIPTION,
    inputSchema: compileExternalCatalogSchema(WRITE_INPUT),
    resultSchema: compileExternalCatalogSchema(
      object(
        {
          operation: text(24),
          outcome: text(32),
          pathCount: { type: "integer", minimum: 0 },
          paths: {
            type: "array",
            items: text(MAX_RESULT_PATH_CHARS),
            maxItems: CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS,
          },
          reason: text(MAX_REASON_CHARS),
        },
        ["operation", "outcome", "pathCount"],
      ),
    ),
    effects: ["connector-access"],
    actionMapping: [{ action: CONNECTED_FOLDER_GIT_WRITE_TOOL, effects: ["connector-access"] }],
    policyReferences: ["adr-0098.d2", "adr-0129.d3", "adr-0138.d2"],
    handlerRequirement: { id: CONNECTED_FOLDER_GIT_WRITE_TOOL, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 16_384,
      maxResultBytes: MAX_RESULT_BYTES,
      maxResultCount: 1,
      maxDurationMs: GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  });
  return descriptor;
}

export function createChatGitWriteTool<Context extends ConnectedFolderToolContext>(
  deps: UiHandlerDeps,
): ManagedMcpTool<Context> {
  return {
    name: CONNECTED_FOLDER_GIT_WRITE_TOOL,
    title: "Change the connected repository",
    risk: "write",
    annotations: { openWorldHint: true, idempotentHint: false },
    descriptor: writeDescriptor(),
    execute: (args, context): Promise<ManagedMcpToolResult> => execute(deps, args, context),
  };
}
