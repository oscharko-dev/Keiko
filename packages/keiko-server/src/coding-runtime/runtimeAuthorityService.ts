import type { PrivateWorkspaceId } from "./runtimeAuthorityProjection.js";
import { CODING_RUN_PAUSE_CREDIT_MAX_MS } from "./codingRunActiveClock.js";
import { CODING_SESSION_READ_FAILURE_CODES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { randomBytes } from "node:crypto";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
// KEIKO-0577: replace the file-local digest()/canonicalJson() with the shared, architecturally
// correct helpers from @oscharko-dev/keiko-security so a second silently-diverging
// implementation of a security-relevant hashing primitive cannot drift further.
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchAuthorityEnvelope,
  CodingWorkbenchBranchConstraints,
  CodingWorkbenchBudget,
  CodingWorkbenchCommandPolicy,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchGate,
  CodingWorkbenchIssueBinding,
  CodingWorkbenchMode,
  CodingWorkbenchModelProfile,
  CodingWorkbenchNetworkPolicy,
  CodingWorkbenchRuntimeAuthorityEnvelope,
  CodingWorkbenchRuntimeAdapterKind,
  CodingWorkbenchRuntimeAuthorityFacts,
  CodingWorkbenchRuntimeExecutionBinding,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeDelegationUsage,
  CodingWorkbenchRuntimeIntent,
  CodingWorkbenchRuntimeMintConfirmation,
  CodingWorkbenchRuntimeState,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchRuntimeSource,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
  isLegalCodingWorkbenchRuntimeTransition,
  validateCodingWorkbenchRuntimeAuthorityEnvelope,
  validateCodingWorkbenchRuntimeMintConfirmation,
  validateCodingWorkbenchRuntimeState,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  codingWorkbenchPolicyEffectFor,
  isCodingWorkbenchModeWidening,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  EditorAgentAuthorityRegistry,
  editorAgentAuthorityEnvelopeDigest,
  editorAgentWorkspaceRootDigest,
  type EditorAgentRuntimeDelegationRequest,
} from "../editor/agentAuthorityRegistry.js";
import type {
  ActiveGitDeliveryDescriptionAuthority,
  ActiveGitDeliveryRunAuthority,
  GitDeliveryDescriptionAuthorityPort,
  GitDeliveryDescriptionAuthorityScope,
  GitDeliveryRunAuthorityPort,
} from "../gitDelivery/runBoundAuthority.js";
import {
  createInMemorySupervisedCodingApprovalStore,
  type SupervisedCodingApprovalBindingOnce,
  type SupervisedCodingApprovalStore,
} from "./supervisedCodingApprovalStore.js";
import {
  createInMemoryRuntimeCapabilityStore,
  type RuntimeCapabilityAudience,
  type RuntimeCapabilityBinding,
  type RuntimeCapabilityStore,
} from "./runtimeCapabilityStore.js";
import { COMMAND_RUN_MAX_DURATION_MS } from "../command-wall-time.js";
import {
  verifyRuntimeReapReceipt,
  verifyRuntimeRootExitReceipt,
  type RuntimeReapReceipt,
  type RuntimeRootExitReceipt,
} from "./runtimeProcessSupervisor.js";
import {
  projectRuntimeAuthorityValue,
  projectRuntimeWorkspace,
} from "./runtimeAuthorityProjection.js";
import {
  CodingRunPauseGate,
  type CodingRunPauseCall,
  type CodingRunPauseKeep,
  type CodingRunPausePass,
} from "./codingRunPauseHold.js";
import { CodingRunLivenessWatches, type CodingRunLiveness } from "./codingRunLiveness.js";
import type { CiRepairBudgetBlockReason } from "./codingRuntimeCiRepairBudgetTypes.js";

// Child tool mutations may only ever run against a RUNNING run; operator admissions (follow-up
// dispatch, abort, question answers) legitimately reach a paused run — sticky pause holds the
// runtime, not the human.
const STARTING_ONLY: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set(["starting"]);
const RUNNING_ONLY: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set(["running"]);
const OPERATOR_ADMISSIBLE_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "running",
  "paused",
]);
// #3390: the real race is not in the orchestrator's own local dispatch ordering -- production
// wiring (productionCodingRuntimePorts.ts's startProductionRuntime) already awaits the managed
// runtime's start() to completion, including both its "ready" and "running" authority
// transitions, before the orchestrator ever calls startInitialTurn. The actual window is earlier:
// mint() (activateMintedRuntime / stateForMint) sets runtimeState to "starting" -- with the
// authority ref, capability and tree binding already issued -- and that "starting" state
// persists for the full duration of the managed runtime's own start() call. If the underlying
// process becomes reachable and issues its own first model call before that start() promise
// settles, the reservation lands while runtimeState.state is still "starting", not "ready" or
// "running", and gets refused as an authority-resolution failure even though every other
// admission fact (audience, runId, envelopeDigest) already matches. "starting" is a legal
// interior state (LEGAL_TRANSITIONS.idle -> "starting" -> "ready" -> ...) and not a state a
// reservation could be replayed into from anywhere else, so it is safe to admit alongside
// "ready" and "running". Every other admitModelCall clause (audience, runId, envelopeDigest
// match, paused-state refusal) stays exactly as strict; only the running-only state gate widens.
const MODEL_CALL_ADMISSIBLE_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "starting",
  "ready",
  "running",
]);

// What refused a run's most recent model-call admission, by the limit it names (F9, #3873):
// `repair-runtime-limit`, the runtime limit a CI repair counts over its own work. `none` names no
// limit: the admission was granted, or something refused it that is not a bound of the run (a run
// state that admits no model call, or a CI-repair reason with no cause of its own).
type ModelCallRefusal = "none" | "repair-runtime-limit";

// The CI-repair budget counts the run's own `maxRuntimeMs` over the repair, so that refusal is the
// run's limit and nothing else is: a repair out of failed attempts, a withdrawn authority, a failed
// store or a drifting clock must not read as a time limit.
function ciRepairRefusal(reason: CiRepairBudgetBlockReason): ModelCallRefusal {
  return reason === "deadline-exhausted" ? "repair-runtime-limit" : "none";
}

type RuntimeAuthorityMintFailureStage =
  | "intent-binding"
  | "approval-digest"
  | "confirmation-consumption"
  | "envelope-validation"
  | "authority-registration"
  | "capability-issuance";

type RuntimeAuthorityMintFailureReason =
  | "model-source-mismatch"
  | "approval-digest-invalid"
  | "confirmation-refused"
  | "envelope-invalid"
  | "registration-refused"
  | "capability-issuance-refused";

const MINT_FAILURE_ERROR_KIND = {
  "model-source-mismatch": "authority-denied",
  "approval-digest-invalid": "validation-failed",
  "confirmation-refused": "authority-denied",
  "envelope-invalid": "validation-failed",
  "registration-refused": "authority-denied",
  "capability-issuance-refused": "authority-denied",
} satisfies Readonly<Record<RuntimeAuthorityMintFailureReason, ActivityLogErrorKind>>;

/**
 * The closed conditions a tool-path capability recheck can be refused for, and the error class each
 * clusters under in `keiko support analyze --clusters` — the same shape `MINT_FAILURE_ERROR_KIND`
 * gives a refused mint (owner review, 2026-09-10). `registry-refused` carries the registry's own
 * reason as a separate field so the class stays closed while the reason stays visible.
 */
type RevalidationRefusalCondition =
  | "state-not-admissible"
  | "tree-binding-missing"
  | "run-mismatch"
  | "delegation-mismatch"
  | "audience-mismatch"
  | "capability-invalid"
  | "registry-refused";
const REVALIDATION_REFUSAL_ERROR_KIND = {
  "state-not-admissible": "authority-denied",
  "tree-binding-missing": "authority-denied",
  "run-mismatch": "authority-denied",
  "delegation-mismatch": "authority-denied",
  "audience-mismatch": "authority-denied",
  "capability-invalid": "authority-denied",
  "registry-refused": "authority-denied",
} satisfies Readonly<Record<RevalidationRefusalCondition, ActivityLogErrorKind>>;

const CODING_RUNTIME_AUTHORITY_MINT_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.authority.mint-failed",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.runtimeAuthorityService.refuseMint",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "intent-binding",
        "approval-digest",
        "confirmation-consumption",
        "envelope-validation",
        "authority-registration",
        "capability-issuance",
      ],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "model-source-mismatch",
        "approval-digest-invalid",
        "confirmation-refused",
        "envelope-invalid",
        "registration-refused",
        "capability-issuance-refused",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-authority-mint"],
  proofIds: ["coding-runtime.authority.mint-failed.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_AUTHORITY_MINTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.authority.minted",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.runtimeAuthorityService.activateMintedRuntime",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    effectiveMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    actionClasses: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      maxItems: 7,
      values: [
        "workspace-read",
        "workspace-write",
        "command-execution",
        "verification",
        "connector-access",
        "network-egress",
        "delivery-substrate",
      ],
    },
    connectorScopes: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      maxItems: 7,
      values: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
        "knowledge-base.read",
        "knowledge-base.write",
      ],
    },
    networkPolicyMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["deny-all", "governed-egress", "connector-scoped-egress"],
    },
    // #3873: the minted envelope duration, so a run that later fails closed on expiry is
    // reconstructable from this one line (an operator setting, ADR-0137 D2). `required: false` only
    // because a record written before this field existed (1.2.0) lacks it, and a missing REQUIRED
    // field would read as an incomplete record; every line written since carries it.
    maxRuntimeMs: { type: "integer", dataClass: "duration", required: false },
    // The minted tool-call budget (#4346): Keiko does not limit tokens, so the envelope's remaining
    // count bound is the tool-call budget. Optional for the same reason as `maxRuntimeMs`.
    maxToolCalls: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "capability",
  failureClasses: ["coding-runtime-authority-mint"],
  proofIds: ["coding-runtime.authority.minted.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_DESCRIPTION_AUTHORITY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.description-authority",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.runtimeAuthorityService.logDescriptionAuthority",
  fields: {
    event: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["minted", "narrowed", "rejected"],
    },
    scopeDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    requestedMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    deploymentCeiling: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    effectiveMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery"],
    },
    expiresAtMs: { type: "integer", dataClass: "count", required: false },
    evictedCount: { type: "integer", dataClass: "count", required: false },
    retainedCount: { type: "integer", dataClass: "count", required: false },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["coding-runtime-description-authority"],
  proofIds: ["coding-runtime.description-authority.emitted-line"],
  releaseImpact: "patch",
});

const CODING_RUNTIME_AUTHORITY_REVALIDATION_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.authority.revalidation-refused",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.runtimeAuthorityService.recordRevalidationRefused",
  fields: {
    condition: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "state-not-admissible",
        "tree-binding-missing",
        "run-mismatch",
        "delegation-mismatch",
        "audience-mismatch",
        "capability-invalid",
        "registry-refused",
      ],
    },
    runtimeState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "idle",
        "starting",
        "ready",
        "running",
        "paused",
        "awaiting-approval",
        "stopping",
        "succeeded",
        "failed",
        "cancelled",
        "taken-over",
        "recovery-required",
      ],
    },
    admissibleStates: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      maxItems: 12,
      values: [
        "idle",
        "starting",
        "ready",
        "running",
        "paused",
        "awaiting-approval",
        "stopping",
        "succeeded",
        "failed",
        "cancelled",
        "taken-over",
        "recovery-required",
      ],
    },
    registryReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "runtime-unavailable",
        "active-run-conflict",
        "invalid-intent",
        "approval-activation-failed",
        "authority-resolution-failed",
        "authority-expired",
        "authority-replayed",
        "task-drift",
        "workspace-drift",
        "project-drift",
        "branch-drift",
        "scope-drift",
        "budget-drift",
        "authority-budget-exceeded",
        "source-drift",
        "runtime-failed",
        "native-memory-bound",
        "native-process-bound",
        "native-resource-monitor-unavailable",
        "revoked",
        "recovery-required",
        "replay-cap-exhausted",
        "issue-context-unavailable",
        "question-answer-rejected",
        "delivery-not-evidenced",
        "verification-not-evidenced",
        "model-unavailable",
        "workspace-unqualified",
        "prompt-allowance-exhausted",
        "envelope-duration-exhausted",
        "output-exhausted-repeated",
        "output-limit-reached",
        "provider-unavailable",
        "model-turn-failed",
        "edits-blocked",
        "edit-retries-exhausted",
        "runtime-supervisor-grants-acl",
        "runtime-supervisor-grants-directory",
        "runtime-supervisor-grants-capability",
        "runtime-supervisor-gateway-connect",
        "runtime-supervisor-gateway-admit",
        "runtime-supervisor-no-desktop",
        "runtime-supervisor-image-path",
        "runtime-supervisor-refused",
        "runtime-path-lookup-denied",
        ...CODING_SESSION_READ_FAILURE_CODES,
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-authority-revalidation"],
  proofIds: ["coding-runtime.authority.revalidation-refused.emitted-line"],
  releaseImpact: "patch",
});

function deliveryScopeGranted(mode: CodingWorkbenchMode): boolean {
  return codingWorkbenchPolicyEffectFor(mode, "delivery", "medium") !== "denied";
}

// ADR-0138 D2: workspace-contained effects (commands included) are approval-required, never
// denied outright, in Ask for approval. Deriving from the shared matrix -- the same pattern
// deliveryScopeGranted already uses -- instead of hardcoding a mode exclusion keeps this mint
// from silently diverging from the one evaluator every other workspace-contained action reads
// (codingToolAuthorityPort.ts's workspaceMediumRiskAllowed).
function commandExecutionGranted(mode: CodingWorkbenchMode): boolean {
  return codingWorkbenchPolicyEffectFor(mode, "workspace-contained", "medium") !== "denied";
}

export const DELIVERY_CONNECTOR_SCOPES: readonly CodingWorkbenchConnectorScope[] = [
  "source-control.read",
  "source-control.write",
];

export function codingRuntimeActionClassesForMode(
  mode: CodingWorkbenchMode,
  researchEgressEnabled: boolean | undefined,
): readonly CodingWorkbenchActionClass[] {
  const actionClasses: CodingWorkbenchActionClass[] = [
    "workspace-read",
    "workspace-write",
    "verification",
  ];
  if (commandExecutionGranted(mode)) actionClasses.push("command-execution");
  if (deliveryScopeGranted(mode)) actionClasses.push("delivery-substrate", "connector-access");
  if (researchEgressEnabled === true || mode === "autonomous-delivery") {
    actionClasses.push("network-egress");
  }
  return actionClasses;
}

export function codingRuntimeConnectorScopesForMode(
  mode: CodingWorkbenchMode,
): readonly CodingWorkbenchConnectorScope[] {
  return deliveryScopeGranted(mode) ? DELIVERY_CONNECTOR_SCOPES : [];
}

/** A ready Pod supplies ordinary Jira access; administration requires a separate human selection. */
export function codingRuntimeConnectorScopesForSelection(
  mode: CodingWorkbenchMode,
  jiraPodSelected: boolean,
  requested: readonly CodingWorkbenchConnectorScope[] | undefined,
): readonly CodingWorkbenchConnectorScope[] {
  const scopes = [...codingRuntimeConnectorScopesForMode(mode)];
  if (!jiraPodSelected) return scopes;
  scopes.push("issue-tracker.read", "issue-tracker.write");
  if (requested?.includes("issue-tracker.admin") === true) scopes.push("issue-tracker.admin");
  return scopes;
}

export function codingRuntimeNetworkPolicyForMode(
  mode: CodingWorkbenchMode,
  researchEgressEnabled: boolean | undefined,
  connectorScopes: readonly CodingWorkbenchConnectorScope[] = codingRuntimeConnectorScopesForMode(
    mode,
  ),
): CodingWorkbenchNetworkPolicy {
  // The connector scopes a mode carries follow deliveryScopeGranted (see
  // codingRuntimeConnectorScopesForMode), but the envelope contract
  // (validateNetworkPolicyConnectorScopesConsistency / validateNetworkPolicyActionClassConsistency)
  // requires networkPolicy.connectorScopes to be empty while the policy is deny-all. Below
  // autonomous-delivery without research egress the mint therefore stays deny-all with no scopes;
  // an approved connector-scoped request (git ci, "connector") is redeemed through the approval
  // proof, never through a scope smuggled onto a deny-all policy.
  if (mode === "autonomous-delivery") {
    return { mode: "connector-scoped-egress", allowLoopback: false, connectorScopes };
  }
  return researchEgressEnabled === true
    ? { mode: "governed-egress", allowLoopback: false, connectorScopes }
    : { mode: "deny-all", allowLoopback: false, connectorScopes: [] };
}

export function codingRuntimeCommandPolicyForMode(
  mode: CodingWorkbenchMode,
): CodingWorkbenchCommandPolicy {
  return {
    mode: commandExecutionGranted(mode) ? "governed" : "deny",
    allow: [],
    deny: [],
    maxCommandTimeoutMs: COMMAND_RUN_MAX_DURATION_MS,
    requirePerCommandApproval: mode !== "autonomous-delivery",
  };
}

function narrowedCommandPolicy(
  policy: CodingWorkbenchCommandPolicy,
  mode: CodingWorkbenchMode,
): CodingWorkbenchCommandPolicy {
  const ceiling = codingRuntimeCommandPolicyForMode(mode);
  return {
    ...policy,
    mode: policy.mode === "deny" || ceiling.mode === "deny" ? "deny" : policy.mode,
    requirePerCommandApproval:
      policy.requirePerCommandApproval || ceiling.requirePerCommandApproval,
  };
}

function narrowAuthorityToMode(
  authority: CodingWorkbenchAuthorityEnvelope,
  mode: CodingWorkbenchMode,
): CodingWorkbenchAuthorityEnvelope {
  if (authority.effectiveMode === mode) return authority;
  const retainGovernedResearch = authority.networkPolicy.mode === "governed-egress";
  const allowedActionClasses = codingRuntimeActionClassesForMode(mode, retainGovernedResearch);
  const allowedConnectorScopes = codingRuntimeConnectorScopesForSelection(
    mode,
    authority.connectorScopes.includes("issue-tracker.read"),
    authority.connectorScopes,
  );
  const connectorScopes = authority.connectorScopes.filter((value) =>
    allowedConnectorScopes.includes(value),
  );
  return {
    ...authority,
    effectiveMode: mode,
    actionClasses: authority.actionClasses.filter((value) => allowedActionClasses.includes(value)),
    connectorScopes,
    commandPolicy: narrowedCommandPolicy(authority.commandPolicy, mode),
    networkPolicy: codingRuntimeNetworkPolicyForMode(mode, retainGovernedResearch, connectorScopes),
  };
}

export interface CodingRuntimeTrustedContext {
  /** Captured before start confirmation; absent legacy contexts cannot execute verified commits. */
  readonly repositoryIdentity?: {
    readonly kind: "github-origin" | "foreign-origin" | "local";
    readonly digest: string;
  };
  /** Server-resolved launch identity; absent legacy contexts cannot adopt a committed head. */
  readonly runId?: string;
  readonly operatorId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly projectDigest: string;
  readonly workspaceId: PrivateWorkspaceId;
  readonly workspaceRoot: string;
  /**
   * `"folder"` for an ordinary directory bound without a repository (owner decision 2026-10-30):
   * its branch and head fields hold the contract's folder stand-ins, no repository identity is read
   * and repository delivery refuses with `repository-required`. Absent for a repository workspace.
   */
  readonly workspaceKind?: "folder";
  readonly branchRef: string;
  readonly branchHeadDigest: string;
  readonly issueBinding?: CodingWorkbenchIssueBinding | undefined;
  readonly branch: CodingWorkbenchBranchConstraints;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly actionClasses: readonly CodingWorkbenchActionClass[];
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[];
  readonly modelProfile: CodingWorkbenchModelProfile;
  readonly commandPolicy: CodingWorkbenchCommandPolicy;
  readonly networkPolicy: CodingWorkbenchNetworkPolicy;
  readonly gates: readonly CodingWorkbenchGate[];
  readonly budget: CodingWorkbenchBudget;
  readonly expiresAt: string;
}

export interface CodingRuntimeAuthorityRef {
  readonly runId: string;
  readonly envelopeDigest: string;
}
export type CodingRuntimeMintResult =
  | {
      readonly ok: true;
      readonly authorityRef: CodingRuntimeAuthorityRef;
      /** Server-private audience-separated Model Gateway secret. */
      readonly modelGatewayCapability: string;
      /** Server-private audience-separated governed-tool secret. */
      readonly toolFacadeCapability: string;
      readonly effectiveMode: CodingWorkbenchMode;
      /** Server-private per-launch supervisor binding; never project to browser or evidence. */
      readonly treeBindingId: string;
    }
  | { readonly ok: false; readonly reason: "active-run-conflict" | "authority-resolution-failed" };
export type CodingRuntimeResolution =
  | { readonly ok: true; readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope }
  | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode };

export type CodingRuntimeAuthorityBoundaryResult =
  | { readonly ok: true; readonly effectiveMode: CodingWorkbenchMode }
  | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode };

export interface CodingRuntimeCapabilityDelegationInput {
  readonly capability: string;
  readonly adapterKind: CodingWorkbenchRuntimeAdapterKind;
  readonly liveFacts: CodingWorkbenchRuntimeAuthorityFacts;
  readonly delegationId: string;
  readonly idempotencyKey: string;
  readonly usage: CodingWorkbenchRuntimeDelegationUsage;
  readonly workspaceRoot: string;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly nowIso: string;
}

export type CodingRuntimeCapabilityRecheckInput = Omit<
  CodingRuntimeCapabilityDelegationInput,
  "delegationId" | "idempotencyKey" | "usage"
>;

/** A budget question for one delegation: its usage, without the identity a delegation reserves. */
export type CodingRuntimeCapabilityBudgetInput = Omit<
  CodingRuntimeCapabilityDelegationInput,
  "delegationId" | "idempotencyKey"
>;

// ─── Description authority (#3399, epic #3384 correction 4) ──────────────────────────────────────
//
// Admits exactly two effects outside a running Code task: model egress of snapshot content through
// the Model Gateway (description generation) and the "pull-request" body-only description apply. It
// is minted server-side for one immutable scope — never for "every PR" or "every repository" — and
// carries no workspace-write or command action classes: it exists only to let a Chat turn or a
// post-terminal Workbench job re-derive admission for these two narrow effects after the run that
// produced the snapshot has ended (or never existed), never to reuse a terminated run's own
// capabilities (runtimeAuthorityService.ts's `revokeBeforeTerminate` already clears those). The
// scope/authority shapes live in runBoundAuthority.ts (the module that already owns every other
// Git-delivery authority shape and consults this one at admission) so this file stays a producer
// of that owning module's types, exactly like `ActiveGitDeliveryRunAuthority` above.
interface StoredDescriptionAuthority {
  readonly scope: GitDeliveryDescriptionAuthorityScope;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly expiresAtMs: number;
}
interface DescriptionAuthorityEvidence {
  readonly effectiveMode?: CodingWorkbenchMode;
  readonly expiresAtMs?: number;
  readonly evictedCount?: number;
  readonly retainedCount?: number;
}
export interface MintGitDeliveryDescriptionAuthorityInput {
  readonly scope: GitDeliveryDescriptionAuthorityScope;
  readonly requestedMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly nowIso: string;
  readonly ttlMs?: number;
  readonly correlationId?: string;
}

/** Exported so the description proposal's retention window can be DERIVED from the authority that
 * backs it, and pinned against it, instead of two independent numbers drifting apart (#3390). */
export const DEFAULT_DESCRIPTION_AUTHORITY_TTL_MS = 10 * 60 * 1000;
const MAX_DESCRIPTION_AUTHORITIES = 256;

function descriptionAuthorityLifetime(input: MintGitDeliveryDescriptionAuthorityInput): {
  readonly nowMs: number;
  readonly expiresAtMs: number;
} {
  const nowMs = Date.parse(input.nowIso);
  const ttlMs = input.ttlMs ?? DEFAULT_DESCRIPTION_AUTHORITY_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  if (
    !Number.isFinite(nowMs) ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > DEFAULT_DESCRIPTION_AUTHORITY_TTL_MS ||
    !Number.isFinite(new Date(expiresAtMs).getTime())
  ) {
    throw new TypeError("Invalid description authority lifetime.");
  }
  return { nowMs, expiresAtMs };
}

export function descriptionAuthorityScopeDigest(
  scope: GitDeliveryDescriptionAuthorityScope,
): string {
  return sha256Hex(canonicalise(scope));
}

export class CodingRuntimeAuthorityService {
  private activeAuthorityRef: CodingRuntimeAuthorityRef | undefined;
  private activeGitDeliveryAuthority: ActiveGitDeliveryRunAuthority | undefined;
  private readonly descriptionAuthorities = new Map<string, StoredDescriptionAuthority>();
  private activeTreeBindingId: string | undefined;
  private activeEffectiveMode: CodingWorkbenchMode | undefined;
  private reapPending: { readonly runId: string; readonly treeBindingId: string } | undefined;
  // The outcome of the most recent model-call admission (F9, #3873): a single slot, because one
  // run is active at a time and only its latest model call can have ended its turn.
  private lastModelCallAdmission:
    { readonly runId: string; readonly refusal: ModelCallRefusal } | undefined;
  // The run whose tool-call or patch budget refused a delegation (#4491): a single slot like the
  // model-call admission above, kept after the refusal so the run's settlement can say that the
  // budget, not the model, ended its verification. The budget never refills within a run.
  private toolBudgetRefusedRunId: string | undefined;
  // The instant the most recently minted run's Authority Envelope runs out of time (F9, #3873): its
  // `expiresAt`, or its `maxRuntimeMs` after minting, whichever comes first.
  private mintedRuntimeDeadline:
    | { readonly runId: string; readonly deadlineMs: number; readonly expiresAtMs: number }
    | undefined;
  private heldRuntimeState: CodingWorkbenchRuntimeState = {
    schemaVersion: "1",
    state: "idle",
    revision: 0,
    updatedAt: "1970-01-01T00:00:00.000Z",
  };
  /** The ONE pause gate of this authority's run, woken by every state change (#4698 R10). */
  /** A Resume that keeps the paused calls held until a replacement took over (`keepPauseHold`). */
  private readonly keptPauseHolds = new Map<symbol, string>();
  private readonly pauseGate = new CodingRunPauseGate(
    () => this.activityLog ?? processServerLogSink(),
  );

  private readonly livenessWatches = new CodingRunLivenessWatches();

  private get runtimeState(): CodingWorkbenchRuntimeState {
    return this.heldRuntimeState;
  }

  // Every state change passes here, so a call held in a pause wakes on Resume, Stop or any exit,
  // and work in flight ends once its run no longer holds its authority.
  private set runtimeState(next: CodingWorkbenchRuntimeState) {
    this.heldRuntimeState = next;
    this.pauseGate.wake();
    this.livenessWatches.check();
  }

  public constructor(
    private readonly registry: EditorAgentAuthorityRegistry,
    private readonly newRunId: () => string = () => randomBytes(16).toString("hex"),
    private readonly newNonce: () => string = () => randomBytes(32).toString("hex"),
    private readonly approvals: SupervisedCodingApprovalStore = createInMemorySupervisedCodingApprovalStore(),
    private readonly capabilities: RuntimeCapabilityStore = createInMemoryRuntimeCapabilityStore(),
    private readonly activityLog?: ServerLogSink,
  ) {}

  public confirmStart(
    intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
    taskId: string,
    operatorId: string,
    nowIso: string,
  ): CodingWorkbenchRuntimeMintConfirmation {
    const binding = mintApprovalBinding(intent, taskId, operatorId);
    const issued = this.approvals.issue({
      binding,
      approvedByUserId: operatorId,
      nowMs: Date.parse(nowIso),
      ttlMs: 60_000,
    });
    return {
      approvalId: issued.approval.approvalId,
      approvalToken: issued.approval.approvalToken,
      taskId,
      operatorId,
      intentDigest: startIntentDigest(intent),
      expiresAt: new Date(issued.expiresAtMs).toISOString(),
    };
  }

  public mintStart(
    intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
    context: CodingRuntimeTrustedContext,
    confirmation: CodingWorkbenchRuntimeMintConfirmation,
    nowIso: string,
  ): CodingRuntimeMintResult {
    return this.mintStartForRun(this.newRunId(), intent, context, confirmation, nowIso);
  }

  /** Server-only bridge aligning an orchestrator-owned run id with minted authority. */
  public mintStartForRun(
    runId: string,
    intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
    context: CodingRuntimeTrustedContext,
    confirmation: CodingWorkbenchRuntimeMintConfirmation,
    nowIso: string,
  ): CodingRuntimeMintResult {
    if (this.runtimeState.state !== "idle") return { ok: false, reason: "active-run-conflict" };
    if (intent.modelSource !== context.modelProfile.source) {
      return this.refuseMint(runId, "intent-binding", "model-source-mismatch");
    }
    const approvalDigest = this.consumeConfirmation(
      intent,
      context.taskId,
      context.operatorId,
      confirmation,
      nowIso,
    );
    if (approvalDigest === undefined) {
      return this.refuseMint(runId, "confirmation-consumption", "confirmation-refused");
    }
    return this.mintConfirmedStartForRun(runId, intent, context, approvalDigest, nowIso);
  }

  /** Accepts only a proof already consumed by the server-private central confirmation adapter. */
  public mintConfirmedStartForRun(
    runId: string,
    intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
    context: CodingRuntimeTrustedContext,
    approvalDigest: string,
    nowIso: string,
  ): CodingRuntimeMintResult {
    if (this.runtimeState.state !== "idle") return { ok: false, reason: "active-run-conflict" };
    if (intent.modelSource !== context.modelProfile.source) {
      return this.refuseMint(runId, "intent-binding", "model-source-mismatch");
    }
    if (!/^[a-f0-9]{64}$/u.test(approvalDigest)) {
      return this.refuseMint(runId, "approval-digest", "approval-digest-invalid");
    }
    const envelope = buildRuntimeAuthority(
      intent,
      context,
      nowIso,
      runId,
      this.newNonce(),
      approvalDigest,
    );
    if (!validateCodingWorkbenchRuntimeAuthorityEnvelope(envelope).ok) {
      return this.refuseMint(runId, "envelope-validation", "envelope-invalid");
    }
    const registered = this.registry.registerRuntime(
      envelope,
      context.deploymentCeiling,
      nowIso,
      context.issueBinding?.bindingDigest,
    );
    if (!registered.ok) return this.refuseRegistration(runId);
    const capabilities = this.issueCapabilities(
      envelope,
      registered.authorityRef,
      context.modelProfile,
    );
    if (capabilities === undefined) {
      return this.refuseMint(runId, "capability-issuance", "capability-issuance-refused");
    }
    return this.activateMintedRuntime({
      runId,
      envelope,
      authorityRef: registered.authorityRef,
      capabilities,
      context,
      nowIso,
    });
  }

  private refuseMint(
    runId: string,
    stage: RuntimeAuthorityMintFailureStage,
    reason: RuntimeAuthorityMintFailureReason,
  ): CodingRuntimeMintResult {
    (this.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        CODING_RUNTIME_AUTHORITY_MINT_FAILED_OPERATION,
        { correlationId: runId, level: "warn", errorKind: MINT_FAILURE_ERROR_KIND[reason] },
        { runId, stage, reason },
      ),
    );
    return { ok: false, reason: "authority-resolution-failed" };
  }

  private refuseRegistration(runId: string): CodingRuntimeMintResult {
    return this.refuseMint(runId, "authority-registration", "registration-refused");
  }

  private activateMintedRuntime(input: {
    readonly runId: string;
    readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope;
    readonly authorityRef: CodingRuntimeAuthorityRef;
    readonly capabilities: {
      readonly modelGatewayCapability: string;
      readonly toolFacadeCapability: string;
    };
    readonly context: CodingRuntimeTrustedContext;
    readonly nowIso: string;
  }): CodingRuntimeMintResult {
    const { runId, envelope, authorityRef, capabilities, context, nowIso } = input;
    const treeBindingId = randomBytes(32).toString("hex");
    this.activeAuthorityRef = authorityRef;
    this.mintedRuntimeDeadline = mintedDeadline(runId, envelope, nowIso);
    this.activeGitDeliveryAuthority = {
      runId,
      envelopeDigest: authorityRef.envelopeDigest,
      ...deliveryWorkspace(context),
      branch: context.branch,
      authority: envelope.authority,
    };
    this.activeTreeBindingId = treeBindingId;
    this.activeEffectiveMode = envelope.authority.effectiveMode;
    this.runtimeState = stateForMint(this.runtimeState, envelope, nowIso);
    (this.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        CODING_RUNTIME_AUTHORITY_MINTED_OPERATION,
        { correlationId: runId, level: "info" },
        {
          runId,
          effectiveMode: envelope.authority.effectiveMode,
          actionClasses: envelope.authority.actionClasses,
          connectorScopes: envelope.authority.connectorScopes,
          networkPolicyMode: envelope.authority.networkPolicy.mode,
          maxRuntimeMs: envelope.authority.budget.maxRuntimeMs,
          maxToolCalls: envelope.authority.budget.maxToolCalls,
        },
      ),
    );
    return {
      ok: true,
      authorityRef,
      modelGatewayCapability: capabilities.modelGatewayCapability,
      toolFacadeCapability: capabilities.toolFacadeCapability,
      effectiveMode: envelope.authority.effectiveMode,
      treeBindingId,
    };
  }

  public authenticateCapability(
    capability: string,
    audience: RuntimeCapabilityAudience,
    nowMs = Date.now(),
  ): ReturnType<RuntimeCapabilityStore["authenticate"]> {
    const authenticated = this.capabilities.authenticate(capability, nowMs);
    if (!authenticated.ok || authenticated.binding.audience !== audience) {
      return { ok: false, reason: authenticated.ok ? "invalid" : authenticated.reason };
    }
    return authenticated;
  }

  public effectiveMode(): CodingWorkbenchMode | undefined {
    return this.activeEffectiveMode;
  }

  /**
   * Server-private projection used by Git delivery only. It deliberately exposes the live,
   * accepted run instead of a deployment-wide ceiling or browser-provided authority object.
   */
  public gitDeliveryAuthorityPort(): GitDeliveryRunAuthorityPort {
    return {
      current: (nowIso, runId): ActiveGitDeliveryRunAuthority | undefined => {
        const authority = this.currentGitDeliveryAuthority(nowIso);
        return runId === undefined || authority?.runId === runId ? authority : undefined;
      },
    };
  }

  // B1-3 (epic #3384): a run's git-delivery authority is minted before any pull request
  // necessarily exists, so it carries no PR identity at mint time. Once the run's PR is created
  // and published, the caller that learns of it (Git delivery's PR-creation path) binds that
  // identity here so `current()`'s projection — and every admission that reads it, e.g.
  // prDescriptionRoutes.ts's `admitDescriptionModelEgress` — can compare a request's
  // ownerAndRepo/prNumber against the run's *actual* PR scope instead of admitting any PR in the
  // same project. Requires the exact runId of the still-active run so a stale or mismatched
  // caller cannot bind a PR onto a different (or already-ended) run.
  public bindPublishedPullRequest(
    runId: string,
    pullRequest: { readonly ownerAndRepo: string; readonly prNumber: number },
  ): boolean {
    if (this.activeGitDeliveryAuthority?.runId !== runId) return false;
    this.activeGitDeliveryAuthority = { ...this.activeGitDeliveryAuthority, pullRequest };
    return true;
  }

  // #3907: Keiko's own governed `keiko_git_branch` moved the run onto a task branch. The envelope
  // that was minted names the branch the run started on and stays immutable; this server-private
  // projection is the one place Git delivery reads the run's branch from, so it follows the run:
  // the head is the new branch (and the only prefix its exact name), the base is the one the run
  // started from. Requires the exact runId of the still-active run, so a stale or mismatched caller
  // cannot move a different (or ended) run's branch, and refuses a base that is not the run's own.
  // Returns the function that puts the previous branch back, or undefined when it refused.
  public rebindGitDeliveryBranch(
    runId: string,
    rebound: { readonly headRef: string; readonly baseRef: string },
  ): (() => void) | undefined {
    const active = this.activeGitDeliveryAuthority;
    if (active?.runId !== runId || active.branch.baseRef !== rebound.baseRef) return undefined;
    const previous = active.branch;
    this.activeGitDeliveryAuthority = {
      ...active,
      branch: { ...previous, headRef: rebound.headRef, allowedPrefixes: [rebound.headRef] },
    };
    return (): void => {
      const current = this.activeGitDeliveryAuthority;
      if (current?.runId === runId)
        this.activeGitDeliveryAuthority = { ...current, branch: previous };
    };
  }

  // A same-scope remint can only narrow a live grant's mode and expiry. An expired grant may
  // be replaced only by a newly admitted caller; it cannot become live through a read.
  public mintGitDeliveryDescriptionAuthority(
    input: MintGitDeliveryDescriptionAuthorityInput,
  ): ActiveGitDeliveryDescriptionAuthority {
    let lifetime: ReturnType<typeof descriptionAuthorityLifetime>;
    try {
      lifetime = descriptionAuthorityLifetime(input);
    } catch (error) {
      this.logDescriptionAuthority(input, "rejected", {}, error);
      throw error;
    }
    const digest = descriptionAuthorityScopeDigest(input.scope);
    const prior = this.descriptionAuthorities.get(digest);
    const live = prior !== undefined && prior.expiresAtMs > lifetime.nowMs ? prior : undefined;
    const requested = resolveEffectiveCodingWorkbenchMode(
      input.requestedMode,
      input.deploymentCeiling,
    );
    const effectiveMode = resolveEffectiveCodingWorkbenchMode(
      requested,
      live?.effectiveMode ?? requested,
    );
    const expiresAtMs = Math.min(lifetime.expiresAtMs, live?.expiresAtMs ?? lifetime.expiresAtMs);
    const expiresAt = new Date(expiresAtMs).toISOString();
    this.descriptionAuthorities.set(digest, { scope: input.scope, effectiveMode, expiresAtMs });
    const evictedCount = this.pruneDescriptionAuthorities(lifetime.nowMs);
    this.logDescriptionAuthority(input, live === undefined ? "minted" : "narrowed", {
      effectiveMode,
      expiresAtMs,
      evictedCount,
      retainedCount: this.descriptionAuthorities.size,
    });
    return { scope: input.scope, effectiveMode, expiresAt };
  }

  private logDescriptionAuthority(
    input: MintGitDeliveryDescriptionAuthorityInput,
    event: "minted" | "narrowed" | "rejected",
    extra: DescriptionAuthorityEvidence,
    error?: unknown,
  ): void {
    (this.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        CODING_RUNTIME_DESCRIPTION_AUTHORITY_OPERATION,
        {
          correlationId: input.correlationId ?? UNKNOWN_CORRELATION_ID,
          level: event === "rejected" ? "warn" : "info",
          ...(error === undefined ? {} : { errorKind: "validation-failed" }),
        },
        {
          event,
          scopeDigest: descriptionAuthorityScopeDigest(input.scope),
          requestedMode: input.requestedMode,
          deploymentCeiling: input.deploymentCeiling,
          ...extra,
          ...(error === undefined
            ? {}
            : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
        },
      ),
    );
  }

  /**
   * Server-private projection consumed only by `runBoundAuthority.ts`'s description-authority
   * admission for the two operations it names. Revalidates on every read: an exact scope match
   * (the caller's freshly re-derived snapshot/base/head digests, not a cached identity) that has
   * not expired. A changed scope — a stale re-check, a different PR, a moved base/head — simply
   * finds no record, which is the fail-closed default: this port never widens what it returns.
   */
  public gitDeliveryDescriptionAuthorityPort(): GitDeliveryDescriptionAuthorityPort {
    return {
      current: (scope, nowIso): ActiveGitDeliveryDescriptionAuthority | undefined =>
        this.currentGitDeliveryDescriptionAuthority(scope, nowIso),
      expired: (scope, nowIso): boolean =>
        this.gitDeliveryDescriptionAuthorityExpired(scope, nowIso),
    };
  }

  /** Explicit revocation for a scope change or stale re-check the caller has already detected. */
  public revokeGitDeliveryDescriptionAuthority(scope: GitDeliveryDescriptionAuthorityScope): void {
    this.descriptionAuthorities.delete(descriptionAuthorityScopeDigest(scope));
  }

  private currentGitDeliveryDescriptionAuthority(
    scope: GitDeliveryDescriptionAuthorityScope,
    nowIso: string,
  ): ActiveGitDeliveryDescriptionAuthority | undefined {
    const nowMs = Date.parse(nowIso);
    const stored = this.descriptionAuthorities.get(descriptionAuthorityScopeDigest(scope));
    if (stored === undefined || Number.isNaN(nowMs) || stored.expiresAtMs <= nowMs) {
      return undefined;
    }
    return {
      scope: stored.scope,
      effectiveMode: stored.effectiveMode,
      expiresAt: new Date(stored.expiresAtMs).toISOString(),
    };
  }

  // #3400/#3401 final-audit F1: consulted only by `authorizeGitDeliveryModelEgress` once `current`
  // has already returned `undefined` for this exact scope. Distinguishes a record that WAS minted
  // for this scope but has since passed its `expiresAt` (`true`) from no record ever having
  // existed for it (`false`) — the same map lookup `currentGitDeliveryDescriptionAuthority` already
  // performs, read for its expiry state instead of being discarded on it.
  private gitDeliveryDescriptionAuthorityExpired(
    scope: GitDeliveryDescriptionAuthorityScope,
    nowIso: string,
  ): boolean {
    const nowMs = Date.parse(nowIso);
    const stored = this.descriptionAuthorities.get(descriptionAuthorityScopeDigest(scope));
    return stored !== undefined && !Number.isNaN(nowMs) && stored.expiresAtMs <= nowMs;
  }

  // Retain expired-vs-absent evidence until the bounded map needs space. At capacity, evict
  // expired records before still-live grants, and enforce the cap after inserting the new scope.
  private pruneDescriptionAuthorities(nowMs: number): number {
    let evictedCount = 0;
    while (this.descriptionAuthorities.size > MAX_DESCRIPTION_AUTHORITIES) {
      const expired = [...this.descriptionAuthorities].find(
        ([, value]) => value.expiresAtMs <= nowMs,
      );
      const oldest = expired?.[0] ?? this.descriptionAuthorities.keys().next().value;
      if (oldest === undefined) break;
      this.descriptionAuthorities.delete(oldest);
      evictedCount += 1;
    }
    return evictedCount;
  }

  /**
   * Authenticates and admits one model call before provider dispatch. Keiko does not limit tokens
   * (#4346): the run's authority must be live and in a state that admits model calls, and nothing
   * is booked.
   */
  public admitModelCall(
    capability: string,
    nowMs = Date.now(),
  ):
    | { readonly ok: true; readonly runId: string }
    | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
    const authenticated = this.capabilities.authenticate(capability, nowMs);
    if (!authenticated.ok) return runtimeCapabilityAdmissionFailure(authenticated.reason);
    const reference = this.modelCallReference(authenticated.binding);
    if (reference === undefined) {
      this.recordModelCallAdmission(authenticated.binding.runId, "none");
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const admitted = this.registry.admitRuntimeModelCall(reference, new Date(nowMs).toISOString());
    this.recordModelCallAdmission(reference.runId, "none");
    return admitted.ok ? { ok: true, runId: reference.runId } : admitted;
  }

  /**
   * The ONE pause gate for a run's work (#4698 R10 and review): every new model call, governed
   * tool call and managed MCP invocation enters it before its body is read and waits there while
   * the run is paused, booking nothing. Resume lets the call go on through its ordinary admission;
   * Stop, a terminal state, the run released, its time limit or the caller leaving ends it, and the
   * caller then answers an interruption, never a failed turn. A pause is the person's choice, never
   * a failure. Answers `undefined` when the capability names no live run of this authority.
   */
  public enterPause(
    capability: string,
    call: CodingRunPauseCall,
    now: () => number = Date.now,
  ): CodingRunPausePass | undefined {
    const authenticated = this.capabilities.authenticate(capability, now());
    if (!authenticated.ok) return undefined;
    return this.enterRunPause(
      authenticated.binding.runId,
      call,
      () => this.capabilities.authenticate(capability, now()).ok,
      now,
    );
  }

  /**
   * The same gate for a caller that proved the run by a run-bound credential of its own (the MCP
   * relay's binding); `live` says whether that run is still this authority's.
   */
  public enterRunPause(
    runId: string,
    call: CodingRunPauseCall,
    live: () => boolean,
    now: () => number = Date.now,
  ): CodingRunPausePass {
    // Read again each time a waiter's timer fires: a pause moves the boundary.
    const deadline = (): number | undefined => this.runtimeDeadline(runId, now());
    // The run's own time limit bounds the hold: a pause never extends the authority the person
    // accepted, so the hold ends when the run's envelope runs out.
    return this.pauseGate.enter(
      runId,
      {
        holds: () =>
          (this.runtimeState.state === "paused" || this.keepsPauseHold(runId)) &&
          this.runtimeState.runId === runId &&
          !this.envelopeDurationExhausted(runId, now()) &&
          live(),
        resumed: () => this.runtimeState.state === "running" && this.runtimeState.runId === runId,
        get deadlineMs(): number | undefined {
          return deadline();
        },
        now,
      },
      call,
    );
  }

  /**
   * Keeps this run's calls held at its pause gate across a Resume until `release` runs (#4698
   * review): a replacement task interrupts its predecessor first. `endPredecessor`, called once the
   * predecessor's turn is terminal and before the successor is submitted, ends every call that
   * entered the gate until then, so no call of the replaced task resumes, even one whose connection
   * the interrupt left open. Several holds may overlap; the gate holds until the last is released.
   */
  public keepPauseHold(runId: string): CodingRunPauseKeep {
    const token = Symbol("pause-hold");
    this.keptPauseHolds.set(token, runId);
    return {
      endPredecessor: (): void => {
        if (this.keptPauseHolds.has(token)) this.pauseGate.supersede(this.pauseGate.mark());
      },
      release: (): void => {
        if (this.keptPauseHolds.delete(token)) this.pauseGate.wake();
      },
    };
  }

  private keepsPauseHold(runId: string): boolean {
    for (const held of this.keptPauseHolds.values()) if (held === runId) return true;
    return false;
  }

  /** Wakes every held call so each re-checks its run; the run was released (#4698 R10). */
  public wakeHeldCalls(): void {
    this.pauseGate.wake();
    this.livenessWatches.check();
  }

  /**
   * Watches whether a run's authority still stands behind work proved by a run-bound credential
   * (the MCP relay's binding; #4698 review): `admits` is the affirmative check before productive
   * work is dispatched, and the signal ends that work once the run no longer holds its authority.
   * `live` says whether that run is still this authority's.
   */
  public watchRun(
    runId: string,
    live: () => boolean,
    now: () => number = Date.now,
  ): CodingRunLiveness {
    // Read again each time a waiter's timer fires: a pause moves the boundary.
    const deadline = (): number | undefined => this.runtimeDeadline(runId, now());
    const owns = (): boolean =>
      this.runtimeState.runId === runId && !this.envelopeDurationExhausted(runId, now()) && live();
    return this.livenessWatches.watch({
      admits: () => owns() && WORK_ADMITTING_STATES.has(this.runtimeState.state),
      holds: () => owns() && WORK_HOLDING_STATES.has(this.runtimeState.state),
      get deadlineMs(): number | undefined {
        return deadline();
      },
      now,
    });
  }

  /** How many calls the pause holds now; for tests. */
  public heldByPause(): number {
    return this.pauseGate.held;
  }

  /**
   * The lifetime boundary accepted at minting, moved by the time the run has been paused; never a
   * new grant or TTL.
   */
  public runtimeDeadline(runId: string, nowMs = Date.now()): number | undefined {
    const deadline = this.mintedRuntimeDeadline;
    return deadline?.runId === runId
      ? this.registry.activeClock.deadlineMs(runId, deadline.deadlineMs, nowMs)
      : undefined;
  }

  /** The run's `expiresAt` as it stands now, for the holders of a copy made at minting. */
  public activeExpiresAt(runId: string, issuedAt: string, nowMs = Date.now()): string {
    return this.registry.activeClock.expiresAt(runId, issuedAt, nowMs);
  }

  /** The time the run has been paused until `nowMs`; it is not working time. */
  public pausedMs(runId: string, nowMs = Date.now()): number {
    return this.registry.activeClock.pausedMs(runId, nowMs);
  }

  /**
   * F9 (#3873): whether the run's time limit has run out at `nowMs`: its Authority Envelope's
   * `expiresAt`, or its `maxRuntimeMs` since minting, has passed. Read-only, and kept after the
   * envelope expired: a run that reached its envelope's end with a model call in flight (run
   * `run-272120967981827964065820685403290179367`, 30 minutes) is settled after the end, and its
   * failed turn names no other cause. The same `maxRuntimeMs` a CI repair counts over its own work
   * is the limit too, when it refused the run's most recent model call (#3873 review): the repair's
   * clock started when the repair began, and a run recovered from a predecessor inherits it, so the
   * repair can run out of time while the run's own envelope has not.
   */
  public envelopeDurationExhausted(runId: string, nowMs = Date.now()): boolean {
    if (this.lastModelCallRefusal(runId) === "repair-runtime-limit") return true;
    const deadlineMs = this.runtimeDeadline(runId, nowMs);
    return deadlineMs !== undefined && Number.isFinite(nowMs) && nowMs >= deadlineMs;
  }

  /**
   * A model call the run's CI-repair budget refused before it reached this authority
   * (`ciRepairModelCallAdmission.ts`; #3873 review), with the closed reason the budget refused with.
   * That budget counts the run's own `maxRuntimeMs` over the repair, so its refusal for that limit
   * is recorded as this authority's own refusal is, and the run's failed turn settles
   * `envelope-duration-exhausted` instead of naming no limit at all. Every other reason (a repair out
   * of failed attempts, a withdrawn authority, a failed store, a drifting clock) names no limit of
   * the run and is recorded as such, so it can never read as a time limit and still replaces the
   * run's earlier answer. Like every admission record, only the active run's counts.
   */
  public recordCiRepairModelCallRefusal(runId: string, reason: CiRepairBudgetBlockReason): void {
    this.recordModelCallAdmission(runId, ciRepairRefusal(reason));
  }

  private lastModelCallRefusal(runId: string): ModelCallRefusal {
    return this.lastModelCallAdmission?.runId === runId
      ? this.lastModelCallAdmission.refusal
      : "none";
  }

  // Only the active run's own admissions count: a stray capability of another run never rewrites
  // what ended the active run's turn.
  private recordModelCallAdmission(runId: string, refusal: ModelCallRefusal): void {
    if (runId !== this.activeAuthorityRef?.runId) return;
    this.lastModelCallAdmission = { runId, refusal };
  }

  // The live authority a model-gateway capability may admit a model call against: the capability's
  // run must be the active one, in a state that admits model calls, under the same envelope.
  private modelCallReference(
    binding: RuntimeCapabilityBinding,
  ): CodingRuntimeAuthorityRef | undefined {
    const reference = this.activeAuthorityRef;
    if (
      binding.audience !== "model-gateway" ||
      reference === undefined ||
      !MODEL_CALL_ADMISSIBLE_STATES.has(this.runtimeState.state) ||
      this.runtimeState.runId !== binding.runId ||
      reference.runId !== binding.runId ||
      reference.envelopeDigest !== binding.envelopeDigest
    ) {
      return undefined;
    }
    return reference;
  }

  public pause(runId: string, nowIso: string): CodingRuntimeAuthorityBoundaryResult {
    const reference = this.activeAuthorityRef;
    if (
      this.runtimeState.runId !== runId ||
      reference === undefined ||
      this.activeEffectiveMode === undefined
    ) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const revalidated = this.registry.revalidateRetainedRuntime(reference, nowIso);
    if (!revalidated.ok) return revalidated;
    if (this.runtimeState.state === "paused") {
      return { ok: true, effectiveMode: this.activeEffectiveMode };
    }
    if (this.runtimeState.state !== "running" || !this.transition(runId, "paused", nowIso)) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    return { ok: true, effectiveMode: this.activeEffectiveMode };
  }

  public resume(
    runId: string,
    requestedMode: CodingWorkbenchMode,
    nowIso: string,
  ): CodingRuntimeAuthorityBoundaryResult {
    const reference = this.activeAuthorityRef;
    const currentMode = this.activeEffectiveMode;
    if (this.runtimeState.runId !== runId || reference === undefined || currentMode === undefined) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    if (isCodingWorkbenchModeWidening(currentMode, requestedMode)) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const revalidated = this.registry.revalidateRetainedRuntime(reference, nowIso);
    if (!revalidated.ok) return revalidated;
    if (this.runtimeState.state === "running") {
      return requestedMode === currentMode
        ? { ok: true, effectiveMode: currentMode }
        : { ok: false, reason: "authority-resolution-failed" };
    }
    if (this.runtimeState.state !== "paused" || !this.transition(runId, "running", nowIso)) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    this.activeEffectiveMode = requestedMode;
    return { ok: true, effectiveMode: requestedMode };
  }

  public resolveForDelegation(
    reference: CodingRuntimeAuthorityRef,
    request: EditorAgentRuntimeDelegationRequest,
  ): CodingRuntimeResolution {
    if (
      this.reapPending?.runId === reference.runId &&
      this.activeAuthorityRef?.runId === reference.runId
    ) {
      return { ok: false, reason: "revoked" };
    }
    if (
      this.activeTreeBindingId === undefined ||
      this.runtimeState.state !== "running" ||
      this.runtimeState.runId !== reference.runId
    ) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    return this.restrictResolution(this.registry.resolveRuntime(reference, request));
  }

  public resolveCapabilityForDelegation(
    input: CodingRuntimeCapabilityDelegationInput,
  ): CodingRuntimeResolution {
    const authenticated = this.capabilities.authenticate(
      input.capability,
      Date.parse(input.nowIso),
    );
    if (!authenticated.ok || authenticated.binding.audience !== "tool-facade") {
      return authenticated.ok
        ? runtimeCapabilityAdmissionFailure("invalid")
        : runtimeCapabilityAdmissionFailure(authenticated.reason);
    }
    const reference = this.activeAuthorityRef;
    if (
      this.runtimeState.state !== "running" ||
      this.activeTreeBindingId === undefined ||
      this.runtimeState.runId !== reference?.runId ||
      !capabilityMatchesDelegation(authenticated.binding, reference, input)
    ) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const resolution = this.resolveForDelegation(reference, {
      liveFacts: input.liveFacts,
      delegationId: input.delegationId,
      idempotencyKey: input.idempotencyKey,
      usage: input.usage,
      workspaceRoot: input.workspaceRoot,
      deploymentCeiling: input.deploymentCeiling,
      nowIso: input.nowIso,
    });
    this.recordBudgetRefusal(reference.runId, resolution);
    return resolution;
  }

  // The delegation was refused for the run's own budget: remember it for the run's settlement.
  private recordBudgetRefusal(runId: string, resolution: CodingRuntimeResolution): void {
    if (!resolution.ok && resolution.reason === "authority-budget-exceeded")
      this.toolBudgetRefusedRunId = runId;
  }

  /**
   * #4491: whether the run's tool-call or patch budget refused a delegation. Read when a run settles
   * without a passing check, so the Workbench says the budget was used up instead of leaving the
   * model to be sent back to a check it can no longer start.
   */
  public toolBudgetExhausted(runId: string): boolean {
    return this.toolBudgetRefusedRunId === runId;
  }

  /**
   * Whether one more delegation of `input.usage` would still fit the run's budget, for the same
   * capability, run and binding `resolveCapabilityForDelegation` admits, answered without reserving
   * budget or replay identity: discovery lists only the skills the remaining budget can serve
   * (#3417).
   */
  public delegationFits(input: CodingRuntimeCapabilityBudgetInput): boolean {
    const reference = this.delegationReference(input);
    return (
      reference !== undefined &&
      this.registry.runtimeDelegationFits(
        reference,
        input.workspaceRoot,
        input.deploymentCeiling,
        input.usage,
        input.nowIso,
      )
    );
  }

  // The run a tool-facade capability may delegate for, by the conditions
  // `resolveCapabilityForDelegation` applies, or undefined.
  private delegationReference(
    input: CodingRuntimeCapabilityRecheckInput,
  ): CodingRuntimeAuthorityRef | undefined {
    const authenticated = this.capabilities.authenticate(
      input.capability,
      Date.parse(input.nowIso),
    );
    if (!authenticated.ok || authenticated.binding.audience !== "tool-facade") return undefined;
    const reference = this.runningReference();
    return reference !== undefined &&
      capabilityMatchesDelegation(authenticated.binding, reference, input)
      ? reference
      : undefined;
  }

  // The active run's reference while it runs on its tree binding and is not being reaped.
  private runningReference(): CodingRuntimeAuthorityRef | undefined {
    const reference = this.activeAuthorityRef;
    if (reference === undefined || this.reapPending?.runId === reference.runId) return undefined;
    return this.runtimeState.state === "running" &&
      this.activeTreeBindingId !== undefined &&
      this.runtimeState.runId === reference.runId
      ? reference
      : undefined;
  }

  /** Revalidates the accepted starting lease only; does not admit a tool action or renew authority. */
  public revalidateCapabilityForPendingSpawn(
    input: CodingRuntimeCapabilityRecheckInput,
  ): CodingRuntimeResolution {
    return this.revalidateCapabilityForStates(input, STARTING_ONLY);
  }

  public revalidateCapabilityForMutation(
    input: CodingRuntimeCapabilityRecheckInput,
  ): CodingRuntimeResolution {
    // A paused run must never execute a child mutation — running is the only admissible state
    // for the tool path.
    return this.revalidateCapabilityForStates(input, RUNNING_ONLY);
  }

  /**
   * The operator-admission variant: dispatching a follow-up task turn, aborting, and answering
   * questions are HUMAN operations the coordinator deliberately admits while the run is paused
   * (sticky pause, no auto-resume). They carry the same capability, envelope, and live-facts
   * revalidation as the tool path — only the admissible runtime states differ. Holding these to
   * running-only silently 403'd every paused follow-up after #2644 unified the authority path.
   */
  public revalidateCapabilityForOperatorAdmission(
    input: CodingRuntimeCapabilityRecheckInput,
  ): CodingRuntimeResolution {
    return this.revalidateCapabilityForStates(input, OPERATOR_ADMISSIBLE_STATES);
  }

  private revalidateCapabilityForStates(
    input: CodingRuntimeCapabilityRecheckInput,
    admissibleStates: ReadonlySet<CodingWorkbenchRuntimeStateName>,
  ): CodingRuntimeResolution {
    const authenticated = this.capabilities.authenticate(
      input.capability,
      Date.parse(input.nowIso),
    );
    if (!authenticated.ok || authenticated.binding.audience !== "tool-facade") {
      this.recordRevalidationRefused(
        admissibleStates,
        authenticated.ok ? "audience-mismatch" : "capability-invalid",
      );
      return authenticated.ok
        ? runtimeCapabilityAdmissionFailure("invalid")
        : runtimeCapabilityAdmissionFailure(authenticated.reason);
    }
    const reference = this.activeAuthorityRef;
    const condition = this.revalidationRefusalCondition(admissibleStates, reference, (ref) =>
      capabilityMatchesDelegation(authenticated.binding, ref, input),
    );
    if (condition !== undefined || reference === undefined) {
      this.recordRevalidationRefused(admissibleStates, condition ?? "run-mismatch");
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const resolution = this.restrictResolution(
      this.registry.revalidateRuntime(
        reference,
        input.liveFacts,
        input.workspaceRoot,
        input.deploymentCeiling,
        input.nowIso,
      ),
    );
    if (!resolution.ok)
      this.recordRevalidationRefused(admissibleStates, "registry-refused", resolution.reason);
    return resolution;
  }

  /** The first structural condition a recheck fails, in the order the gate has always applied. */
  private revalidationRefusalCondition(
    admissibleStates: ReadonlySet<CodingWorkbenchRuntimeStateName>,
    reference: CodingRuntimeAuthorityRef | undefined,
    delegationMatches: (reference: CodingRuntimeAuthorityRef) => boolean,
  ): RevalidationRefusalCondition | undefined {
    if (!admissibleStates.has(this.runtimeState.state)) return "state-not-admissible";
    if (this.activeTreeBindingId === undefined) return "tree-binding-missing";
    if (reference === undefined || this.runtimeState.runId !== reference.runId) {
      return "run-mismatch";
    }
    return delegationMatches(reference) ? undefined : "delegation-mismatch";
  }

  /**
   * Every refusal of a capability recheck used to leave the log empty: the caller's guard collapsed
   * it into a boolean and the model saw `verification-authority-revoked` for reasons as different
   * as a paused run, a revoked tree binding and drifted live facts (run 12, 2026-09-10). One line
   * per refusal names the condition, the admissible states the check asked for and the state the
   * run was actually in — identifiers and closed words, never envelope content.
   */
  private recordRevalidationRefused(
    admissibleStates: ReadonlySet<CodingWorkbenchRuntimeStateName>,
    condition: RevalidationRefusalCondition,
    registryReason?: CodingWorkbenchRuntimeFailureCode,
  ): void {
    (this.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        CODING_RUNTIME_AUTHORITY_REVALIDATION_REFUSED_OPERATION,
        {
          correlationId: this.runtimeState.runId ?? UNKNOWN_CORRELATION_ID,
          level: "warn",
          errorKind: REVALIDATION_REFUSAL_ERROR_KIND[condition],
        },
        {
          condition,
          runtimeState: this.runtimeState.state,
          admissibleStates: [...admissibleStates],
          ...(registryReason === undefined ? {} : { registryReason }),
        },
      ),
    );
  }

  // KEIKO-0737: the combined revoke(runId, nowIso) was only ever exercised by its own unit test
  // (production called revokeBeforeTerminate directly), and because "taken-over" is a terminal
  // state, transition()'s applyTransition already calls revokeBeforeTerminate a second time,
  // masking a latent double-invocation defect that no production path exercised. The method has
  // been removed; the one caller now calls the two primitives directly and inline.

  /** Synchronously closes every server-owned authority before process termination is signalled. */
  public revokeBeforeTerminate(runId: string): boolean {
    if (this.activeAuthorityRef?.runId !== runId || this.activeTreeBindingId === undefined) {
      return false;
    }
    this.registry.revoke(this.activeAuthorityRef);
    this.capabilities.revokeRun(runId);
    this.approvals.invalidateRun(runId);
    this.reapPending = { runId, treeBindingId: this.activeTreeBindingId };
    // Revocation changes no state, so the calls the pause holds are woken here: each re-checks its
    // run, finds the capability revoked and ends (#4698 review).
    this.wakeHeldCalls();
    return true;
  }

  /** Marks a revoked run unrecoverable until its owning supervisor proves complete tree exit. */
  public markRecoveryRequired(runId: string, nowIso: string): boolean {
    if (this.reapPending?.runId !== runId || this.activeAuthorityRef?.runId !== runId) return false;
    return this.transition(runId, "recovery-required", nowIso, "recovery-required");
  }

  /** Releases the active slot only for the exact run whose process tree was observed reaped. */
  public confirmReaped(runId: string, receipt: RuntimeReapReceipt, nowIso: string): boolean {
    if (
      this.reapPending?.runId !== runId ||
      !verifyRuntimeReapReceipt(receipt, runId, this.reapPending.treeBindingId) ||
      this.activeAuthorityRef?.runId !== runId
    )
      return false;
    return this.releaseRevokedSlot(runId, nowIso);
  }

  /** Only the separately bound Windows root receipt may release a revoked run without
   * proving descendant absence. It cannot be used as evidence of complete tree cleanup. */
  public confirmRootExit(runId: string, receipt: RuntimeRootExitReceipt, nowIso: string): boolean {
    if (
      this.reapPending?.runId !== runId ||
      this.activeAuthorityRef?.runId !== runId ||
      !verifyRuntimeRootExitReceipt(receipt, runId, this.reapPending.treeBindingId)
    )
      return false;
    return this.releaseRevokedSlot(runId, nowIso);
  }

  private releaseRevokedSlot(runId: string, nowIso: string): boolean {
    if (!this.settleAfterTermination(runId, nowIso)) return false;
    this.activeAuthorityRef = undefined;
    this.activeGitDeliveryAuthority = undefined;
    this.activeTreeBindingId = undefined;
    this.activeEffectiveMode = undefined;
    this.reapPending = undefined;
    return true;
  }

  public complete(runId: string, nowIso: string): void {
    if (this.runtimeState.runId === runId) this.transition(runId, "succeeded", nowIso);
  }

  /** Releases authority only when launch failed before a supervised process tree existed. */
  public abandonUnlaunched(runId: string, nowIso: string): boolean {
    if (
      this.runtimeState.state !== "starting" ||
      this.runtimeState.runId !== runId ||
      this.activeAuthorityRef?.runId !== runId ||
      this.reapPending !== undefined
    ) {
      return false;
    }
    this.registry.revoke(this.activeAuthorityRef);
    this.capabilities.revokeRun(runId);
    this.approvals.invalidateRun(runId);
    this.activeAuthorityRef = undefined;
    this.activeGitDeliveryAuthority = undefined;
    this.activeTreeBindingId = undefined;
    this.activeEffectiveMode = undefined;
    this.runtimeState = {
      schemaVersion: "1",
      state: "idle",
      revision: this.runtimeState.revision + 1,
      updatedAt: nowIso,
    };
    return true;
  }

  public state(): CodingWorkbenchRuntimeState {
    return { ...this.runtimeState };
  }

  public transition(
    runId: string | undefined,
    target: CodingWorkbenchRuntimeStateName,
    nowIso: string,
    failureCode?: CodingWorkbenchRuntimeFailureCode,
  ): boolean {
    if (
      !transitionAllowed(
        this.runtimeState,
        target,
        runId,
        this.reapPending?.runId,
        this.activeTreeBindingId !== undefined,
      )
    )
      return false;
    const candidate = transitionedState(this.runtimeState, target, nowIso, failureCode);
    if (!validateCodingWorkbenchRuntimeState(candidate).ok) return false;
    return this.applyTransition(runId, target, candidate);
  }

  private restrictResolution(resolution: CodingRuntimeResolution): CodingRuntimeResolution {
    if (!resolution.ok || this.activeEffectiveMode === undefined) return resolution;
    return {
      ok: true,
      envelope: {
        ...resolution.envelope,
        authority: narrowAuthorityToMode(resolution.envelope.authority, this.activeEffectiveMode),
      },
    };
  }

  private applyTransition(
    runId: string | undefined,
    target: CodingWorkbenchRuntimeStateName,
    candidate: CodingWorkbenchRuntimeState,
  ): boolean {
    const terminal = isTerminalRuntimeState(target);
    if (terminal && runId !== undefined && !this.revokeBeforeTerminate(runId)) return false;
    if (runId !== undefined) this.clockTransition(runId, target, candidate.updatedAt);
    this.runtimeState = candidate;
    if (terminal && this.reapPending?.runId !== runId) {
      this.activeAuthorityRef = undefined;
      this.activeGitDeliveryAuthority = undefined;
    }
    return true;
  }

  // Stops the run's clock on a pause and starts it again when the pause ends. The capabilities are
  // renewed each time rather than stretched: while paused they end at the pause's upper limit.
  private clockTransition(
    runId: string,
    target: CodingWorkbenchRuntimeStateName,
    nowIso: string,
  ): void {
    const paused = this.runtimeState.state === "paused";
    if (paused === (target === "paused")) return;
    const clock = this.registry.activeClock;
    const nowMs = Date.parse(nowIso);
    if (paused) clock.resume(runId, nowMs);
    else clock.pause(runId, nowMs);
    if (!isTerminalRuntimeState(target)) this.renewForClock(runId, nowMs);
  }

  // While the clock stands the capabilities end at the pause's upper limit, afterwards at the
  // issued expiry plus the time it stood.
  private renewForClock(runId: string, nowMs: number): void {
    const minted = this.mintedRuntimeDeadline;
    if (minted?.runId !== runId || this.reapPending?.runId === runId) return;
    const clock = this.registry.activeClock;
    // A run whose time is already up, or past the pause's upper limit, gets nothing renewed.
    if (clock.deadlineMs(runId, minted.deadlineMs, nowMs) <= nowMs) return;
    const creditMs = clock.isStopped(runId)
      ? CODING_RUN_PAUSE_CREDIT_MAX_MS
      : clock.pausedMs(runId, nowMs);
    this.capabilities.renewRun(runId, minted.expiresAtMs + creditMs);
  }

  /**
   * A governed tool starts, or stops, waiting in place for a decision only a person can make. The
   * run stays admitted, but the waiting is not working time.
   */
  public awaitDecision(runId: string, waiting: boolean, nowIso: string): void {
    if (this.activeAuthorityRef?.runId !== runId) return;
    const nowMs = Date.parse(nowIso);
    this.registry.activeClock.awaitDecision(runId, waiting, nowMs);
    this.renewForClock(runId, nowMs);
  }

  private currentGitDeliveryAuthority(nowIso: string): ActiveGitDeliveryRunAuthority | undefined {
    const active = this.activeGitDeliveryAuthority;
    const reference = this.activeAuthorityRef;
    if (
      active === undefined ||
      reference === undefined ||
      this.activeEffectiveMode === undefined ||
      this.reapPending !== undefined ||
      this.runtimeState.state !== "running" ||
      this.runtimeState.runId !== active.runId ||
      reference.runId !== active.runId ||
      reference.envelopeDigest !== active.envelopeDigest
    ) {
      return undefined;
    }
    if (!this.registry.revalidateRetainedRuntime(reference, nowIso).ok) return undefined;
    const authority = narrowAuthorityToMode(active.authority, this.activeEffectiveMode);
    // Git delivery checks this expiry itself: a pause moves it, like every limit of the run.
    const nowMs = Date.parse(nowIso);
    return {
      ...active,
      authority: {
        ...authority,
        expiresAt: this.activeExpiresAt(active.runId, authority.expiresAt, nowMs),
      },
    };
  }

  private consumeConfirmation(
    intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
    taskId: string,
    operatorId: string,
    supplied: CodingWorkbenchRuntimeMintConfirmation,
    nowIso: string,
  ): string | undefined {
    if (!validateCodingWorkbenchRuntimeMintConfirmation(supplied).ok) return undefined;
    if (
      supplied.taskId !== taskId ||
      supplied.operatorId !== operatorId ||
      supplied.intentDigest !== startIntentDigest(intent)
    )
      return undefined;
    return this.approvals.consume({
      approval: { approvalId: supplied.approvalId, approvalToken: supplied.approvalToken },
      binding: mintApprovalBinding(intent, taskId, operatorId),
      nowMs: Date.parse(nowIso),
    })?.approvalDigest;
  }

  private issueCapability(
    envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
    authorityRef: CodingRuntimeAuthorityRef,
    audience: RuntimeCapabilityAudience,
    modelProfile: CodingWorkbenchModelProfile,
  ): ReturnType<RuntimeCapabilityStore["issue"]> {
    const adapterKind = runtimeAdapterKind(envelope.authority.runtimeSource);
    if (adapterKind === undefined) return { ok: false, reason: "invalid" };
    return this.capabilities.issue({
      runId: authorityRef.runId,
      workspaceRootDigest: envelope.binding.workspaceRootDigest,
      envelopeDigest: authorityRef.envelopeDigest,
      adapterKind,
      modelProfileId: modelProfile.profileId,
      ...(modelProfile.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: modelProfile.reasoningEffort }),
      audience,
      expiresAtMs: Date.parse(envelope.authority.expiresAt),
    });
  }

  private issueCapabilities(
    envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
    authorityRef: CodingRuntimeAuthorityRef,
    modelProfile: CodingWorkbenchModelProfile,
  ):
    { readonly modelGatewayCapability: string; readonly toolFacadeCapability: string } | undefined {
    const modelGateway = this.issueCapability(
      envelope,
      authorityRef,
      "model-gateway",
      modelProfile,
    );
    const toolFacade = this.issueCapability(envelope, authorityRef, "tool-facade", modelProfile);
    if (modelGateway.ok && toolFacade.ok) {
      return {
        modelGatewayCapability: modelGateway.capability,
        toolFacadeCapability: toolFacade.capability,
      };
    }
    this.registry.revoke(authorityRef);
    this.capabilities.revokeRun(authorityRef.runId);
    return undefined;
  }

  private settleAfterTermination(runId: string, nowIso: string): boolean {
    if (this.runtimeState.state === "recovery-required") {
      return this.applyTerminationIdle(nowIso);
    }
    const transitions = REAP_SETTLEMENT_TRANSITIONS[this.runtimeState.state];
    if (transitions === undefined) return false;
    for (const target of transitions) {
      if (!this.transition(runId, target, nowIso)) return false;
    }
    return this.applyTerminationIdle(nowIso);
  }

  private applyTerminationIdle(nowIso: string): boolean {
    const candidate = transitionedState(this.runtimeState, "idle", nowIso, undefined);
    if (!validateCodingWorkbenchRuntimeState(candidate).ok) return false;
    this.runtimeState = candidate;
    return true;
  }
}

const REAP_SETTLEMENT_TRANSITIONS: Partial<
  Readonly<Record<CodingWorkbenchRuntimeStateName, readonly CodingWorkbenchRuntimeStateName[]>>
> = {
  starting: ["cancelled"],
  ready: ["stopping", "cancelled"],
  running: ["stopping", "cancelled"],
  paused: ["stopping", "cancelled"],
  "awaiting-approval": ["stopping", "cancelled"],
  stopping: ["cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
  "taken-over": [],
};

function capabilityMatchesDelegation(
  binding: RuntimeCapabilityResolutionBinding,
  reference: CodingRuntimeAuthorityRef | undefined,
  input: CodingRuntimeCapabilityRecheckInput,
): reference is CodingRuntimeAuthorityRef {
  return (
    reference?.runId === binding.runId &&
    binding.envelopeDigest === reference.envelopeDigest &&
    binding.workspaceRootDigest === editorAgentWorkspaceRootDigest(input.workspaceRoot) &&
    binding.adapterKind === input.adapterKind
  );
}

type RuntimeCapabilityResolutionBinding = Extract<
  ReturnType<RuntimeCapabilityStore["authenticate"]>,
  { readonly ok: true }
>["binding"];

function reusableTransitionRequiresReapProof(
  current: CodingWorkbenchRuntimeStateName,
  target: CodingWorkbenchRuntimeStateName,
  reapPendingRunId: string | undefined,
): boolean {
  return target === "idle" && (current === "recovery-required" || reapPendingRunId !== undefined);
}

function transitionAllowed(
  current: CodingWorkbenchRuntimeState,
  target: CodingWorkbenchRuntimeStateName,
  runId: string | undefined,
  reapPendingRunId: string | undefined,
  treeBound: boolean,
): boolean {
  if (reusableTransitionRequiresReapProof(current.state, target, reapPendingRunId)) return false;
  if ((target === "ready" || target === "running") && !treeBound) return false;
  if (!isLegalCodingWorkbenchRuntimeTransition(current.state, target)) return false;
  return current.runId === undefined || current.runId === runId;
}

// A run takes new productive work while it runs or awaits a decision. A starting or paused run
// still holds its authority: its runtime may connect (a session's event stream) and its work in
// flight goes on, but its new work waits (at the pause gate, while paused). Stopping and every
// terminal state hold none.
const WORK_ADMITTING_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "running",
  "awaiting-approval",
]);
const WORK_HOLDING_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  ...WORK_ADMITTING_STATES,
  "starting",
  "ready",
  "paused",
]);

function isTerminalRuntimeState(state: CodingWorkbenchRuntimeStateName): boolean {
  return ["succeeded", "failed", "cancelled", "taken-over", "recovery-required"].includes(state);
}

function transitionedState(
  previous: CodingWorkbenchRuntimeState,
  target: CodingWorkbenchRuntimeStateName,
  nowIso: string,
  failureCode: CodingWorkbenchRuntimeFailureCode | undefined,
): CodingWorkbenchRuntimeState {
  const clear = target === "idle";
  return {
    ...previous,
    state: target,
    revision: previous.revision + 1,
    updatedAt: nowIso,
    ...(clear
      ? {
          runId: undefined,
          taskId: undefined,
          workspaceId: undefined,
          runtimeSource: undefined,
          modelSource: undefined,
          failureCode: undefined,
        }
      : {}),
    ...(failureCode === undefined ? {} : { failureCode }),
  };
}

function mintApprovalBinding(
  intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
  taskId: string,
  operatorId: string,
): SupervisedCodingApprovalBindingOnce {
  return {
    grantScope: "once",
    runId: "coding-runtime-mint",
    requestId: intent.requestId,
    actionKind: "system-mutation",
    scopeDigest: sha256Hex(canonicalise({ taskId, operatorId, startIntent: intent })),
    connectorScopes: [],
  };
}

function startIntentDigest(
  intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
): string {
  return sha256Hex(canonicalise(intent));
}

function mintedDeadline(
  runId: string,
  envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
  nowIso: string,
): { readonly runId: string; readonly deadlineMs: number; readonly expiresAtMs: number } {
  const expiresAtMs = Date.parse(envelope.authority.expiresAt);
  return { runId, deadlineMs: runtimeDeadlineMs(envelope, nowIso), expiresAtMs };
}

// When a minted envelope runs out of time (F9, #3873): its `expiresAt`, or `maxRuntimeMs` after the
// mint, whichever comes first. An unreadable instant yields NaN, which no clock reaches, so a run is
// never said to have run out of time on a deadline nobody can read.
function runtimeDeadlineMs(
  envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
  nowIso: string,
): number {
  return Math.min(
    Date.parse(envelope.authority.expiresAt),
    Date.parse(nowIso) + envelope.authority.budget.maxRuntimeMs,
  );
}

// Git-delivery's `projectId` is the canonical workspace root its route resolves and then compares
// with `workspaceRoot` at admission. The runtime context's `projectId` is the repository identity
// used by runtime-fact projection, so projecting it here made every managed-worktree delivery
// request fail `workspace-out-of-envelope` even when the exact active root matched. Preserve both
// meanings at their owning boundaries. A run admitted on a GitHub repository delivers
// through that one alone; any other run names none.
function deliveryWorkspace(context: CodingRuntimeTrustedContext): {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly repositoryDigest?: string;
  readonly repositoryKind?: NonNullable<CodingRuntimeTrustedContext["repositoryIdentity"]>["kind"];
} {
  const { workspaceRoot, repositoryIdentity: identity } = context;
  return {
    projectId: workspaceRoot,
    workspaceRoot,
    ...(identity === undefined ? {} : { repositoryKind: identity.kind }),
    ...(identity?.kind === "github-origin" ? { repositoryDigest: identity.digest } : {}),
  };
}

function stateForMint(
  previous: CodingWorkbenchRuntimeState,
  envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
  nowIso: string,
): CodingWorkbenchRuntimeState {
  return {
    schemaVersion: "1",
    state: "starting",
    revision: previous.revision + 1,
    updatedAt: nowIso,
    runId: envelope.authority.runId,
    taskId: envelope.binding.taskId,
    workspaceId: envelope.binding.workspaceId,
    runtimeSource: envelope.authority.runtimeSource,
    modelSource: envelope.authority.modelProfile.source,
  };
}

function buildRuntimeAuthority(
  intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }>,
  context: CodingRuntimeTrustedContext,
  issuedAt: string,
  runId: string,
  nonce: string,
  approvalDigest: string,
): CodingWorkbenchRuntimeAuthorityEnvelope {
  const identity = projectedIdentity(context);
  const branch = projectedBranch(context.branch);
  const modelProfile = {
    ...context.modelProfile,
    profileId: projectRuntimeAuthorityValue("profile", context.modelProfile.profileId),
  };
  const authority: CodingWorkbenchAuthorityEnvelope = {
    schemaVersion: "1",
    runId,
    localUser: identity.localUser,
    taskRefs: [identity.taskId],
    workspace: identity.workspace,
    branch,
    requestedMode: intent.requestedMode,
    deploymentCeiling: context.deploymentCeiling,
    effectiveMode: resolveEffectiveCodingWorkbenchMode(
      intent.requestedMode,
      context.deploymentCeiling,
    ),
    runtimeSource: context.runtimeSource,
    actionClasses: context.actionClasses,
    connectorScopes: context.connectorScopes,
    modelProfile,
    commandPolicy: context.commandPolicy,
    networkPolicy: context.networkPolicy,
    gates: context.gates,
    budget: context.budget,
    expiresAt: context.expiresAt,
    approvalProofDigest: approvalDigest,
  };
  return {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    authority,
    binding: identity.binding,
    intentDigest: startIntentDigest(intent),
    nonceDigest: sha256Hex(nonce),
    issuedAt,
  };
}

function projectedIdentity(context: CodingRuntimeTrustedContext): {
  readonly localUser: string;
  readonly taskId: string;
  readonly workspace: CodingWorkbenchAuthorityEnvelope["workspace"];
  readonly binding: CodingWorkbenchRuntimeExecutionBinding;
} {
  const taskId = projectRuntimeAuthorityValue("task", context.taskId);
  const { workspaceId, workspaceRootDigest: rootDigest } = projectRuntimeWorkspace(context);
  return {
    localUser: projectRuntimeAuthorityValue("operator", context.operatorId),
    taskId,
    workspace: { workspaceId, rootLabel: workspaceId, rootDigest },
    binding: {
      taskId,
      projectId: projectRuntimeAuthorityValue("project", context.projectId),
      projectDigest: context.projectDigest,
      workspaceId,
      workspaceRootDigest: rootDigest,
      branchRef: projectRuntimeAuthorityValue("branch", context.branchRef),
      branchHeadDigest: context.branchHeadDigest,
    },
  };
}

function projectedBranch(
  branch: CodingWorkbenchBranchConstraints,
): CodingWorkbenchBranchConstraints {
  const headRef = projectRuntimeAuthorityValue("branch", branch.headRef);
  return {
    ...branch,
    baseRef: projectRuntimeAuthorityValue("branch", branch.baseRef),
    headRef,
    allowedPrefixes: [headRef],
  };
}

function runtimeAdapterKind(
  runtimeSource: CodingWorkbenchRuntimeAuthorityEnvelope["authority"]["runtimeSource"],
): CodingWorkbenchRuntimeAdapterKind | undefined {
  if (runtimeSource === "keiko-sidecar") return "model-gateway-sidecar";
  if (runtimeSource === "codex-cli-adapter") return "codex-cli-adapter";
  return undefined;
}

export function runtimeCapabilityAdmissionFailure(reason: "invalid" | "expired" | "revoked"): {
  readonly ok: false;
  readonly reason: CodingWorkbenchRuntimeFailureCode;
} {
  if (reason === "expired") return { ok: false, reason: "authority-expired" };
  if (reason === "revoked") return { ok: false, reason: "revoked" };
  return { ok: false, reason: "authority-resolution-failed" };
}

export function codingRuntimeBudgetDigest(budget: CodingWorkbenchBudget): string {
  return sha256Hex(canonicalise(budget));
}

export function codingRuntimeFactDigest(value: unknown): string {
  return sha256Hex(canonicalise(value));
}

export function codingRuntimeAuthorityEnvelopeDigest(
  envelope: CodingWorkbenchAuthorityEnvelope,
): string {
  return editorAgentAuthorityEnvelopeDigest(envelope);
}
