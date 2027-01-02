import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import {
  isVerifiedCommitResult,
  type VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import type { GovernedSyncHead } from "./governedSyncHeads.js";
import type { GovernedTaskBranch } from "./governedTaskBranches.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import { resolveEffectiveCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  folderWorkspaceHead,
  isFolderWorkspace,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { CODING_RUNTIME_PATCH_BUDGET_BYTES } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  MAX_RUNTIME_MAX_DURATION_MINUTES,
  validateCodingWorkbenchIssueBinding,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";

import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeAuthorityFacts,
  WorkspaceInstance,
  ModelReasoningEffort,
} from "@oscharko-dev/keiko-contracts";

import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import type { CodingRuntimeLaunchResolver } from "./codingRuntimeOrchestrator.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import {
  codingRuntimeActionClassesForMode,
  codingRuntimeBudgetDigest,
  codingRuntimeCommandPolicyForMode,
  codingRuntimeConnectorScopesForMode,
  codingRuntimeConnectorScopesForSelection,
  codingRuntimeFactDigest,
  codingRuntimeNetworkPolicyForMode,
  type CodingRuntimeTrustedContext,
} from "./runtimeAuthorityService.js";
import {
  projectRuntimeAuthorityValue,
  projectRuntimeWorkspace,
} from "./runtimeAuthorityProjection.js";
import {
  CodingRuntimeLaunchResolutionError,
  type CodingRuntimeLaunchResolutionFailureReason,
} from "./launchFailure.js";

// The hard time bound of a minted Authority Envelope (ADR-0137 D2). It is an operator setting with
// fail-closed parsing, read once at composition (deps.ts) and copied into every newly minted
// envelope; it cannot alter a live envelope or reset its usage. Keiko does not limit tokens (#4346):
// the envelope carries no cumulative prompt allowance, and the former
// `KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS` setting is no longer read. Exhaustion of the duration
// still fails the run's next delegation closed; nothing here bypasses that.
// Owner decision 2026-11-24: Keiko runs on the customer's own models, so a new run gets the longest
// supported duration and the setting can only shorten it. The duration ends ordinary work; the
// tool-call count only stops a runaway loop, because a long ordinary run makes several hundred to
// more than a thousand calls.
const MINUTE_MS = 60_000;
export { MAX_RUNTIME_MAX_DURATION_MINUTES };
export const DEFAULT_RUNTIME_MAX_DURATION_MINUTES = 480;
const RUNTIME_MAX_TOOL_CALLS = 10_000;
const POSITIVE_DECIMAL_INTEGER = /^[1-9]\d*$/u;

function checkedRuntimeMaxDurationMinutes(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_RUNTIME_MAX_DURATION_MINUTES) {
    throw new RangeError("Coding runtime maximum duration is outside the supported range.");
  }
  return value;
}

/** Parses `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES`; absent keeps the default, invalid throws. */
export function configuredRuntimeMaxDurationMinutes(value: string | undefined): number {
  if (value === undefined) return DEFAULT_RUNTIME_MAX_DURATION_MINUTES;
  if (!POSITIVE_DECIMAL_INTEGER.test(value)) {
    throw new RangeError(
      "Coding runtime maximum duration must be a positive integer number of minutes.",
    );
  }
  return checkedRuntimeMaxDurationMinutes(Number(value));
}

/**
 * The envelope duration in milliseconds for a validated minute setting: the single source of
 * `budget.maxRuntimeMs`, `expiresAt`, the OpenCode turn-wait backstop and the safe-activity
 * retention floor, so none of those bounds can be shorter than the run they serve.
 */
export function runtimeMaxDurationMs(minutes: number): number {
  return checkedRuntimeMaxDurationMinutes(minutes) * MINUTE_MS;
}

type LaunchResolutionInput = Parameters<CodingRuntimeLaunchResolver["resolve"]>[0];

export interface ProductionWorkspaceAuthorityInput {
  /** Retained last successful runtime receipt; latest proposals never replace HEAD provenance. */
  readonly verifiedCommitResult?: (runId: string) => VerifiedCommitResult | undefined;
  /** The last head a governed fast-forward of the run wrote (governedSyncHeads.ts, #3902 AC2). */
  readonly governedSyncHead?: (runId: string) => GovernedSyncHead | undefined;
  /** The task branch Keiko's own `keiko_git_branch` moved the run onto (governedTaskBranches.ts, #3907). */
  readonly governedTaskBranch?: (runId: string) => GovernedTaskBranch | undefined;
  readonly workspaceLifecycle: Pick<
    WorkspaceLifecycleService,
    "getBoundWorkspace" | "admitTaskBranch" | "adoptTaskBranch"
  >;
  readonly managedTaskWorkspaceRoot: string;
  readonly deploymentCeiling: CodingWorkbenchMode;
  /** Trusted deployment ceiling for a newly minted run; never changes an existing envelope. */
  /**
   * Trusted envelope duration (minutes) for a newly minted run; `budget.maxRuntimeMs` and
   * `expiresAt` both derive from it. Absent keeps the default; out of range fails closed.
   */
  readonly maxDurationMinutes?: number | undefined;
  readonly readWorkspaceHead: (workspaceRoot: string, repositoryRoot: string) => string | undefined;
  readonly now?: (() => Date) | undefined;
  // When the deployment activates read-only public research (#2387), the base envelope admits the
  // network-egress action class and moves the network policy to governed-egress. This only opens
  // the CLASS; a specific fetch still requires a live research grant in the registry AND passes the
  // human-approval gate, so no grant means no outbound request (fail closed).
  readonly researchEgressEnabled?: boolean | undefined;
  readonly resolveManagedModelProfile?:
    | ((
        modelId: string | undefined,
        reasoningEffort: ModelReasoningEffort | undefined,
      ) => { readonly profileId: string; readonly reasoningEffort?: ModelReasoningEffort })
    | undefined;
  // Checks the managed model a start launches with when it is not ready now, before the start is
  // admitted; `resolveManagedModelProfile` then judges the answer (customer 1.3.4).
  readonly prepareManagedModel?:
    ((modelId: string | undefined, correlationId: string | undefined) => Promise<void>) | undefined;
}

// Exported so a caller that needs to project the SAME run-context connector-scope entitlement
// outside a minted context (epic #3384 correction 7: coding-context/codingRuntimeIssueIntake.ts's
// issue-context attachment) reuses this single rule rather than restating which scopes a mode
// grants.
export { DELIVERY_CONNECTOR_SCOPES } from "./runtimeAuthorityService.js";

export interface ProductionGitDeliveryModeGrants {
  readonly actionClasses: readonly CodingWorkbenchActionClass[];
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[];
}

// The smallest pure per-mode projection of what this module mints, exported so a Git-delivery test
// fixture can derive the exact production shape instead of restating the formula above (AGENTS.md
// §7 / epic #3384 correction 5, item 2: `runBoundAuthority.test-support.ts`'s
// `productionScopedGitDeliveryAuthority` calls this rather than keeping its own copy). Holds
// `researchEgressEnabled` at its production default (`false`): `network-egress` is therefore present
// only for `autonomous-delivery` (matching `runtimeActionClasses`'s own unconditional branch for
// that mode) and absent for `governed-assist`/`supervised-coding`, exactly what those modes mint
// outside an active research-egress grant.
export function productionGitDeliveryModeGrants(
  mode: CodingWorkbenchMode,
): ProductionGitDeliveryModeGrants {
  return {
    actionClasses: codingRuntimeActionClassesForMode(mode, false),
    connectorScopes: codingRuntimeConnectorScopesForMode(mode),
  };
}

export function resolveProductionRuntimeContext(
  input: ProductionWorkspaceAuthorityInput,
  request: LaunchResolutionInput,
): CodingRuntimeTrustedContext {
  const active = input.workspaceLifecycle.getBoundWorkspace?.(request.workspaceId, request.runId);
  if (active?.instance.workspaceId !== request.workspaceId) invalidWorkspace("active-workspace");
  const workspaceRoot = qualifiedWorkspaceRoot(
    input,
    request.workspaceRoot,
    active.binding.activeRoot,
    active.instance,
  );
  const head = workspaceHeadOf(input, workspaceRoot, active.instance);
  if (head === undefined || active.instance.lastVerifiedHead !== head) {
    invalidWorkspace("verified-head");
  }
  return contextFromActive(input, { ...request, workspaceRoot }, active.instance, head);
}

// A folder has no commit: its head is the folder identity stand-in the contract defines, never a
// Git read, so a plain directory is admitted on exactly the same containment, identity and
// verified-head checks as a repository (owner decision 2026-10-30).
function workspaceHeadOf(
  input: ProductionWorkspaceAuthorityInput,
  workspaceRoot: string,
  instance: WorkspaceInstance,
): string | undefined {
  return isFolderWorkspace(instance)
    ? folderWorkspaceHead(instance.gitdirIdentity)
    : input.readWorkspaceHead(workspaceRoot, instance.repositoryRoot);
}

// eslint-disable-next-line max-lines-per-function -- Explicit authority fields form one auditable policy manifest.
function contextFromActive(
  input: ProductionWorkspaceAuthorityInput,
  request: LaunchResolutionInput,
  instance: WorkspaceInstance,
  head: string,
): CodingRuntimeTrustedContext {
  const branch = instance.taskBranch;
  const now = input.now?.() ?? new Date();
  const maxRuntimeMs = runtimeMaxDurationMs(
    input.maxDurationMinutes ?? DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
  );
  const runtimeProfile = trustedRuntimeProfile(input, request);
  // ADR-0124 D2: authority is the fail-closed MINIMUM of the requested mode and the deployment
  // ceiling. Every capability below is derived from that minimum, never from the request. Deriving
  // from `request.requestedMode` widened authority by request: `runtimeAuthorityService` clamps only
  // the envelope's `effectiveMode` and copies these fields verbatim, so a run that asked for
  // `autonomous-delivery` under a lower ceiling was minted with a clamped mode but still carried
  // `delivery-substrate`, `connector-access`, `source-control.write` and a connector-scoped network
  // policy — which `codingToolAuthorityPort` and `gitDelivery/runBoundAuthority` both honour,
  // because they read the scopes, not the mode.
  const effectiveMode = resolveEffectiveCodingWorkbenchMode(
    request.requestedMode,
    input.deploymentCeiling,
  );
  const connectorScopes = codingRuntimeConnectorScopesForSelection(
    effectiveMode,
    request.jiraPodId !== undefined || request.jiraPod !== undefined,
    request.connectorScopes,
  );
  return {
    runId: request.runId,
    operatorId: request.serverPrincipal,
    taskId: instance.taskId,
    projectId: instance.repositoryId,
    projectDigest: digest(instance.repositoryRoot),
    workspaceId: privateWorkspaceId(instance.workspaceId),
    workspaceRoot: request.workspaceRoot,
    ...(isFolderWorkspace(instance) ? { workspaceKind: "folder" as const } : {}),
    branchRef: branch,
    branchHeadDigest: digest(head),
    ...issueBindingFromRequest(request, instance),
    branch: {
      baseRef: instance.baseBranch,
      headRef: branch,
      allowDetachedHead: false,
      allowedPrefixes: [branchPrefix(branch)],
    },
    deploymentCeiling: input.deploymentCeiling,
    runtimeSource: runtimeProfile.runtimeSource,
    actionClasses: codingRuntimeActionClassesForMode(effectiveMode, input.researchEgressEnabled),
    connectorScopes,
    modelProfile: {
      profileId: runtimeProfile.profileId,
      source: runtimeProfile.modelSource,
      supportsStreaming: true,
      supportsToolCalling: true,
      ...(runtimeProfile.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: runtimeProfile.reasoningEffort }),
    },
    commandPolicy: codingRuntimeCommandPolicyForMode(effectiveMode),
    networkPolicy: codingRuntimeNetworkPolicyForMode(
      effectiveMode,
      input.researchEgressEnabled,
      connectorScopes,
    ),
    gates: ["human-approval"],
    budget: {
      maxRuntimeMs,
      maxToolCalls: RUNTIME_MAX_TOOL_CALLS,
      // Owner decision 2026-10-28: 64 MiB per run, defined once next to the per-changeset cap.
      maxPatchBytes: CODING_RUNTIME_PATCH_BUDGET_BYTES,
    },
    expiresAt: new Date(now.getTime() + maxRuntimeMs).toISOString(),
  };
}

function issueBindingFromRequest(
  request: LaunchResolutionInput,
  instance: WorkspaceInstance,
): Pick<CodingRuntimeTrustedContext, "issueBinding"> {
  if (request.issueBinding === undefined) return {};
  const binding = validateCodingWorkbenchIssueBinding(request.issueBinding);
  if (
    !binding.ok ||
    binding.value.repositoryId !== instance.repositoryId ||
    binding.value.defaultBaseRef !== instance.baseBranch
  )
    invalidWorkspace("issue-binding");
  return { issueBinding: structuredClone(binding.value) };
}

type TrustedRuntimeProfile = Pick<CodingRuntimeTrustedContext, "runtimeSource"> & {
  readonly modelSource: CodingRuntimeTrustedContext["modelProfile"]["source"];
  readonly profileId: string;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
};

function codexSelectionFailure(
  request: LaunchResolutionInput,
): CodingRuntimeLaunchResolutionFailureReason | undefined {
  if (request.modelId !== undefined && request.reasoningEffort !== undefined) {
    return "codex-model-and-reasoning-unsupported";
  }
  if (request.modelId !== undefined) return "codex-model-selection-unsupported";
  if (request.reasoningEffort !== undefined) return "codex-reasoning-effort-unsupported";
  return undefined;
}

function managedSelectionFailure(
  request: LaunchResolutionInput,
): CodingRuntimeLaunchResolutionFailureReason | undefined {
  if (request.modelId !== undefined && request.reasoningEffort !== undefined) {
    return "managed-model-and-reasoning-unqualified";
  }
  if (request.modelId !== undefined) return "managed-model-unqualified";
  if (request.reasoningEffort !== undefined) return "managed-reasoning-effort-unqualified";
  return undefined;
}

function codexRuntimeProfile(request: LaunchResolutionInput): TrustedRuntimeProfile {
  const failure = codexSelectionFailure(request);
  if (failure !== undefined) throw new CodingRuntimeLaunchResolutionError(failure);
  return {
    runtimeSource: "codex-cli-adapter",
    modelSource: "chatgpt-codex-subscription-profile",
    profileId: "codex-subscription",
  };
}

function managedRuntimeProfile(
  input: ProductionWorkspaceAuthorityInput,
  request: LaunchResolutionInput,
): TrustedRuntimeProfile {
  const selected = input.resolveManagedModelProfile?.(request.modelId, request.reasoningEffort);
  const failure = managedSelectionFailure(request);
  if (selected === undefined && failure !== undefined) {
    throw new CodingRuntimeLaunchResolutionError(failure);
  }
  return {
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    profileId: selected?.profileId ?? "coding-safe-openai-compatible",
    ...(selected?.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: selected.reasoningEffort }),
  };
}

function trustedRuntimeProfile(
  input: ProductionWorkspaceAuthorityInput,
  request: LaunchResolutionInput,
): TrustedRuntimeProfile {
  return request.runtimePreference === "codex-subscription"
    ? codexRuntimeProfile(request)
    : managedRuntimeProfile(input, request);
}

export function productionRuntimeAuthorityFacts(
  input: ProductionWorkspaceAuthorityInput,
  context: CodingRuntimeTrustedContext,
): CodingWorkbenchRuntimeAuthorityFacts {
  if (!productionWorkspaceMatches(input, context)) {
    throw new CodingRuntimeLaunchRejectedError("workspace-unqualified", false, "workspace-drift");
  }
  const branch = projectedBranch(context.branch);
  const modelProfile = {
    ...context.modelProfile,
    profileId: projectRuntimeAuthorityValue("profile", context.modelProfile.profileId),
  };
  return {
    binding: {
      taskId: projectRuntimeAuthorityValue("task", context.taskId),
      projectId: projectRuntimeAuthorityValue("project", context.projectId),
      projectDigest: context.projectDigest,
      ...projectRuntimeWorkspace(context),
      branchRef: projectRuntimeAuthorityValue("branch", context.branchRef),
      branchHeadDigest: context.branchHeadDigest,
    },
    actionClasses: context.actionClasses,
    connectorScopes: context.connectorScopes,
    runtimeSource: context.runtimeSource,
    modelSource: context.modelProfile.source,
    budgetDigest: codingRuntimeBudgetDigest(context.budget),
    commandPolicyDigest: codingRuntimeFactDigest(context.commandPolicy),
    networkPolicyDigest: codingRuntimeFactDigest(context.networkPolicy),
    gatesDigest: codingRuntimeFactDigest(context.gates),
    branchConstraintsDigest: codingRuntimeFactDigest(branch),
    modelProfileDigest: codingRuntimeFactDigest(modelProfile),
    issueBindingDigest: context.issueBinding?.bindingDigest,
  };
}

function projectedBranch(
  branch: CodingRuntimeTrustedContext["branch"],
): CodingRuntimeTrustedContext["branch"] {
  const headRef = projectRuntimeAuthorityValue("branch", branch.headRef);
  return {
    ...branch,
    baseRef: projectRuntimeAuthorityValue("branch", branch.baseRef),
    headRef,
    allowedPrefixes: [headRef],
  };
}

// Fail closed on every failure, including a proof that could not run (IDENTITY_PROOF_FAILED): the
// lifecycle service logs that one at its source with its cause, so "does not match" here is never
// the only evidence of a transient disk failure (#3376 review).
export function productionWorkspaceMatches(
  input: ProductionWorkspaceAuthorityInput,
  context: CodingRuntimeTrustedContext,
  headMatches: typeof trustedHeadMatches = trustedHeadMatches,
  branchMatches: typeof trustedBranchMatches = trustedBranchMatches,
): boolean {
  try {
    const active = input.workspaceLifecycle.getBoundWorkspace?.(context.workspaceId, context.runId);
    if (active === undefined) return false;
    const workspaceRoot = qualifiedWorkspaceRoot(
      input,
      context.workspaceRoot,
      active.binding.activeRoot,
      active.instance,
    );
    const head = workspaceHeadOf(input, workspaceRoot, active.instance);
    return (
      trustedIdentityMatches(active.instance, context) &&
      branchMatches(input, active.instance, context) &&
      headMatches(input, active.instance, context, head)
    );
  } catch {
    return false;
  }
}

/**
 * The check an undo of a settled, held run is admitted under. The person may have committed since:
 * the head then is no longer the run's. A managed worktree must still stand on the head Keiko recorded
 * for it; a Local checkout is the person's own, its recorded head is its live one, so any commit of
 * theirs is admitted, and so is the branch they switched it to since: the Git window moves the binding
 * along (`prepareLocalCheckoutBranchFollow`). What an undo may write is proven per file, never by the
 * head or the branch name.
 */
export function heldWorkspaceMatches(
  input: ProductionWorkspaceAuthorityInput,
  context: CodingRuntimeTrustedContext,
): boolean {
  return productionWorkspaceMatches(
    input,
    context,
    (_input, instance, _context, head) => head !== undefined && instance.lastVerifiedHead === head,
    heldBranchMatches,
  );
}

function heldBranchMatches(
  input: ProductionWorkspaceAuthorityInput,
  instance: WorkspaceInstance,
  context: CodingRuntimeTrustedContext,
): boolean {
  return instance.executionLocation === "local" || trustedBranchMatches(input, instance, context);
}

function trustedIdentityMatches(
  instance: WorkspaceInstance,
  context: CodingRuntimeTrustedContext,
): boolean {
  return (
    instance.taskId === context.taskId &&
    instance.repositoryId === context.projectId &&
    digest(instance.repositoryRoot) === context.projectDigest &&
    instance.workspaceId === context.workspaceId
  );
}

function trustedBranchMatches(
  input: ProductionWorkspaceAuthorityInput,
  instance: WorkspaceInstance,
  context: CodingRuntimeTrustedContext,
): boolean {
  const rebound =
    context.runId === undefined ? undefined : input.governedTaskBranch?.(context.runId);
  // Once Keiko moved this run onto a task branch, that record is the only branch fact that holds:
  // the envelope's own branch is no longer where the workspace stands, and it must not match again.
  if (rebound !== undefined) return reboundBranchMatches(instance, context, rebound);
  return (
    instance.baseBranch === context.branch.baseRef &&
    instance.taskBranch === context.branchRef &&
    instance.taskBranch === context.branch.headRef &&
    !context.branch.allowDetachedHead &&
    context.branch.allowedPrefixes.length === 1 &&
    context.branch.allowedPrefixes[0] === branchPrefix(instance.taskBranch)
  );
}

// #3907: the branch a governed `keiko_git_branch` created for this very run in this very workspace,
// held to the same facts as a governed fast-forward's head: the run, the workspace and the live
// instance itself. The base branch is the envelope's own and never moves.
function reboundBranchMatches(
  instance: WorkspaceInstance,
  context: CodingRuntimeTrustedContext,
  rebound: GovernedTaskBranch,
): boolean {
  return (
    rebound.runId === context.runId &&
    rebound.workspaceDigest === digest(context.workspaceRoot) &&
    rebound.baseBranch === context.branch.baseRef &&
    instance.baseBranch === rebound.baseBranch &&
    instance.taskBranch === rebound.taskBranch &&
    !context.branch.allowDetachedHead
  );
}

function trustedHeadMatches(
  input: ProductionWorkspaceAuthorityInput,
  instance: WorkspaceInstance,
  context: CodingRuntimeTrustedContext,
  head: string | undefined,
): boolean {
  if (head === undefined || instance.lastVerifiedHead !== head) return false;
  if (digest(head) === context.branchHeadDigest) return true;
  if (context.runId === undefined) return false;
  if (governedSyncHeadMatches(input, context, head)) return true;
  const receipt = input.verifiedCommitResult?.(context.runId);
  if (!isVerifiedCommitResult(receipt) || receipt.status !== "succeeded") return false;
  return [
    receipt.runId === context.runId,
    receipt.headSha === head,
    receipt.workspaceDigest === digest(context.workspaceRoot),
    receipt.issueBindingDigest === context.issueBinding?.bindingDigest,
  ].every(Boolean);
}

// #3902 AC2: a head a governed fast-forward of this very run wrote in this very workspace, held to
// the same three facts as the verified commit's receipt above.
function governedSyncHeadMatches(
  input: ProductionWorkspaceAuthorityInput,
  context: CodingRuntimeTrustedContext,
  head: string,
): boolean {
  const synced = context.runId === undefined ? undefined : input.governedSyncHead?.(context.runId);
  return (
    synced !== undefined &&
    synced.runId === context.runId &&
    synced.headSha === head &&
    synced.workspaceDigest === digest(context.workspaceRoot)
  );
}

export function trustedManagedWorkspaceRoot(root: string): boolean {
  try {
    return isAbsolute(root) && realpathSync(root) === root;
  } catch {
    return false;
  }
}

function qualifiedWorkspaceRoot(
  input: ProductionWorkspaceAuthorityInput,
  requestRoot: string,
  activeRoot: string,
  instance: WorkspaceInstance,
): string {
  const managed = realpathSync(input.managedTaskWorkspaceRoot);
  const request = canonicalRoot(requestRoot);
  const active = canonicalRoot(activeRoot);
  const root = canonicalRoot(instance.managedWorktreePath);
  if (
    request !== active ||
    active !== root ||
    instance.lifecycleState !== "active" ||
    instance.health !== "healthy" ||
    instance.driftMarkers.length !== 0 ||
    !rootWithinSelectedWorkspace(managed, root, instance)
  ) {
    invalidWorkspace("workspace-instance");
  }
  return root;
}

function rootWithinSelectedWorkspace(
  managed: string,
  root: string,
  instance: WorkspaceInstance,
): boolean {
  if (instance.executionLocation === "local")
    return root === canonicalRoot(instance.repositoryRoot);
  const rel = relative(managed, root);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function canonicalRoot(root: string): string {
  if (!isAbsolute(root)) invalidWorkspace("root-not-absolute");
  const canonical = realpathSync(root);
  if (canonical !== root) invalidWorkspace("canonical-root");
  return canonical;
}

function branchPrefix(branch: string): string {
  const slash = branch.indexOf("/");
  return slash < 0 ? `${branch.slice(0, Math.min(branch.length, 8))}-` : branch.slice(0, slash + 1);
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// #3565 Observation 17: every workspace refusal names the check that refused it, so the log tells a
// symlinked or re-cased path (`canonical-root`) apart from a drifted instance or a stale head.
type WorkspaceRefusalReason =
  | "active-workspace"
  | "verified-head"
  | "issue-binding"
  | "workspace-instance"
  | "root-not-absolute"
  | "canonical-root";

function invalidWorkspace(reason: WorkspaceRefusalReason): never {
  throw new CodingRuntimeLaunchRejectedError("workspace-unqualified", false, reason);
}
