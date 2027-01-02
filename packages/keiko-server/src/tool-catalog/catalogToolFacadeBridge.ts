import {
  type CatalogBindingPreparation,
  catalogHandlerReadiness,
  computeHandlerSetDigest,
  type CatalogBoundHandler,
} from "./catalogToolBinder.js";
import { codingCatalogConsumer } from "./catalogCodingConsumer.js";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  CHANGESET_EDIT_ARGUMENT_LIMITS,
  GOVERNED_CHANGESET_EDIT_TOOL_ID,
  type CatalogJsonValue,
  type ToolDescriptor,
  type ToolResultReason,
  type ToolResultStatus,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  EditorAgentConflictCode,
  EditorAgentFailureCode,
} from "@oscharko-dev/keiko-contracts";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  compileToolProjection,
  createKeikoToolCatalog,
  nativeTextSnapshotRegistrationSet,
  captureCatalogJson,
  lookupCatalogTool,
} from "@oscharko-dev/keiko-tool-catalog";
import type { CodingToolActionRequest, CodingToolResult } from "../coding-runtime/codingToolIpc.js";
import type {
  CodingToolAuthorityPort,
  CodingToolFacadeInput,
  CodingToolMutationGuard,
  CodingToolNativeReadBeginInput,
} from "../coding-runtime/codingToolFacadePorts.js";
import type { CodingToolAuthorityPreview } from "../coding-runtime/codingToolAuthorityPort.js";
import type { CodingToolInvocationRegistry } from "../coding-runtime/codingToolInvocationRegistry.js";
import {
  openCodeGatewayCatalogProjection,
  isOpenCodeVerificationId,
  type OpenCodeGatewayHandlerCoverage,
  type OpenCodeToolProfile,
} from "../coding-runtime/opencodeToolSchemas.js";
import type { OpenCodeOptionalToolName } from "../coding-runtime/opencodeLaunchProfile.js";
import { WORKSPACE_READ_CLEANUP_PENDING } from "../coding-runtime/codingToolGovernedDelegate.js";
import { WORKSPACE_DISCOVERY_REFUSAL_CODES } from "../coding-runtime/codingToolReadEditPorts.js";
import { COMMAND_RUN_MAX_DURATION_MS } from "../command-wall-time.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitToolLifecycleEvent, type CatalogLifecycleLogPort } from "./catalogToolLifecycle.js";
import {
  createCatalogToolBinderFromPreparation,
  deriveCatalogBindingPreparation,
  prepareCatalogToolBinder,
} from "./catalogToolDispatch.js";
import type {
  CatalogActionIdentity,
  CatalogHandlerContext,
  CatalogHandlerResult,
  CatalogToolBudgetPort,
  CatalogToolExecutionOverride,
  CatalogToolHandlerBinding,
  CatalogTrustedContext,
} from "./catalogToolPorts.js";
import { CatalogDispatchFault } from "./catalogToolRuntimeAuthority.js";

// Descriptor lookup only: the facade never binds a gateway offer, so it reads the catalog and its
// compiled projection directly instead of minting a request offer.
const OPENCODE_CATALOG_ADVERTISEMENT = openCodeGatewayCatalogProjection();
const OPENCODE_CATALOG_DESCRIPTORS = OPENCODE_CATALOG_ADVERTISEMENT.projection.tools.flatMap(
  (tool) => {
    const descriptor = lookupCatalogTool(OPENCODE_CATALOG_ADVERTISEMENT.catalog, tool.toolRef);
    return descriptor === undefined ? [] : [descriptor];
  },
);

const OPENCODE_DESCRIPTOR_BY_ID: ReadonlyMap<string, ToolDescriptor> = new Map(
  OPENCODE_CATALOG_DESCRIPTORS.map((descriptor) => [descriptor.toolRef.canonicalId, descriptor]),
);

const TOOL_CATALOG_DISPATCH_UNBOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "tool-catalog.dispatch-unbound",
  category: "security",
  owner: "keiko-server",
  emitter: "tool-catalog.catalogToolFacadeBridge.recordUnbound",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "read",
        "discover",
        "search",
        "edit",
        "command",
        "verification",
        "git",
        "delivery",
        "connector",
        "egress",
        "skill",
        "skill-discover",
        "child-agent",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["tool-catalog-dispatch-unbound"],
  proofIds: ["tool-catalog.dispatch-unbound.emitted-line"],
  releaseImpact: "patch",
});

export interface CanonicalCatalogContext {
  readonly runId: string;
  readonly correlationId: string;
  readonly workspaceRoot: string;
  readonly workspaceIdentity: string;
  readonly workspaceRevision: string;
  readonly authorityExpiresAt: string;
  readonly now: number;
}

export interface CanonicalCatalogFacadeBridgeInput {
  /** Fixed server producer, never a model/body selector; used only by the private Read profile. */
  readonly captureNativeReadAction?:
    | ((body: string) => Extract<CodingToolActionRequest, { readonly action: "read" }> | undefined)
    | undefined;
  /** Trusted constructor selection; never inferred from tool input. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /** Trusted constructor capability; never inferred from an incoming request. */
  readonly nativeTextSnapshotAvailable?: boolean | undefined;
  readonly authority: CodingToolAuthorityPort;
  readonly previewAuthority: CodingToolAuthorityPreview;
  readonly invocationRegistry: CodingToolInvocationRegistry;
  readonly context: () => CanonicalCatalogContext | undefined;
  readonly logPort: CatalogLifecycleLogPort;
  readonly approvalAvailable: boolean;
  readonly budgetPort?: CatalogToolBudgetPort | undefined;
  readonly unavailableOptionalTools?: () => ReadonlySet<OpenCodeOptionalToolName>;
  /** Monotonic elapsed-time source; settlement must never re-enter the live authority context. */
  readonly elapsedNow?: (() => number) | undefined;
}

export interface CanonicalCatalogFacadeBridge {
  readonly covers: (request: CodingToolActionRequest) => boolean;
  readonly recordUnbound: (
    request: Pick<CodingToolActionRequest, "action">,
    input: CodingToolFacadeInput,
  ) => void;
  readonly execute: (
    request: CodingToolActionRequest,
    input: CodingToolFacadeInput,
    run: (signal: AbortSignal, mutationGuard: CodingToolMutationGuard) => Promise<CodingToolResult>,
  ) => Promise<CodingToolResult>;
  readonly executeNativeReadInvocation?: (
    request: Extract<CodingToolActionRequest, { readonly action: "read" }>,
    input: CodingToolNativeReadBeginInput,
    run: (
      signal: AbortSignal,
      guard: CodingToolMutationGuard,
      invocationId: string,
    ) => Promise<CodingToolResult>,
  ) => Promise<CodingToolResult>;
  readonly executeTextSnapshot?: (
    request: Extract<CodingToolActionRequest, { readonly action: "read" }>,
    input: CodingToolFacadeInput,
    run: (signal: AbortSignal, mutationGuard: CodingToolMutationGuard) => Promise<CodingToolResult>,
  ) => Promise<CodingToolResult>;
}

interface CatalogAction {
  readonly toolId: string;
  readonly arguments: CatalogJsonValue;
}

function workspaceCatalogAction(request: CodingToolActionRequest): CatalogAction | undefined {
  if (request.action === "read")
    return request.startLine === undefined || request.maxLines === undefined
      ? undefined
      : {
          toolId: "keiko.workspace.read",
          arguments: {
            relativePath: request.relativePath,
            startLine: request.startLine,
            maxLines: request.maxLines,
          },
        };
  if (request.action === "discover")
    return {
      toolId: "keiko.workspace.discover",
      arguments: {
        mode: request.mode ?? "keywords",
        directory: request.directory ?? "",
        query: request.query,
        maxResults: request.maxResults,
      },
    };
  if (request.action !== "search" || request.repositoryRequest.kind !== "search") return undefined;
  const value = request.repositoryRequest;
  return {
    toolId: "keiko.repo.search",
    arguments: {
      mode: value.mode,
      query: value.query,
      caseSensitive: value.caseSensitive,
      includeGlobs: value.includeGlobs,
      excludeGlobs: value.excludeGlobs,
      maxResults: value.maxResults,
    },
  };
}

function editCatalogAction(
  request: Extract<CodingToolActionRequest, { readonly action: "edit" }>,
): CatalogAction {
  return {
    toolId: GOVERNED_CHANGESET_EDIT_TOOL_ID,
    arguments: captureCatalogJson(
      {
        changeset: {
          ...request.changeset,
          selectedFiles:
            request.changeset.selectedFiles ?? request.changeset.files.map((file) => file.file),
        },
      },
      undefined,
      CHANGESET_EDIT_ARGUMENT_LIMITS,
    ),
  };
}

// Exhaustive translation from the closed IPC action union into canonical catalog actions.
// eslint-disable-next-line complexity -- each branch names one contract-owned action variant
function catalogActionFor(request: CodingToolActionRequest): CatalogAction | undefined {
  if (request.action === "read" || request.action === "discover" || request.action === "search")
    return workspaceCatalogAction(request);
  if (request.action === "edit") return editCatalogAction(request);
  switch (request.action) {
    case "verification":
      return isOpenCodeVerificationId(request.verifierId)
        ? {
            toolId: "keiko.verification.run",
            arguments: {
              verifierId: request.verifierId,
              targetPath: request.targetPath ?? "",
              packageDir: request.packageDir ?? "",
            },
          }
        : undefined;
    case "egress":
      return { toolId: "keiko.research.fetch", arguments: { target: request.target } };
    case "skill":
      return { toolId: "keiko.skill.invoke", arguments: { skillId: request.skillId } };
    case "skill-discover":
      return { toolId: "keiko.skill.discover", arguments: {} };
    case "child-agent":
      return {
        toolId: "keiko.child.run",
        arguments: { objective: request.objective, maxToolCalls: request.maxToolCalls },
      };
    case "git":
      return gitCatalogAction(request);
    case "delivery":
      return deliveryCatalogAction(request);
    default:
      return undefined;
  }
}

// The governed command action is no catalog tool: the governed delegate runs it through the command
// runner at the command ceiling (30 minutes, owner decision 2026-11-24), already approved by the
// redeemed proof it carries, and it settles one grace past that work, like the verification tool.
const GOVERNED_COMMAND_SETTLEMENT_BUDGET_MS =
  COMMAND_RUN_MAX_DURATION_MS + GOVERNED_TOOL_SETTLEMENT_GRACE_MS;

/**
 * The settlement budget of the tool a facade request dispatches to: its catalog budget, the governed
 * command's own budget, or undefined for a request no catalog tool serves. The sidecar tool bridge's
 * deadline is derived from this one declaration (PR #3452, F43/F44), so a governed command is no
 * longer cut off at the bridge's 120-second default while its runner allows 30 minutes.
 */
export function openCodeCatalogSettlementBudgetMs(
  request: CodingToolActionRequest,
): number | undefined {
  if (request.action === "command") return GOVERNED_COMMAND_SETTLEMENT_BUDGET_MS;
  const toolId = catalogActionFor(request)?.toolId;
  return toolId === undefined
    ? undefined
    : OPENCODE_DESCRIPTOR_BY_ID.get(toolId)?.bounds.maxDurationMs;
}

/**
 * Whether the tool a request dispatches to may hold its slot for minutes: exactly the tools whose
 * settlement budget exceeds the sandbox default (verification at its derived budget, the proposal
 * tools, which add the operator's approval wait, the governed command at its 30-minute ceiling and
 * the Git reads, whose budget outlasts a host with slow process creation). The workspace scans are
 * the exception.
 * The facade and the tool bridge count them in a lane of their own, so a read or search is never
 * refused `busy` because eight approvals or long builds are pending (audit 2026-11-06, finding 9).
 */
export function openCodeToolMayAwaitOperator(request: CodingToolActionRequest): boolean {
  // A workspace scan has a long budget for large projects but waits for nobody: it stays in the lane
  // that pending approvals and long builds cannot fill.
  if (request.action === "search" || request.action === "discover") return false;
  const budgetMs = openCodeCatalogSettlementBudgetMs(request);
  return budgetMs !== undefined && budgetMs > DEFAULT_SANDBOX_POLICY.defaultTimeoutMs;
}

function gitCatalogAction(
  request: Extract<CodingToolActionRequest, { readonly action: "git" }>,
): CatalogAction | undefined {
  if (request.operation === "status") return { toolId: "keiko.git.status", arguments: {} };
  if (request.operation === "diff")
    return {
      toolId: "keiko.git.diff",
      arguments: { scope: request.scope, paths: [...request.paths] },
    };
  if (request.operation === "ci")
    return {
      toolId: "keiko.ci.status",
      arguments: { forceFresh: request.forceFresh ?? false },
    };
  // #3902 AC2: one governed fetch or fast-forward pull.
  if (request.operation === "fetch" || request.operation === "pull")
    return { toolId: "keiko.git.sync", arguments: { pull: request.operation === "pull" } };
  return gitIndexOrBranchCatalogAction(request);
}

// Staging and its inverse, their shared redemption (#3902 AC2) and the governed task branch (#3907).
function gitIndexOrBranchCatalogAction(
  request: Extract<CodingToolActionRequest, { readonly action: "git" }>,
): CatalogAction | undefined {
  if (request.operation === "branch")
    return { toolId: "keiko.git.branch", arguments: { name: request.branchName } };
  if (request.operation !== "stage" && request.operation !== "unstage") return undefined;
  // Unstaging is staging's inverse under the same proposal and redemption (#3902 AC2).
  return request.phase === "propose"
    ? {
        toolId: "keiko.git.stage",
        arguments: { paths: [...request.paths], unstage: request.operation === "unstage" },
      }
    : {
        toolId: "keiko.git.execute",
        arguments: { kind: request.operation, proposalId: request.proposalId },
      };
}

function deliveryCatalogAction(
  request: Extract<CodingToolActionRequest, { readonly action: "delivery" }>,
): CatalogAction | undefined {
  if (request.intent === "merge" || request.phase === undefined || request.phase === "reconcile")
    return undefined;
  if (request.phase === "execute")
    return request.proposalId === undefined
      ? undefined
      : {
          toolId: "keiko.git.execute",
          arguments: { kind: request.intent, proposalId: request.proposalId },
        };
  if (request.intent === "commit")
    return request.message === undefined
      ? undefined
      : { toolId: "keiko.git.commit", arguments: { message: request.message } };
  if (request.intent === "push") return { toolId: "keiko.git.push", arguments: {} };
  return request.title === undefined
    ? undefined
    : { toolId: "keiko.git.pullrequest", arguments: { title: request.title } };
}

type RequestIdentity = Readonly<{ actionId: string; idempotencyKey: string }>;

function workspaceRepresentative(
  canonicalId: string,
  base: RequestIdentity,
): CodingToolActionRequest | undefined {
  if (canonicalId === "keiko.workspace.discover")
    return { ...base, action: "discover", query: "*", maxResults: 1 };
  if (canonicalId === "keiko.native.workspace.text.snapshot")
    return { ...base, action: "read", relativePath: "README.md" };
  if (canonicalId === "keiko.workspace.read")
    return { ...base, action: "read", relativePath: "README.md", startLine: 1, maxLines: 1 };
  if (canonicalId !== "keiko.repo.search") return undefined;
  return {
    ...base,
    action: "search",
    repositoryRequest: {
      kind: "search",
      mode: "literal",
      query: "x",
      caseSensitive: false,
      includeGlobs: [],
      excludeGlobs: [],
      maxResults: 1,
    },
  };
}

function auxiliaryRepresentative(
  canonicalId: string,
  base: RequestIdentity,
): CodingToolActionRequest | undefined {
  if (canonicalId === "keiko.verification.run")
    return { ...base, action: "verification", verifierId: "test" };
  if (canonicalId === "keiko.research.fetch")
    return { ...base, action: "egress", target: "https://example.invalid/" };
  if (canonicalId === "keiko.skill.invoke")
    return { ...base, action: "skill", skillId: "skl_fixture@1" };
  if (canonicalId === "keiko.skill.discover") return { ...base, action: "skill-discover" };
  if (canonicalId === "keiko.child.run")
    return { ...base, action: "child-agent", objective: "inspect", maxToolCalls: 1 };
  return undefined;
}

function deliveryRepresentative(
  canonicalId: string,
  base: RequestIdentity,
): CodingToolActionRequest {
  if (canonicalId === "keiko.git.status") return { ...base, action: "git", operation: "status" };
  if (canonicalId === "keiko.git.diff")
    return { ...base, action: "git", operation: "diff", scope: "working-tree", paths: ["a"] };
  if (canonicalId === "keiko.git.stage")
    return { ...base, action: "git", operation: "stage", phase: "propose", paths: ["a"] };
  if (canonicalId === "keiko.git.commit")
    return { ...base, action: "delivery", intent: "commit", phase: "propose", message: "change" };
  if (canonicalId === "keiko.git.push")
    return { ...base, action: "delivery", intent: "push", phase: "propose" };
  if (canonicalId === "keiko.git.pullrequest")
    return {
      ...base,
      action: "delivery",
      intent: "pull-request",
      phase: "propose",
      title: "Change",
    };
  if (canonicalId === "keiko.git.execute")
    return { ...base, action: "git", operation: "stage", phase: "execute", proposalId: "stage-1" };
  if (canonicalId === "keiko.git.sync") return { ...base, action: "git", operation: "pull" };
  if (canonicalId === "keiko.git.branch")
    return { ...base, action: "git", operation: "branch", branchName: "feature/x" };
  return { ...base, action: "git", operation: "ci", forceFresh: false };
}

function representative(
  canonicalId: string,
  identity: CatalogActionIdentity,
): CodingToolActionRequest {
  const base = { actionId: identity.actionId, idempotencyKey: identity.idempotencyKey };
  const workspace = workspaceRepresentative(canonicalId, base);
  if (workspace !== undefined) return workspace;
  if (canonicalId === GOVERNED_CHANGESET_EDIT_TOOL_ID)
    return {
      ...base,
      action: "edit",
      changeset: {
        patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n",
        files: [{ file: "a", expectedContentHash: "0".repeat(64) }],
        selectedFiles: ["a"],
      },
    };
  return auxiliaryRepresentative(canonicalId, base) ?? deliveryRepresentative(canonicalId, base);
}

function optionalUnavailable(
  canonicalId: string,
  unavailable: ReadonlySet<OpenCodeOptionalToolName>,
): boolean {
  return (
    (canonicalId === "keiko.research.fetch" && unavailable.has("keiko_research_fetch")) ||
    (canonicalId === "keiko.skill.invoke" && unavailable.has("keiko_skill")) ||
    (canonicalId === "keiko.skill.discover" && unavailable.has("keiko_skill_discover")) ||
    (canonicalId === "keiko.child.run" && unavailable.has("keiko_child_agent"))
  );
}

function receiptBudget(): CatalogToolBudgetPort {
  const live = new Set<string>();
  return {
    available: (_descriptor, context): boolean => !context.signal.aborted,
    reserve: (
      _descriptor,
      context,
      invocationId,
    ): { readonly reservationId: string } | undefined => {
      if (context.signal.aborted || live.has(invocationId)) return undefined;
      live.add(invocationId);
      return { reservationId: invocationId };
    },
    check: (reservation, context): boolean =>
      !context.signal.aborted && live.has(reservation.reservationId),
    commit: (reservation): void => {
      live.delete(reservation.reservationId);
    },
    release: (reservation): void => {
      live.delete(reservation.reservationId);
    },
  };
}

function trustedContext(
  context: CanonicalCatalogContext,
  input: CodingToolFacadeInput,
): CatalogTrustedContext | undefined {
  if (input.capability === undefined) return undefined;
  const signal = input.signal ?? new AbortController().signal;
  return {
    runId: context.runId,
    correlationId: context.correlationId,
    workspaceRoot: context.workspaceRoot,
    workspaceIdentity: context.workspaceIdentity,
    workspaceRevision: context.workspaceRevision,
    authority: input.capability,
    authorityExpiresAt: context.authorityExpiresAt,
    deadlineAt: context.authorityExpiresAt,
    signal,
  };
}

function bindingFor(
  descriptor: ToolDescriptor,
  request: CodingToolActionRequest,
  run: (signal: AbortSignal, mutationGuard: CodingToolMutationGuard) => Promise<CodingToolResult>,
  recordResult: (result: CodingToolResult) => void,
  unavailable: () => ReadonlySet<OpenCodeOptionalToolName>,
): CatalogToolHandlerBinding {
  return {
    toolRef: descriptor.toolRef,
    descriptorDigest: descriptor.descriptorDigest,
    handlerId: descriptor.handlerRequirement.id,
    handlerVersion: descriptor.handlerRequirement.contractVersion,
    catalogAction: descriptor.actionMapping[0]?.action ?? "",
    readiness: () =>
      optionalUnavailable(descriptor.toolRef.canonicalId, unavailable()) ? "unavailable" : "ready",
    previewAction: (identity) => representative(descriptor.toolRef.canonicalId, identity),
    actionFor: (_argumentsValue, identity) =>
      descriptor.toolRef.canonicalId === catalogActionFor(request)?.toolId
        ? { ...request, actionId: identity.actionId, idempotencyKey: identity.idempotencyKey }
        : representative(descriptor.toolRef.canonicalId, identity),
    execute: async (
      _argumentsValue,
      context: CatalogHandlerContext,
    ): Promise<CatalogHandlerResult> => {
      const result = await run(context.signal, context.mutationGuard);
      recordResult(result);
      if (result.status === "failed" && !isExecutedVerificationOutcome(request, result))
        throw handlerFault(result);
      return {
        data: captureCatalogJson(result),
        resultCount: 1,
        page: { truncated: false, reason: "none", cursor: null },
      };
    },
  };
}

function executionOverride(
  descriptor: ToolDescriptor,
  request: CodingToolActionRequest,
  run: (
    signal: AbortSignal,
    mutationGuard: CodingToolMutationGuard,
    invocationId: string,
  ) => Promise<CodingToolResult>,
  recordResult: (result: CodingToolResult) => void,
  captureNativeReadAction?: CanonicalCatalogFacadeBridgeInput["captureNativeReadAction"],
): CatalogToolExecutionOverride {
  return {
    toolRef: descriptor.toolRef,
    ...(captureNativeReadAction === undefined
      ? {}
      : {
          captureNativeReadAction: (value: CatalogJsonValue) =>
            captureNativeReadAction(JSON.stringify(value)),
        }),
    actionFor: (_argumentsValue, identity) => ({
      ...request,
      actionId: identity.actionId,
      idempotencyKey: identity.idempotencyKey,
    }),
    execute: async (_argumentsValue, context): Promise<CatalogHandlerResult> => {
      const result = await run(context.signal, context.mutationGuard, context.invocationId);
      recordResult(result);
      if (result.status === "failed" && !isExecutedVerificationOutcome(request, result))
        throw handlerFault(result);
      return {
        data: captureCatalogJson(result),
        resultCount: 1,
        page: { truncated: false, reason: "none", cursor: null },
      };
    },
  };
}

type CatalogDispatchOutcome = Awaited<
  ReturnType<ReturnType<typeof createCatalogToolBinderFromPreparation>["dispatch"]>
>;

// A handler that ran and refused the request settles as that verdict: a stale base or unsaved
// buffer, a patch or precondition the file does not meet, a path outside the workspace or denied by
// policy, an approval still owed, an editor that is busy, timed out, cancelled or not connected, a
// read of a missing, non-text or oversized file. Only a bare failure -- no closed reason, or one
// this table does not know -- is a handler fault, which the lifecycle logs at error level and
// which opens a support incident (#3615).
type HandlerRefusal = readonly [Exclude<ToolResultStatus, "completed">, ToolResultReason];

// The outcomes of a verification the runner EXECUTED and reported on: a red test run
// (VERIFICATION_FAILED), a step that reached the wall-time or a resource limit
// (VERIFICATION_TIMED_OUT, VERIFICATION_RESOURCE_EXCEEDED; the facade names the limit to the model)
// and a report whose steps were skipped, denied or cancelled (VERIFICATION_NOT_RUN, which the facade
// guides the model to act on, never a check failing). All are completed verification effects, not a
// broken catalog handler: settling them as `handler-failed` opened a support incident for a verdict. Preserve the governed failed
// result for the model while the catalog records that its handler ran successfully. Refusals before
// the runner and infrastructure failures still take the fault path below.
const EXECUTED_VERIFICATION_OUTCOME_CODES: ReadonlySet<string> = new Set([
  "VERIFICATION_FAILED",
  "VERIFICATION_TIMED_OUT",
  "VERIFICATION_RESOURCE_EXCEEDED",
  "VERIFICATION_NOT_RUN",
  "VERIFICATION_ISOLATION_UNAVAILABLE",
]);
function isExecutedVerificationOutcome(
  request: CodingToolActionRequest,
  result: Extract<CodingToolResult, { readonly status: "failed" }>,
): boolean {
  const code = result.evidence[0]?.code;
  return (
    request.action === "verification" &&
    code !== undefined &&
    EXECUTED_VERIFICATION_OUTCOME_CODES.has(code)
  );
}
// Every editor-agent conflict and failure code is classified here, so a code added to the contract
// fails the build until it is (PR #3617 review). `undefined` keeps a code a handler fault. An
// editor that is not connected, or a language provider the workspace cannot serve, is a capability
// that is unavailable right now, not a Keiko fault: none of them settles as `failed`.
const EDITOR_REFUSALS: Readonly<
  Record<EditorAgentConflictCode | EditorAgentFailureCode, HandlerRefusal | undefined>
> = {
  DIRTY: ["invalid", "workspace-stale"],
  VERSION_MISMATCH: ["invalid", "workspace-stale"],
  CONTENT_HASH_MISMATCH: ["invalid", "workspace-stale"],
  NO_ACTIVE_SESSION: ["invalid", "unsupported-capability"],
  NO_ACTIVE_BRIDGE: ["invalid", "unsupported-capability"],
  INVALID_EDITS: ["invalid", "invalid-arguments"],
  OUT_OF_SCOPE: ["denied", "workspace-denied"],
  DECOMPOSE_PER_ROOT: ["invalid", "invalid-arguments"],
  PRECONDITION_REQUIRED: ["invalid", "invalid-arguments"],
  POLICY_DENIED: ["denied", "workspace-denied"],
  APPROVAL_REQUIRED: ["denied", "approval-required"],
  TIMED_OUT: ["timeout", "deadline-exceeded"],
  QUEUE_FULL: ["busy", "capacity-exhausted"],
  CANCELLED: ["cancelled", "explicit-cancellation"],
  PROVIDER_UNAVAILABLE: ["invalid", "unsupported-capability"],
  UNSUPPORTED_OPERATION: ["invalid", "unsupported-capability"],
  LIMIT_EXCEEDED: ["invalid", "invalid-arguments"],
  DUPLICATE_ACTION: ["invalid", "replay-conflict"],
  MUTATION_IN_FLIGHT: ["busy", "invocation-in-flight"],
};
const HANDLER_REFUSALS: ReadonlyMap<string, HandlerRefusal> = new Map<string, HandlerRefusal>([
  ...Object.entries(EDITOR_REFUSALS).flatMap(([code, refusal]): [string, HandlerRefusal][] =>
    refusal === undefined ? [] : [[code, refusal]],
  ),
  // The workspace the run is bound to stopped resolving: the run lost its authority to edit.
  ["WORKSPACE_ACCESS_LOST", ["denied", "workspace-denied"]],
  ["EDIT_IDENTITY_MISMATCH", ["denied", "workspace-denied"]],
  ["EDIT_LEASE_REFUSED", ["denied", "workspace-denied"]],
  ["EDIT_OUTSIDE_WORKSPACE", ["denied", "workspace-denied"]],
  ["EDIT_WORKSPACE_UNAVAILABLE", ["invalid", "unsupported-capability"]],
  ["EDIT_REVIEW_REQUIRED", ["denied", "approval-required"]],
  ["EDIT_VALIDATION_FAILED", ["invalid", "invalid-arguments"]],
  ["EDIT_WRITE_BUSY", ["busy", "invocation-in-flight"]],
  ["EDIT_LEASE_ROLLED_BACK", ["denied", "workspace-denied"]],
  ["EDIT_CANCELLED_ROLLED_BACK", ["cancelled", "explicit-cancellation"]],
  ["workspace-read-denied", ["denied", "workspace-denied"]],
  ["workspace-read-not-found", ["invalid", "invalid-arguments"]],
  [WORKSPACE_READ_CLEANUP_PENDING, ["busy", "invocation-in-flight"]],
  ["workspace-read-not-text", ["invalid", "invalid-arguments"]],
  ["workspace-read-too-large", ["invalid", "invalid-arguments"]],
  ["workspace-read-changed", ["invalid", "workspace-stale"]],
  // A discovery refused for the model's own request: a path outside the run, invalid arguments, or
  // a walk past its deadline. A handler fault would open a support incident for each (#4130 lab).
  [WORKSPACE_DISCOVERY_REFUSAL_CODES.SCOPE_DENIED, ["denied", "workspace-denied"]],
  [WORKSPACE_DISCOVERY_REFUSAL_CODES.INVALID_REQUEST, ["invalid", "invalid-arguments"]],
  [WORKSPACE_DISCOVERY_REFUSAL_CODES.TIMEOUT, ["timeout", "deadline-exceeded"]],
]);

function handlerFault(
  result: Extract<CodingToolResult, { readonly status: "failed" }>,
): CatalogDispatchFault {
  const code = result.evidence[0]?.code;
  const refusal = code === undefined ? undefined : HANDLER_REFUSALS.get(code);
  return refusal === undefined
    ? new CatalogDispatchFault("failed", "handler-failed")
    : new CatalogDispatchFault(refusal[0], refusal[1]);
}

function handlerVerdict(status: ToolResultStatus, reason: ToolResultReason): boolean {
  if (status === "failed" && reason === "handler-failed") return true;
  return [...HANDLER_REFUSALS.values()].some(
    ([refusalStatus, refusalReason]) => refusalStatus === status && refusalReason === reason,
  );
}

// The facade result of a handler that ran reaches the model unchanged, whether it completed, failed,
// or refused the request; the catalog's own verdict only replaces a result no handler produced.
function preservedExecutedResult(
  outcome: CatalogDispatchOutcome,
  executed: CodingToolResult | undefined,
): CodingToolResult | undefined {
  if (outcome.kind === "replayed") return undefined;
  if (outcome.result.status === "completed" && executed !== undefined) return executed;
  return executed?.status === "failed" &&
    handlerVerdict(outcome.result.status, outcome.result.reason)
    ? executed
    : undefined;
}

function resultFor(
  outcome: CatalogDispatchOutcome,
  executed: CodingToolResult | undefined,
): CodingToolResult {
  if (outcome.kind === "replayed") return { status: "denied", evidence: [] };
  const preserved = preservedExecutedResult(outcome, executed);
  if (preserved !== undefined) return preserved;
  if (outcome.result.status !== "completed") {
    return { status: outcome.result.status, evidence: [] };
  }
  return { status: "failed", evidence: [] };
}

function expiredResult(request: CodingToolActionRequest): CodingToolResult {
  return request.action === "search"
    ? { status: "failed", evidence: [], reasonCode: "search-authority-revoked" }
    : { status: "denied", evidence: [] };
}

function emitExpiredBinding(
  advertisement: ReturnType<typeof openCodeGatewayCatalogProjection>,
  context: CanonicalCatalogContext,
  logPort: CatalogLifecycleLogPort,
): void {
  emitToolLifecycleEvent(logPort, {
    op: "tool-catalog.bind-unavailable",
    correlationId: context.correlationId,
    catalogRevision: advertisement.projection.catalogRevision,
    profile: advertisement.projection.profile,
    projectionDigest: advertisement.projection.projectionDigest,
    readiness: "unavailable",
    reason: "authority-expired",
  });
}

function composedBindings(
  descriptors: readonly ToolDescriptor[],
  request: CodingToolActionRequest,
  run: (signal: AbortSignal, mutationGuard: CodingToolMutationGuard) => Promise<CodingToolResult>,
  recordResult: (result: CodingToolResult) => void,
  unavailable: ReadonlySet<OpenCodeOptionalToolName>,
): readonly CatalogToolHandlerBinding[] {
  return descriptors.flatMap((descriptor) =>
    optionalUnavailable(descriptor.toolRef.canonicalId, unavailable)
      ? []
      : [bindingFor(descriptor, request, run, recordResult, () => unavailable)],
  );
}

function preparedBindings(
  request: CodingToolActionRequest,
  unavailable: () => ReadonlySet<OpenCodeOptionalToolName>,
  descriptors: readonly ToolDescriptor[] = OPENCODE_CATALOG_DESCRIPTORS,
): readonly CatalogToolHandlerBinding[] {
  return descriptors.map((descriptor) =>
    bindingFor(
      descriptor,
      request,
      (): Promise<CodingToolResult> =>
        Promise.reject(new CatalogDispatchFault("failed", "handler-unavailable")),
      () => undefined,
      unavailable,
    ),
  );
}

function catalogAdvertisementForProfile(
  profile: OpenCodeToolProfile,
): ReturnType<typeof openCodeGatewayCatalogProjection> {
  return profile === "direct"
    ? OPENCODE_CATALOG_ADVERTISEMENT
    : openCodeGatewayCatalogProjection(profile);
}

/** The same concrete OpenCode handler composition used for dispatch, projected for advertisement. */
export function createCanonicalOpenCodeHandlerCoverage(
  unavailable: ReadonlySet<OpenCodeOptionalToolName>,
  profile: OpenCodeToolProfile = "direct",
): OpenCodeGatewayHandlerCoverage {
  const advertisement = catalogAdvertisementForProfile(profile);
  const descriptors = OPENCODE_CATALOG_DESCRIPTORS;
  const fallback = representative("keiko.workspace.discover", {
    actionId: "coverage",
    idempotencyKey: "coverage",
  });
  const bindings = composedBindings(
    descriptors,
    fallback,
    (): Promise<CodingToolResult> =>
      Promise.reject(new CatalogDispatchFault("failed", "handler-unavailable")),
    () => undefined,
    unavailable,
  );
  const handlers: readonly CatalogBoundHandler[] = descriptors.map((descriptor) => ({
    descriptor,
    binding: bindings.find(
      (binding) => binding.toolRef.canonicalId === descriptor.toolRef.canonicalId,
    ),
  }));
  return {
    readinessByToolId: new Map(
      handlers.map((handler) => [
        handler.descriptor.toolRef.canonicalId,
        catalogHandlerReadiness(handler),
      ]),
    ),
    handlerSetDigest: computeHandlerSetDigest(advertisement.projection, handlers),
  };
}

interface PreparedDispatchBinder {
  readonly advertisement: ReturnType<typeof openCodeGatewayCatalogProjection>;
  readonly preparation: CatalogBindingPreparation;
  readonly preparationFor: (
    unavailable: ReadonlySet<OpenCodeOptionalToolName>,
  ) => CatalogBindingPreparation;
}

function unavailableKey(unavailable: ReadonlySet<OpenCodeOptionalToolName>): string {
  return [...unavailable].sort(compareStrings).join(",");
}

function prepareDispatchBinder(
  bridgeInput: CanonicalCatalogFacadeBridgeInput,
  advertisement = catalogAdvertisementForProfile(bridgeInput.toolProfile ?? "direct"),
): PreparedDispatchBinder {
  const fallback = representative("keiko.workspace.discover", {
    actionId: "catalog-composition",
    idempotencyKey: "catalog-composition",
  });
  const preparation = prepareCatalogToolBinder(
    {
      consumerPort: codingCatalogConsumer,
      projection: advertisement.projection,
      handlerBindings: preparedBindings(
        fallback,
        bridgeInput.unavailableOptionalTools ??
          ((): ReadonlySet<OpenCodeOptionalToolName> => new Set()),
        projectedDescriptors(advertisement),
      ),
      authorityPort: {
        preview: bridgeInput.previewAuthority,
        admit: bridgeInput.authority.admit,
      },
      budgetPort: bridgeInput.budgetPort ?? receiptBudget(),
      approvalPort: {
        available: () => bridgeInput.approvalAvailable,
        request: () => Promise.resolve(undefined),
      },
      logPort: bridgeInput.logPort,
    },
    advertisement.catalog,
  );
  const preparationsByAvailability = new Map<string, typeof preparation>([["", preparation]]);
  const preparationFor = (
    unavailable: ReadonlySet<OpenCodeOptionalToolName>,
  ): typeof preparation => {
    const key = unavailableKey(unavailable);
    const cached = preparationsByAvailability.get(key);
    if (cached !== undefined) return cached;
    const unavailableToolRefs = preparation.handlers.flatMap((handler) =>
      optionalUnavailable(handler.descriptor.toolRef.canonicalId, unavailable)
        ? [handler.descriptor.toolRef]
        : [],
    );
    const variant = deriveCatalogBindingPreparation(preparation, unavailableToolRefs);
    preparationsByAvailability.set(key, variant);
    return variant;
  };
  preparationFor(bridgeInput.unavailableOptionalTools?.() ?? new Set());
  return { advertisement, preparation, preparationFor };
}

function createDispatchBinder(
  bridgeInput: CanonicalCatalogFacadeBridgeInput,
  prepared: PreparedDispatchBinder,
  descriptor: ToolDescriptor,
  request: CodingToolActionRequest,
  facadeInput: CodingToolFacadeInput,
  run: (
    signal: AbortSignal,
    mutationGuard: CodingToolMutationGuard,
    invocationId: string,
  ) => Promise<CodingToolResult>,
  recordResult: (result: CodingToolResult) => void,
): ReturnType<typeof createCatalogToolBinderFromPreparation> {
  const current = bridgeInput.context();
  if (current === undefined) throw new TypeError("Catalog context unavailable");
  const elapsedNow = bridgeInput.elapsedNow ?? ((): number => performance.now());
  const elapsedStartedAt = elapsedNow();
  const unavailable = bridgeInput.unavailableOptionalTools?.() ?? new Set();
  return createCatalogToolBinderFromPreparation(
    prepared.preparationFor(unavailable),
    {
      catalog: prepared.advertisement.catalog,
      context: () => {
        const live = bridgeInput.context();
        const trusted = live === undefined ? undefined : trustedContext(live, facadeInput);
        if (trusted === undefined) throw new TypeError("Catalog context unavailable");
        return trusted;
      },
      now: () => current.now + Math.max(0, Math.floor(elapsedNow() - elapsedStartedAt)),
      mintId: randomUUID,
      invocationRegistry: bridgeInput.invocationRegistry,
    },
    executionOverride(
      descriptor,
      request,
      run,
      recordResult,
      prepared.advertisement.projection.profile.id === "opencode-native-read-invocation"
        ? bridgeInput.captureNativeReadAction
        : undefined,
    ),
  );
}

async function executeCanonical(
  bridgeInput: CanonicalCatalogFacadeBridgeInput,
  preparation: PreparedDispatchBinder,
  request: CodingToolActionRequest,
  facadeInput: CodingToolFacadeInput,
  run: (
    signal: AbortSignal,
    mutationGuard: CodingToolMutationGuard,
    invocationId: string,
  ) => Promise<CodingToolResult>,
  action: CatalogAction | undefined = catalogActionFor(request),
): Promise<CodingToolResult> {
  const current = bridgeInput.context();
  if (action === undefined || current === undefined) return { status: "denied", evidence: [] };
  if (trustedContext(current, facadeInput) === undefined) return { status: "denied", evidence: [] };
  if (Date.parse(current.authorityExpiresAt) <= current.now) {
    emitExpiredBinding(preparation.advertisement, current, bridgeInput.logPort);
    return expiredResult(request);
  }
  const descriptor = preparation.advertisement.projection.tools.find(
    (tool) => tool.toolRef.canonicalId === action.toolId,
  );
  if (descriptor === undefined) return { status: "denied", evidence: [] };
  let executed: CodingToolResult | undefined;
  const binder = createDispatchBinder(
    bridgeInput,
    preparation,
    descriptor,
    request,
    facadeInput,
    run,
    (result) => {
      executed = result;
    },
  );
  const offer = binder.offerTool(descriptor.toolRef);
  const outcome = await binder.dispatch(
    {
      kind: "bound",
      toolRef: descriptor.toolRef,
      projectionDigest: preparation.advertisement.projection.projectionDigest,
      offerId: offer.offerId,
      arguments: action.arguments,
    },
    { actionId: request.actionId, idempotencyKey: request.idempotencyKey },
  );
  return resultFor(outcome, executed);
}

function recordUnbound(
  bridgeInput: CanonicalCatalogFacadeBridgeInput,
  request: Pick<CodingToolActionRequest, "action">,
): void {
  const context = bridgeInput.context();
  bridgeInput.logPort.primary.write(
    activityLogEvent(
      TOOL_CATALOG_DISPATCH_UNBOUND_OPERATION,
      {
        level: "warn",
        correlationId: context?.correlationId ?? UNKNOWN_CORRELATION_ID,
        errorKind: "unavailable",
      },
      { action: request.action },
    ),
  );
}

export function createCanonicalCatalogFacadeBridge(
  bridgeInput: CanonicalCatalogFacadeBridgeInput,
): CanonicalCatalogFacadeBridge {
  const preparation = prepareDispatchBinder(bridgeInput);
  const snapshot =
    bridgeInput.nativeTextSnapshotAvailable === true
      ? prepareDispatchBinder(bridgeInput, nativeSnapshotAdvertisement())
      : undefined;
  const nativeRead =
    bridgeInput.nativeTextSnapshotAvailable === true
      ? prepareDispatchBinder(bridgeInput, nativeSnapshotAdvertisement("invocation"))
      : undefined;
  return {
    ...(nativeRead === undefined
      ? {}
      : {
          executeNativeReadInvocation: (
            request: Extract<CodingToolActionRequest, { readonly action: "read" }>,
            input: CodingToolNativeReadBeginInput,
            run: (
              signal: AbortSignal,
              guard: CodingToolMutationGuard,
              invocationId: string,
            ) => Promise<CodingToolResult>,
          ): Promise<CodingToolResult> =>
            executeCanonical(bridgeInput, nativeRead, request, input, run, {
              toolId: "keiko.native.workspace.read.invocation",
              arguments: {
                relativePath: request.relativePath,
                context: { ...input.context },
                offset: input.offset === undefined ? [] : [input.offset],
                limit: input.limit === undefined ? [] : [input.limit],
              },
            }),
        }),
    covers: (request): boolean => catalogActionFor(request) !== undefined,
    recordUnbound: (request, _facadeInput): void => {
      recordUnbound(bridgeInput, request);
    },
    execute: (request, facadeInput, run): Promise<CodingToolResult> =>
      executeCanonical(bridgeInput, preparation, request, facadeInput, run),
    ...(snapshot === undefined
      ? {}
      : {
          executeTextSnapshot: (request, facadeInput, run): Promise<CodingToolResult> =>
            executeNativeSnapshot(bridgeInput, snapshot, request, facadeInput, run),
        }),
  };
}

/** The existing request owner selects the canonical alias, never a caller-supplied display label. */
export function openCodeCatalogAliasFor(request: CodingToolActionRequest): string | undefined {
  const canonicalId = catalogActionFor(request)?.toolId;
  return OPENCODE_CATALOG_ADVERTISEMENT.projection.tools.find(
    (tool) => tool.toolRef.canonicalId === canonicalId,
  )?.alias;
}

function nativeSnapshotAdvertisement(
  kind: "snapshot" | "invocation" = "snapshot",
): ReturnType<typeof openCodeGatewayCatalogProjection> {
  const set = nativeTextSnapshotRegistrationSet(kind);
  const catalog = createKeikoToolCatalog([set]);
  return { catalog, projection: compileToolProjection(catalog, set.profile) };
}

async function executeNativeSnapshot(
  bridge: CanonicalCatalogFacadeBridgeInput,
  preparation: PreparedDispatchBinder,
  request: Extract<CodingToolActionRequest, { readonly action: "read" }>,
  input: CodingToolFacadeInput,
  run: (signal: AbortSignal, guard: CodingToolMutationGuard) => Promise<CodingToolResult>,
): Promise<CodingToolResult> {
  if (request.startLine !== undefined || request.maxLines !== undefined) {
    recordUnbound(bridge, request);
    return { status: "invalid", evidence: [] };
  }
  const result = await executeCanonical(bridge, preparation, request, input, run, {
    toolId: "keiko.native.workspace.text.snapshot",
    arguments: { relativePath: request.relativePath },
  });
  if (result.status !== "completed") return result;
  if (input.signal?.aborted === true || !bridge.previewAuthority(input.capability, request).ok) {
    recordUnbound(bridge, request);
    return { status: "denied", evidence: [] };
  }
  return result;
}

function projectedDescriptors(
  advertisement: ReturnType<typeof openCodeGatewayCatalogProjection>,
): readonly ToolDescriptor[] {
  return advertisement.projection.tools.flatMap((tool) => {
    const descriptor = lookupCatalogTool(advertisement.catalog, tool.toolRef);
    return descriptor === undefined ? [] : [descriptor];
  });
}
