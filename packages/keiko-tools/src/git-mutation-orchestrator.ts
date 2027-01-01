// The governed Git mutation orchestrator (Issue #472, Epic #470) — AC1.
//
// This is the single execution authority for governed local Git writes. Every supported mutation
// follows ONE repeatable path: resolve content-free inputs, run deterministic preflight, produce a
// content-free preview, evaluate org/repo policy, and — only when preflight passes, policy permits,
// and any required approval is satisfied — execute through the narrow local adapter and emit a
// structured result. The descriptive `GitDeliveryActionEnvelope` is always populated through the
// policy phase (it is the contract artifact preview/evidence consumers read); the `outcome` and
// `phaseReached` state precisely where enforcement halted and why, with no string parsing required.
//
// The orchestrator is deterministic given its injected dependencies (snapshot, clock, id generator,
// adapter). It performs no IO of its own: git execution lives behind the injected adapter, so the
// orchestrator is unit-testable with a fake adapter and never opens a parallel child_process path.

import type {
  GitDeliveryAbortableOperation,
  GitDeliveryActionEnvelope,
  GitDeliveryActionPreview,
  GitDeliveryRecoveryMetadata,
  GitDeliveryApprovalRequirement,
  GitDeliveryBlockReason,
  GitDeliveryEffectivePolicy,
  GitDeliveryExecutionResult,
  GitDeliveryOrgPolicyPack,
  GitDeliveryPolicyContext,
  GitDeliveryPolicyDecision,
  GitDeliveryProviderCapability,
  GitDeliveryRecoveryStrategyHint,
  GitDeliveryRepoPolicyPack,
  GitDeliveryResolvedInputs,
} from "@oscharko-dev/keiko-contracts";
import {
  evaluateGitDeliveryEffectivePolicy,
  evaluateGitPolicy,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import {
  GIT_DELIVERY_SCHEMA_VERSION,
  gitDeliveryRiskClassForInputs,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type {
  GitBranchCreateExecRequest,
  GitLocalMutationAdapter,
} from "./git-mutation-adapter.js";
import { isGitZeroObjectId } from "./git-head-state.js";
import type {
  GitPreflightFinding,
  GitPreflightReport,
  GitWorktreeSnapshot,
} from "./git-mutation-preflight.js";
import { evaluateGitPreflight } from "./git-mutation-preflight.js";
import { resolveGitDeliveryApprovalGate } from "./git-approval-gate.js";
import type {
  GitMutationFailureCategory,
  GitMutationLifecyclePhase,
} from "./git-mutation-taxonomy.js";
import { gitMutationCategoryForExecutionResult } from "./git-mutation-taxonomy.js";

// ─── Command union (the local mutation kinds this kernel executes) ──────────────────────────
// Carries concrete operands. The content-free contract inputs (counts/lengths) are DERIVED from
// these for the envelope, preflight, preview, and policy. Remote/provider kinds (push, pr-create,
// pr-update, merge) are part of the shared contract and are classified by preflight/policy, but
// their orchestrated EXECUTION is delivered by later slices (#476–#478) that extend this union and
// register their executors; #472 owns the local set.

export interface GitBranchCreateCommand {
  readonly kind: "branch-create";
  readonly branchName: string;
  readonly baseBranchName: string;
  readonly startPointRefHash: string;
  /** `revision`: the start is a commit, remote-tracking branch or detached HEAD, not a local branch. */
  readonly startPointKind?: "revision";
}

export interface GitBranchSwitchCommand {
  readonly kind: "branch-switch";
  readonly branchName: string;
}

export interface GitStageCommand {
  readonly hunkId?: string;
  readonly kind: "stage";
  readonly pathspecs: readonly string[];
  readonly includeUntracked: boolean;
  readonly worktreeDigest?: string;
  readonly verified?: import("./git-mutation-adapter.js").GitVerifiedCommitPrecondition;
}

export interface GitUnstageCommand {
  readonly kind: "unstage";
  readonly pathspecs: readonly string[];
  readonly verified?: import("./git-mutation-adapter.js").GitVerifiedCommitPrecondition;
}

export interface GitCommitCommand {
  readonly kind: "commit";
  readonly message: string;
  readonly allowEmpty: boolean;
  readonly verified?: import("./git-mutation-adapter.js").GitVerifiedCommitPrecondition;
}

export interface GitAbortCommand {
  readonly kind: "abort";
  readonly operationToAbort: GitDeliveryAbortableOperation;
  readonly preserveIndexChanges: boolean;
}

export interface GitRecoveryCommand {
  readonly kind: "recovery";
  readonly recoveryStrategyHint: GitDeliveryRecoveryStrategyHint;
  readonly targetRefHash: string;
  readonly affectedPathspecs: readonly string[];
}

export type GitMutationCommand =
  | GitBranchCreateCommand
  | GitBranchSwitchCommand
  | GitStageCommand
  | GitUnstageCommand
  | GitCommitCommand
  | GitAbortCommand
  | GitRecoveryCommand;

// ─── Request, dependencies, idempotency journal ─────────────────────────────────────────────

export interface GitMutationRequest {
  readonly command: GitMutationCommand;
  // The operator's approval state for this action. `{ required: false }` means no approval was
  // supplied; a granted approval is validated (and expiry-checked) when policy is approval-gated.
  readonly approval: GitDeliveryApprovalRequirement;
  // When set with a journal, a re-submitted request that already executed returns its prior result
  // instead of mutating the repository twice.
  readonly idempotencyKey?: string | undefined;
}

// A successfully executed mutation is recorded here so a retry with the same idempotency key short-
// circuits. Only `succeeded` outcomes are recorded — a failed or blocked action did not apply, so
// re-running it is the caller's intended retry, not a double-apply.
export interface GitMutationJournal {
  lookup(idempotencyKey: string): GitMutationLifecycleResult | undefined;
  record(idempotencyKey: string, result: GitMutationLifecycleResult): void;
}

export interface GitMutationOrchestratorDeps {
  readonly adapter: GitLocalMutationAdapter;
  readonly snapshot: GitWorktreeSnapshot;
  readonly orgPolicyPack?: GitDeliveryOrgPolicyPack | undefined;
  readonly repoPolicyPack?: GitDeliveryRepoPolicyPack | undefined;
  readonly activeProviderCapabilities?: readonly GitDeliveryProviderCapability[] | undefined;
  // Injected clock (approval-expiry comparison) and id generator (no randomness in this module).
  readonly now: () => number;
  readonly newActionId: () => string;
  readonly journal?: GitMutationJournal | undefined;
}

// ─── Outcome union (AC4 — status bound to category and payload) ──────────────────────────────

export type GitMutationOutcome =
  | { readonly status: "succeeded"; readonly executionResult: GitDeliveryExecutionResult }
  | { readonly status: "approval-required"; readonly requiredApprovers: readonly string[] }
  | {
      readonly status: "blocked";
      readonly category: "policy-block";
      readonly blockReason: GitDeliveryBlockReason;
    }
  | {
      readonly status: "blocked";
      readonly category: "preflight-block";
      readonly findings: readonly GitPreflightFinding[];
    }
  | {
      readonly status: "failed";
      readonly category: "execution-failure" | "provider-failure";
      readonly executionResult: GitDeliveryExecutionResult;
    }
  | {
      readonly status: "recovery-required";
      readonly category: "recovery-required";
      readonly executionResult: GitDeliveryExecutionResult;
    };

export interface GitMutationLifecycleResult {
  readonly envelope: GitDeliveryActionEnvelope;
  readonly outcome: GitMutationOutcome;
  readonly phaseReached: GitMutationLifecyclePhase;
  readonly preflight: GitPreflightReport;
  // Set where the gateway knows a failed attempt's recovery better than its error code does.
  readonly recovery?: Pick<GitDeliveryRecoveryMetadata, "disposition" | "actionHint"> | undefined;
}

// Convenience accessor: the failure category for any non-success outcome, or undefined for a
// success / approval hold. Lets consumers branch on category without re-deriving it.
export function gitMutationOutcomeFailureCategory(
  outcome: GitMutationOutcome,
): GitMutationFailureCategory | undefined {
  if (
    outcome.status === "blocked" ||
    outcome.status === "failed" ||
    outcome.status === "recovery-required"
  ) {
    return outcome.category;
  }
  return undefined;
}

const UTF8 = new TextEncoder();

// ─── Phase 1: resolve content-free inputs ────────────────────────────────────────────────────

function deriveResolvedInputs(
  command: GitMutationCommand,
  snapshot: GitWorktreeSnapshot,
): GitDeliveryResolvedInputs {
  switch (command.kind) {
    case "branch-create":
      return {
        kind: "branch-create",
        branchName: command.branchName,
        baseBranchName: command.baseBranchName,
        startPointRefHash: command.startPointRefHash,
        ...(command.startPointKind === undefined ? {} : { startPointKind: command.startPointKind }),
      };
    case "branch-switch":
      return { kind: "branch-switch", branchName: command.branchName };
    case "stage":
      return {
        kind: "stage",
        pathCount: command.pathspecs.length,
        includesUntracked: command.includeUntracked,
      };
    case "unstage":
      return { kind: "unstage", pathCount: command.pathspecs.length };
    case "commit":
      return {
        kind: "commit",
        messageByteLength: UTF8.encode(command.message).length,
        stagedPathCount: snapshot.stagedFileCount,
        allowEmptyCommit: command.allowEmpty,
      };
    case "abort":
      return {
        kind: "abort",
        operationToAbort: command.operationToAbort,
        preserveIndexChanges: command.preserveIndexChanges,
      };
    case "recovery":
      return {
        kind: "recovery",
        recoveryStrategyHint: command.recoveryStrategyHint,
        targetRefHash: command.targetRefHash,
        affectedPathCount: command.affectedPathspecs.length,
      };
    default:
      return assertNever(command);
  }
}

// The branch a policy branch-pattern constraint is evaluated against: the new branch for a create,
// otherwise the branch HEAD points at (undefined when detached).
function targetBranchName(
  command: GitMutationCommand,
  snapshot: GitWorktreeSnapshot,
): string | undefined {
  if (command.kind === "branch-create" || command.kind === "branch-switch") {
    // For create, the new branch; for switch, the branch HEAD will point at after the switch — both
    // are what a branch-pattern policy constraint must be evaluated against.
    return command.branchName;
  }
  return snapshot.currentBranchName;
}

// ─── Phase 3: content-free preview ─────────────────────────────────────────────────────────────

function buildPreview(
  command: GitMutationCommand,
  snapshot: GitWorktreeSnapshot,
): GitDeliveryActionPreview {
  const affected = targetBranchName(command, snapshot);
  const base = {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    wouldCreateRemoteBranch: false, // local kernel never touches a remote
    wouldTriggerChecks: false,
  } as const;
  const fileCount = previewFileCount(command, snapshot);
  return {
    ...base,
    ...(affected !== undefined ? { affectedBranchName: affected } : {}),
    ...(fileCount !== undefined ? { estimatedFileCount: fileCount } : {}),
  };
}

function previewFileCount(
  command: GitMutationCommand,
  snapshot: GitWorktreeSnapshot,
): number | undefined {
  switch (command.kind) {
    case "stage":
    case "unstage":
      return command.pathspecs.length;
    case "commit":
      return snapshot.stagedFileCount;
    case "recovery":
      return command.affectedPathspecs.length;
    case "branch-create":
    case "branch-switch":
    case "abort":
      return undefined;
    default:
      return assertNever(command);
  }
}

// ─── Phase 4: policy gate ────────────────────────────────────────────────────────────────────
// A resolved gate decision: either proceed to execution, hold for approval, or block with a typed
// reason. Approval-required and policy-block are returned to the caller without executing.

type PolicyGate =
  | { readonly proceed: true }
  | {
      readonly proceed: false;
      readonly status: "approval-required";
      readonly requiredApprovers: readonly string[];
    }
  | {
      readonly proceed: false;
      readonly status: "policy-block";
      readonly blockReason: GitDeliveryBlockReason;
    };

// KEIKO-0535: delegates to the one shared approval-gate resolver (git-approval-gate.ts) instead of
// re-deriving valid/expired/absent + KEIKO-0147's identity check locally, then maps the canonical
// result onto this file's own PolicyGate shape — the same shape every existing caller already
// consumes, so behavior is unchanged.
function resolveApprovalGate(
  decision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  now: number,
): PolicyGate {
  const gate = resolveGitDeliveryApprovalGate(decision, approval, now);
  if (gate.proceed) {
    return { proceed: true };
  }
  if (gate.status === "approval-required") {
    return { proceed: false, status: "approval-required", requiredApprovers: gate.approvers };
  }
  return { proceed: false, status: "policy-block", blockReason: gate.blockReason };
}

// Delegates effective constraint resolution to the contract-owned evaluator so every execution and
// preview surface applies the same first-block-reason semantics.
function effectivePolicyFor(
  decision: GitDeliveryPolicyDecision,
  inputs: GitDeliveryResolvedInputs,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
): GitDeliveryEffectivePolicy {
  return evaluateGitDeliveryEffectivePolicy(decision, {
    riskClass: gitDeliveryRiskClassForInputs(inputs),
    targetBranchName: target,
    activeProviderCapabilities: capabilities,
  });
}

function resolvePolicyGate(
  decision: GitDeliveryPolicyDecision,
  inputs: GitDeliveryResolvedInputs,
  request: GitMutationRequest,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  now: number,
): PolicyGate {
  const effective = effectivePolicyFor(decision, inputs, target, capabilities);
  if (effective.outcome === "allowed") {
    return { proceed: true };
  }
  if (effective.outcome === "blocked") {
    return { proceed: false, status: "policy-block", blockReason: effective.blockReason };
  }
  return resolveApprovalGate(decision, request.approval, now);
}

// ─── Phase 5: execution dispatch ─────────────────────────────────────────────────────────────

function dispatchStage(
  command: GitStageCommand,
  adapter: GitLocalMutationAdapter,
): Promise<GitDeliveryExecutionResult> {
  return adapter.stage({
    ...(command.hunkId === undefined ? {} : { hunkId: command.hunkId }),
    pathspecs: command.pathspecs,
    ...(command.worktreeDigest === undefined ? {} : { worktreeDigest: command.worktreeDigest }),
    ...(command.verified === undefined ? {} : { verified: command.verified }),
  });
}

// A zero start point is the unborn head: nothing to branch from, so HEAD is re-pointed (#4491).
function branchCreateRequest(command: GitBranchCreateCommand): GitBranchCreateExecRequest {
  return {
    branchName: command.branchName,
    startPointRefHash: command.startPointRefHash,
    ...(isGitZeroObjectId(command.startPointRefHash)
      ? { fromUnbornBranch: command.baseBranchName }
      : {}),
  };
}

function dispatchExecution(
  command: GitMutationCommand,
  adapter: GitLocalMutationAdapter,
): Promise<GitDeliveryExecutionResult> {
  switch (command.kind) {
    case "branch-create":
      return adapter.createBranch(branchCreateRequest(command));
    case "branch-switch":
      return adapter.switchBranch({ branchName: command.branchName });
    case "stage":
      return dispatchStage(command, adapter);
    case "unstage":
      return adapter.unstage({
        pathspecs: command.pathspecs,
        ...(command.verified === undefined ? {} : { verified: command.verified }),
      });
    case "commit":
      return adapter.commit({
        message: command.message,
        allowEmpty: command.allowEmpty,
        ...(command.verified === undefined ? {} : { verified: command.verified }),
      });
    case "abort":
      return adapter.abort({ operationToAbort: command.operationToAbort });
    case "recovery":
      return adapter.recover({
        recoveryStrategyHint: command.recoveryStrategyHint,
        targetRefHash: command.targetRefHash,
        pathspecs: command.affectedPathspecs,
      });
    default:
      return assertNever(command);
  }
}

function outcomeForExecution(result: GitDeliveryExecutionResult): GitMutationOutcome {
  if (result.outcome === "succeeded") {
    return { status: "succeeded", executionResult: result };
  }
  const category: GitMutationFailureCategory =
    gitMutationCategoryForExecutionResult(result) ?? "execution-failure";
  if (category === "recovery-required") {
    return { status: "recovery-required", category, executionResult: result };
  }
  if (category === "preflight-block" || category === "policy-block") {
    // Execution results never carry these categories; classify conservatively rather than widen the
    // failed-outcome union.
    return { status: "failed", category: "execution-failure", executionResult: result };
  }
  return { status: "failed", category, executionResult: result };
}

// ─── Envelope assembly ─────────────────────────────────────────────────────────────────────────

function assembleEnvelope(
  actionId: string,
  inputs: GitDeliveryResolvedInputs,
  policyDecision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  preview: GitDeliveryActionPreview,
  executionResult: GitDeliveryExecutionResult | undefined,
): GitDeliveryActionEnvelope {
  // kind === inputs.kind holds by construction, so the literal is a sound member of the envelope
  // union; the single cast mirrors the contract module's own validated-construction idiom.
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    actionId,
    kind: inputs.kind,
    resolvedInputs: inputs,
    policyDecision,
    approvalRequirement: approval,
    preview,
    ...(executionResult !== undefined ? { executionResult } : {}),
  } as GitDeliveryActionEnvelope;
}

// ─── Orchestration entry point ───────────────────────────────────────────────────────────────

// The descriptive artifacts computed once per lifecycle: content-free inputs, the preflight report,
// the preview, the policy decision, and the action id. Every gate and the final result are built
// from this prep so the resolve→preflight→preview→policy work happens exactly once.
interface LifecyclePrep {
  readonly request: GitMutationRequest;
  readonly inputs: GitDeliveryResolvedInputs;
  readonly preflight: GitPreflightReport;
  readonly preview: GitDeliveryActionPreview;
  readonly target: string | undefined;
  readonly capabilities: readonly GitDeliveryProviderCapability[];
  readonly policyDecision: GitDeliveryPolicyDecision;
  readonly actionId: string;
}

type GitMutationPolicyDeps = Pick<
  GitMutationOrchestratorDeps,
  "snapshot" | "orgPolicyPack" | "repoPolicyPack" | "activeProviderCapabilities"
>;

// The policy inputs of one command against one snapshot: what the gate and its preview both read.
function policyInputsOf(
  command: GitMutationCommand,
  deps: GitMutationPolicyDeps,
): Pick<LifecyclePrep, "inputs" | "target" | "capabilities" | "policyDecision"> {
  const inputs = deriveResolvedInputs(command, deps.snapshot);
  const target = targetBranchName(command, deps.snapshot);
  const capabilities = deps.activeProviderCapabilities ?? [];
  const policyContext: GitDeliveryPolicyContext = {
    actionKind: inputs.kind,
    activeProviderCapabilities: capabilities,
    ...(target !== undefined ? { targetBranchName: target } : {}),
  };
  const policyDecision = evaluateGitPolicy(deps.orgPolicyPack, deps.repoPolicyPack, policyContext);
  return { inputs, target, capabilities, policyDecision };
}

/**
 * The first refusal {@link runGitMutation}'s gates would give this command against this snapshot —
 * a blocking preflight finding, then a policy block — or undefined. A surface that asks a person
 * first uses it so a write the gates refuse is refused before the question, never after the
 * approval. The gates still run at execution, against the snapshot read then.
 */
export function previewGitMutationRefusal(
  command: GitMutationCommand,
  deps: GitMutationPolicyDeps,
): GitPreflightFinding["code"] | GitDeliveryBlockReason | undefined {
  const { inputs, target, capabilities, policyDecision } = policyInputsOf(command, deps);
  const blocking = evaluateGitPreflight(inputs, deps.snapshot).blocking[0];
  if (blocking !== undefined) return blocking.code;
  const effective = effectivePolicyFor(policyDecision, inputs, target, capabilities);
  return effective.outcome === "blocked" ? effective.blockReason : undefined;
}

function prepareLifecycle(
  request: GitMutationRequest,
  deps: GitMutationOrchestratorDeps,
): LifecyclePrep {
  const { command } = request;
  const { snapshot } = deps;
  const policy = policyInputsOf(command, deps);
  return {
    request,
    ...policy,
    preflight: evaluateGitPreflight(policy.inputs, snapshot),
    preview: buildPreview(command, snapshot),
    actionId: deps.newActionId(),
  };
}

function buildLifecycleResult(
  prep: LifecyclePrep,
  outcome: GitMutationOutcome,
  phaseReached: GitMutationLifecyclePhase,
  executionResult?: GitDeliveryExecutionResult,
): GitMutationLifecycleResult {
  return {
    envelope: assembleEnvelope(
      prep.actionId,
      prep.inputs,
      prep.policyDecision,
      prep.request.approval,
      prep.preview,
      executionResult,
    ),
    outcome,
    phaseReached,
    preflight: prep.preflight,
  };
}

export async function runGitMutation(
  request: GitMutationRequest,
  deps: GitMutationOrchestratorDeps,
): Promise<GitMutationLifecycleResult> {
  const journaled = lookupJournal(request, deps);
  if (journaled !== undefined) {
    return journaled;
  }

  const prep = prepareLifecycle(request, deps);

  // Enforcement gate 1: a blocking preflight finding halts before policy enforcement and execution.
  if (!prep.preflight.ok) {
    return buildLifecycleResult(
      prep,
      { status: "blocked", category: "preflight-block", findings: prep.preflight.blocking },
      "preflight",
    );
  }

  // Enforcement gate 2: policy must permit (and any required approval must be satisfied).
  const gate = resolvePolicyGate(
    prep.policyDecision,
    prep.inputs,
    request,
    prep.target,
    prep.capabilities,
    deps.now(),
  );
  if (!gate.proceed) {
    const outcome: GitMutationOutcome =
      gate.status === "approval-required"
        ? { status: "approval-required", requiredApprovers: gate.requiredApprovers }
        : { status: "blocked", category: "policy-block", blockReason: gate.blockReason };
    return buildLifecycleResult(prep, outcome, "policy");
  }

  // Execute through the narrow adapter and emit the structured result.
  const executionResult = await runAdapter(request.command, deps.adapter);
  const result = buildLifecycleResult(
    prep,
    outcomeForExecution(executionResult),
    "result",
    executionResult,
  );
  recordJournal(request, deps, result);
  return result;
}

function lookupJournal(
  request: GitMutationRequest,
  deps: GitMutationOrchestratorDeps,
): GitMutationLifecycleResult | undefined {
  if (request.idempotencyKey === undefined || deps.journal === undefined) {
    return undefined;
  }
  return deps.journal.lookup(request.idempotencyKey);
}

function recordJournal(
  request: GitMutationRequest,
  deps: GitMutationOrchestratorDeps,
  result: GitMutationLifecycleResult,
): void {
  if (
    request.idempotencyKey !== undefined &&
    deps.journal !== undefined &&
    result.outcome.status === "succeeded"
  ) {
    deps.journal.record(request.idempotencyKey, result);
  }
}

// Adapter calls are isolated so a thrown/rejected adapter (timeout, denial, internal fault) becomes
// a structured internal-error result rather than propagating out of the orchestrator.
async function runAdapter(
  command: GitMutationCommand,
  adapter: GitLocalMutationAdapter,
): Promise<GitDeliveryExecutionResult> {
  try {
    return await dispatchExecution(command, adapter);
  } catch {
    return {
      schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
      outcome: "failed",
      durationMs: 0,
      errorCode: "internal-error",
    };
  }
}

function assertNever(command: never): never {
  throw new Error(`unhandled git mutation command: ${JSON.stringify(command)}`);
}

// In-memory idempotency journal. Suitable for a single orchestration host; a durable journal (the
// evidence ledger, #474) implements the same port over persistent storage.
export function createInMemoryGitMutationJournal(): GitMutationJournal {
  const store = new Map<string, GitMutationLifecycleResult>();
  return {
    lookup: (key: string): GitMutationLifecycleResult | undefined => store.get(key),
    record: (key: string, result: GitMutationLifecycleResult): void => {
      store.set(key, result);
    },
  };
}
