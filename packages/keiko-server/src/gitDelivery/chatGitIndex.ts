import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import {
  isChatGitIndexOperation,
  type ChatGitIndexOperation,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { CODING_RUNTIME_GIT_MAX_STAGE_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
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
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitStageCommand, GitUnstageCommand } from "@oscharko-dev/keiko-tools";
import type { ConnectedFolderToolContext } from "../connectedFolderTool.js";
import { CONNECTED_FOLDER_GIT_INDEX_TOOL } from "../connectedFolderToolName.js";
import { connectedRepositoryChatAuthority } from "../connected-folder-chat-authority.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { optionsWithDefaults, resolveConnectedGitRepository } from "../gitRoutes.js";
import { processServerLogSink } from "../process-log-sink.js";
import { planChatGitStage } from "./chatGitStagePlan.js";
import { matchesGitIndexSelection, type ChatGitIndexIntent } from "./chatGitIndexIntent.js";
import { approveChatGitIndex, type WaitForChatGitApproval } from "./chatGitWriteApproval.js";
import {
  executeGovernedMutation,
  resolveProjectWorkspace,
  type GitDeliveryExecutionSeams,
} from "./execution.js";

export interface ChatGitIndexSession {
  readonly chatId: string;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly wait: WaitForChatGitApproval;
  readonly intent: ChatGitIndexIntent;
}

const LOG = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.git.index",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/chatGitIndex.result",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["git.stage", "git.unstage", "invalid"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused", "approval-refused", "failed"],
    },
    pathCount: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["connected-folder-tool"],
  proofIds: ["chat.git.index.body-free"],
  releaseImpact: "minor",
});

type Outcome = (typeof LOG.fields.outcome.values)[number];

const ERROR_KIND = {
  refused: "authority-denied",
  "approval-refused": "authority-denied",
  failed: "unknown",
} as const satisfies Readonly<Record<Exclude<Outcome, "completed">, ActivityLogErrorKind>>;

interface IndexAttempt {
  readonly deps: UiHandlerDeps;
  readonly context: ConnectedFolderToolContext;
  readonly operation: ChatGitIndexOperation | "invalid";
  readonly startedAt: number;
}

function result(
  { deps, context, operation, startedAt }: IndexAttempt,
  outcome: Outcome,
  pathCount = 0,
): ManagedMcpToolResult {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      LOG,
      {
        correlationId: context.correlationId,
        ...(outcome === "completed" ? {} : { level: "warn", errorKind: ERROR_KIND[outcome] }),
      },
      { operation, outcome, pathCount, durationMs: Math.round(performance.now() - startedAt) },
    ),
  );
  const data = { operation, outcome, pathCount };
  return outcome === "completed" ? { data } : { data, isError: true };
}

function requestedPaths(args: CatalogJsonObject): readonly string[] | undefined {
  const { paths, all } = args;
  if (all === true) return paths === undefined ? ["."] : undefined;
  if (!Array.isArray(paths)) return undefined;
  const admitted = paths.filter(isRootRelativeFileIdentifier);
  return admitted.length > 0 && admitted.length === paths.length ? admitted : undefined;
}

interface PreparedIndexAction {
  readonly envelope: Extract<
    ReturnType<typeof connectedRepositoryChatAuthority.resolve>,
    { readonly ok: true }
  >["envelope"];
  readonly command: GitStageCommand | GitUnstageCommand;
  readonly workspace: WorkspaceInfo;
  readonly execution: GitDeliveryExecutionSeams;
  readonly current: () => boolean;
}

async function prepareIndexAction(
  attempt: IndexAttempt & { readonly operation: ChatGitIndexOperation },
  session: ChatGitIndexSession,
  requested: readonly string[],
): Promise<PreparedIndexAction | undefined> {
  const { deps, context, operation } = attempt;
  const { connectedFolder, correlationId, signal } = context;
  const current = (): boolean => !signal.aborted && context.beforeEffect();
  if (connectedFolder === undefined || connectedFolder.scope.relativePaths.length > 0 || !current())
    return undefined;
  const root = connectedFolder.scope.workspace.selectedRoot;
  const envelope = connectedRepositoryChatAuthority.resolve(
    deps,
    session.chatId,
    session.authority,
    new Date().toISOString(),
    correlationId,
  );
  if (!envelope.ok) return undefined;
  const workspace = await resolveIndexWorkspace(deps, root, correlationId, signal);
  if (workspace === undefined) return undefined;
  const execution = { activityLog: deps.activityLog, signal };
  const command = await planChatGitStage(
    {
      context: { workspace, signal, correlationId },
      execution,
      fs: connectedFolder.fs ?? nodeWorkspaceFs,
      current,
    },
    operation === "git.stage" ? "stage" : "unstage",
    requested,
  );
  if (command === undefined || command.pathspecs.some((path) => deps.redactor(path) !== path))
    return undefined;
  return { envelope: envelope.envelope, command, workspace, execution, current };
}

async function resolveIndexWorkspace(
  deps: UiHandlerDeps,
  root: string,
  correlationId: string,
  signal: AbortSignal,
): Promise<WorkspaceInfo | undefined> {
  const options = optionsWithDefaults(
    { ...deps.gitRouteOptions, abortSignal: signal },
    correlationId,
  );
  const repository = await resolveConnectedGitRepository(root, correlationId, deps, options);
  return "available" in repository ? undefined : resolveProjectWorkspace(deps, root);
}

async function applyIndexAction(
  attempt: IndexAttempt & { readonly operation: ChatGitIndexOperation },
  session: ChatGitIndexSession,
  requested: readonly string[],
  argumentsDigest: string,
): Promise<ManagedMcpToolResult> {
  const prepared = await prepareIndexAction(attempt, session, requested);
  if (prepared === undefined) return result(attempt, "refused");
  const {
    deps,
    operation,
    context: { actionId, correlationId, signal },
  } = attempt;
  if (actionId === undefined) return result(attempt, "refused");
  const { envelope, command, workspace, execution, current } = prepared;
  const pathCount = command.pathspecs.length;
  const decision = await approveChatGitIndex({
    deps,
    envelope,
    authority: session.authority,
    argumentsDigest,
    projectId: workspace.root,
    command,
    preview: {
      operation,
      pathCount,
      paths: command.pathspecs.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS),
    },
    invocationId: actionId,
    correlationId,
    current,
    signal,
    wait: session.wait,
    requiresConfirmation: !matchesGitIndexSelection(session.intent, requested),
  });
  if (decision?.current() !== true) return result(attempt, "approval-refused", pathCount);
  const applied = await executeGovernedMutation(
    command,
    decision.approval,
    workspace,
    deps,
    { ...execution, beforeIndexUpdate: decision.current },
    correlationId,
  );
  return result(
    attempt,
    applied.outcome.status === "succeeded" ? "completed" : "failed",
    pathCount,
  );
}

async function execute(
  deps: UiHandlerDeps,
  args: CatalogJsonObject,
  context: ConnectedFolderToolContext,
): Promise<ManagedMcpToolResult> {
  const startedAt = performance.now();
  const operation = args.operation;
  if (!isChatGitIndexOperation(operation))
    return result({ deps, context, operation: "invalid", startedAt }, "refused");
  const attempt = { deps, context, operation, startedAt };
  const session = context.gitIndex;
  const requested = requestedPaths(args);
  if (session?.intent.operation !== operation || requested === undefined)
    return result(attempt, "refused");
  try {
    return await applyIndexAction(attempt, session, requested, sha256Hex(canonicalise(args)));
  } catch (error) {
    if (context.signal.aborted) return result(attempt, "refused");
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: context.correlationId,
        operation: "chat.git.index",
        source: "chat-git-index",
        error,
        redact: () => "server-operation-failed",
      }),
    );
    return result(attempt, "failed");
  }
}

let descriptor: ToolDescriptor | undefined;
function indexDescriptor(): ToolDescriptor {
  descriptor ??= createToolDescriptor({
    toolRef: createToolRef("keiko.git.index", 1),
    description:
      "Stage or unstage changes in the registered repository connected to this Chat. The person must request the change in a standalone English or German instruction. Specify exact relative files or all changes. Unstaging preserves worktree changes.",
    inputSchema: compileExternalCatalogSchema(
      object(
        {
          operation: { type: "string", enum: ["git.stage", "git.unstage"] },
          paths: {
            type: "array",
            items: text(1024),
            minItems: 1,
            maxItems: CODING_RUNTIME_GIT_MAX_STAGE_PATHS,
          },
          all: { type: "boolean" },
        },
        ["operation"],
      ),
    ),
    resultSchema: compileExternalCatalogSchema(
      object(
        {
          operation: text(24),
          outcome: text(32),
          pathCount: { type: "integer", minimum: 0 },
        },
        ["operation", "outcome", "pathCount"],
      ),
    ),
    effects: ["connector-access"],
    actionMapping: [{ action: CONNECTED_FOLDER_GIT_INDEX_TOOL, effects: ["connector-access"] }],
    policyReferences: ["adr-0098.d2", "adr-0129.d3"],
    handlerRequirement: { id: CONNECTED_FOLDER_GIT_INDEX_TOOL, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 16_384,
      maxResultBytes: 1_024,
      maxResultCount: 1,
      maxDurationMs: GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  });
  return descriptor;
}

export function createChatGitIndexTool<Context extends ConnectedFolderToolContext>(
  deps: UiHandlerDeps,
): ManagedMcpTool<Context> {
  return {
    name: CONNECTED_FOLDER_GIT_INDEX_TOOL,
    title: "Stage or unstage repository changes",
    risk: "write",
    annotations: { openWorldHint: false, idempotentHint: true },
    descriptor: indexDescriptor(),
    execute: (args, context): Promise<ManagedMcpToolResult> => execute(deps, args, context),
  };
}
