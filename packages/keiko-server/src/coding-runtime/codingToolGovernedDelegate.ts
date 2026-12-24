import type { CodingToolBudgetOutcome } from "./codingToolFacadePorts.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { isWriterStagingName } from "../gitPorcelainStatus.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { CodingRuntimeDeliveryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import type { CodingRuntimeCiResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-ci";
import type { CodingRepositoryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-repository-search";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { isCodingSafeActivityPresentationPath } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import type {
  AuxiliaryCapabilityOutcomeV1,
  VerifiedCommitResult,
  CodingRuntimeGitResult,
  SkillDiscoveryResultV1,
} from "@oscharko-dev/keiko-contracts";

import {
  EDIT_PREPARE_CAUSES,
  EDIT_READ_REASONS,
  type CodingToolDelegatePort,
  type CodingToolMutationGuard,
  type EditPrepareCause,
  type EditReadReason,
} from "./codingToolFacadePorts.js";
import type {
  CiRepairExecutionBudget,
  CiRepairExecutionLease,
} from "./codingRuntimeCiRepairController.js";
import type {
  CodingToolActionRequest,
  CodingToolEgressReadResult,
  CodingToolReadResult,
  CodingToolVerificationFailure,
  CodingToolVerificationResult,
  VerificationNotRunStep,
  VerificationResourceLimitWord,
} from "./codingToolIpc.js";
import { FILE_DIRECTORY_TRANSITION_GUIDANCE } from "./codingToolReplacementEdits.js";
import { CODING_RUNTIME_TOOL_RESULT_OPERATION } from "./codingRuntimeActivityOperations.js";

export type CodingToolActionOf<Kind extends CodingToolActionRequest["action"]> = Extract<
  CodingToolActionRequest,
  { readonly action: Kind }
>;

export interface GovernedCodingToolPort<Kind extends CodingToolActionRequest["action"]> {
  readonly execute: (
    request: CodingToolActionOf<Kind>,
    signal: AbortSignal | undefined,
    mutationGuard: CodingToolMutationGuard,
  ) => Promise<GovernedCodingToolResult>;
}

type GovernedCodingToolRead = CodingToolReadResult | CodingToolEgressReadResult;
export type GovernedCodingToolResult =
  | {
      readonly status: "completed";
      readonly read?: GovernedCodingToolRead | undefined;
      readonly auxiliary?: AuxiliaryCapabilityOutcomeV1 | undefined;
      readonly draftDelivery?: CodingRuntimeDeliveryResult;
      readonly verifiedCommit?: VerifiedCommitResult;
      readonly git?: CodingRuntimeGitResult;
      readonly ci?: CodingRuntimeCiResult;
      readonly search?: CodingRepositoryResult;
      readonly verification?: CodingToolVerificationResult;
      readonly windowsNotice?: string;
      readonly skills?: SkillDiscoveryResultV1 | undefined;
      /** Fresh server-only approval-store observation; the immutable domain receipt is unchanged. */
      readonly approvalDisposition?: "ready" | undefined;
    }
  // `reasonCode` is a closed-vocabulary marker. The facade forwards only its own allowlisted,
  // body-free codes and collapses every unrecognized value to a bare failed outcome. `message` is
  // the editor route's own sentence for a refused edit; only an edit carries it, and the facade
  // decides whether the model sees it. `prepareCause` and `readReason` are closed words an edit's
  // `EDIT_PREPARE_FAILED` refusal carries beside its code: they are for the run's refusal
  // escalation, never for the model.
  | {
      readonly status: "failed";
      readonly reasonCode?: string | undefined;
      readonly message?: string | undefined;
      readonly prepareCause?: EditPrepareCause | undefined;
      readonly stage?: "session-list";
      readonly readReason?: EditReadReason | undefined;
      /** Only the authenticated live UI may display this validated path. */
      readonly affectedRelativePath?: string | undefined;
      readonly windowsSharingPath?: string | undefined;
      readonly verificationFailure?: CodingToolVerificationFailure | undefined;
      readonly windowsNotice?: string;
      /** The steps of a verification that never executed, each with its closed reason (F74). */
      readonly notRun?: readonly VerificationNotRunStep[] | undefined;
      /** Keiko installed the npm dependencies for the run's own shell while refusing (#4522). */
      readonly shellDependencies?: "installed" | undefined;
      /** The package folders a verification could not choose between (`packageDir`). */
      readonly packageCandidates?: readonly string[] | undefined;
      /** The closed limit a verification step reached (output, memory or wall time). */
      readonly resourceLimit?: VerificationResourceLimitWord | undefined;
    };

export interface CodingToolGovernedPorts {
  readonly repositoryRead: GovernedCodingToolPort<"read">;
  readonly repositoryDiscover: GovernedCodingToolPort<"discover">;
  readonly repositorySearch: GovernedCodingToolPort<"search">;
  readonly editorChangeset: GovernedCodingToolPort<"edit">;
  readonly commandRunner: GovernedCodingToolPort<"command">;
  readonly verificationRunner: GovernedCodingToolPort<"verification">;
  readonly gitAuthority: GovernedCodingToolPort<"git">;
  readonly deliveryAuthority: GovernedCodingToolPort<"delivery">;
  readonly connectorAuthority: GovernedCodingToolPort<"connector">;
  readonly egressAuthority: GovernedCodingToolPort<"egress">;
  readonly skillAuthority?: GovernedCodingToolPort<"skill"> | undefined;
  readonly skillDiscovery?: GovernedCodingToolPort<"skill-discover"> | undefined;
  readonly childAgentAuthority?: GovernedCodingToolPort<"child-agent"> | undefined;
}

function repairBudgetRefusalReason(budget: CiRepairExecutionBudget): string {
  return budget.ciObservationRequired?.() === true
    ? "ci-observation-required"
    : "ci-repair-budget-blocked";
}

// A refusal that asks for a fresh CI observation can be met, and one the budget gives for another
// cause (authority, storage, a stale record) is no used-up budget: only exhaustion counts.
function refusedByRepairBudget(
  budget: CiRepairExecutionBudget,
  observeOutcome: ((outcome: CodingToolBudgetOutcome) => void) | undefined,
): { readonly outcome: "failed"; readonly reasonCode: string } {
  const reasonCode = repairBudgetRefusalReason(budget);
  if (reasonCode === "ci-repair-budget-blocked" && budget.repairBudgetExhausted?.() === true)
    observeOutcome?.({ kind: "budget", source: "ci-repair", refused: true });
  return { outcome: "failed", reasonCode };
}

type RepairAdmission =
  | { readonly refused: ReturnType<typeof refusedByRepairBudget>; readonly lease?: undefined }
  | { readonly refused?: undefined; readonly lease: CiRepairExecutionLease | undefined };

// A refusal by the repair budget is reported, and so is the first admission after one.
function repairAdmission(
  budget: CiRepairExecutionBudget | undefined,
  observeOutcome: ((outcome: CodingToolBudgetOutcome) => void) | undefined,
): (request: CodingToolActionRequest) => RepairAdmission {
  let refusing = false;
  return (request) => {
    const lease = budget?.admitTool(request);
    if (budget !== undefined && lease === undefined) {
      refusing = true;
      return { refused: refusedByRepairBudget(budget, observeOutcome) };
    }
    if (lease !== undefined && refusing) {
      refusing = false;
      observeOutcome?.({ kind: "budget", source: "ci-repair", refused: false });
    }
    return { lease };
  };
}

export function createCodingToolGovernedDelegate(
  ports: CodingToolGovernedPorts,
  budget?: CiRepairExecutionBudget,
  activityLog: ServerLogSink = processServerLogSink(),
  observeOutcome?: (outcome: CodingToolBudgetOutcome) => void,
): CodingToolDelegatePort {
  const admit = repairAdmission(budget, observeOutcome);
  return {
    execute: async (request, signal, mutationGuard): Promise<unknown> => {
      if (signal?.aborted === true) return { outcome: "failed" };
      if (!mutationGuard.check()) return { outcome: "failed" };
      const admission = admit(request);
      if (admission.refused !== undefined) return admission.refused;
      const lease = admission.lease;
      const guard = withRepairLease(mutationGuard, lease, budget);
      let result: GovernedCodingToolResult | undefined;
      try {
        result = await dispatch(ports, request, signal, guard);
        if (!completionLive(result, guard, signal)) {
          return discardedResult(activityLog, request, guard);
        }
        return governedOutcome(request.action, result);
      } finally {
        lease?.settle(result);
      }
    },
  };
}

function discardedResult(
  activityLog: ServerLogSink,
  request: CodingToolActionRequest,
  guard: CodingToolMutationGuard,
): { readonly outcome: "failed" } {
  activityLog.write(
    activityLogEvent(
      CODING_RUNTIME_TOOL_RESULT_OPERATION,
      {
        level: "warn",
        correlationId: guard.binding?.runId ?? UNKNOWN_CORRELATION_ID,
        errorKind: "authority-denied",
      },
      { actionKind: request.action, state: "discarded", reason: "authority-denied" },
    ),
  );
  return { outcome: "failed" };
}

function withRepairLease(
  guard: CodingToolMutationGuard,
  lease: CiRepairExecutionLease | undefined,
  budget: CiRepairExecutionBudget | undefined,
): CodingToolMutationGuard {
  return lease === undefined
    ? guard
    : {
        ...guard,
        check: (): boolean => guard.check() && lease.check(),
        chargeDelegatedRead: (delegationId, idempotencyKey): boolean =>
          guard.chargeDelegatedRead?.(delegationId, idempotencyKey) === true &&
          budget?.chargeDelegatedRead?.(delegationId, idempotencyKey) === true,
        canChargeDelegatedRead: (): boolean =>
          guard.canChargeDelegatedRead?.() === true && budget?.canChargeDelegatedRead?.() === true,
      };
}
function completionLive(
  result: GovernedCodingToolResult,
  guard: CodingToolMutationGuard,
  signal: AbortSignal | undefined,
): boolean {
  return result.status !== "completed" || (signal?.aborted !== true && guard.check());
}

// Repository reads AND research fetches (#2387) carry their governed payload back; skills and
// read-only child agents carry their auxiliary outcome. Every other action, and every non-completed
// result, returns the bare outcome only — a payload never rides out on a status the port did not
// complete.
const READ_BEARING_ACTIONS: ReadonlySet<CodingToolActionRequest["action"]> = new Set([
  "read",
  "discover",
  "egress",
]);
const AUXILIARY_BEARING_ACTIONS: ReadonlySet<CodingToolActionRequest["action"]> = new Set([
  "skill",
  "child-agent",
]);

function governedOutcome(
  action: CodingToolActionRequest["action"],
  result: GovernedCodingToolResult,
): unknown {
  if (result.status === "failed") return governedFailureOutcome(action, result);
  const domain = gitOutcome(action, result);
  if (domain !== undefined) return domain;
  if (READ_BEARING_ACTIONS.has(action) && result.read !== undefined) {
    return { outcome: "completed", read: result.read };
  }
  if (AUXILIARY_BEARING_ACTIONS.has(action) && result.auxiliary !== undefined) {
    return { outcome: "completed", auxiliary: result.auxiliary };
  }
  return { outcome: "completed" };
}

export const WORKSPACE_READ_CLEANUP_PENDING = "workspace-read-cleanup-pending";

// These exact names are denied to file tools. Only such a name can label a pending cleanup, with its
// folder where the run may read it: the person needs both to find the file.
export function patchCleanupPresentationName(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const cut = path.lastIndexOf("/") + 1;
  const name = path.slice(cut);
  if (!isCodingSafeActivityPresentationPath(name) || !isWriterStagingName(name)) return undefined;
  if (cut === 0) return name;
  if (isDenied(path.slice(0, cut - 1))) return undefined;
  // A folder the page cannot show safely never hides the file itself.
  return isCodingSafeActivityPresentationPath(path) ? path : name;
}

function governedFailureOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "failed" }>,
): unknown {
  if (result.reasonCode === undefined) return { outcome: "failed" };
  if (action === "verification") {
    const verification = verificationFailureOutcome(result, result.reasonCode);
    if (result.windowsNotice !== undefined)
      return {
        outcome: "failed",
        reasonCode: result.reasonCode,
        ...verification,
        windowsNotice: result.windowsNotice,
      };
    if (verification !== undefined) return verification;
  }
  if (action === "edit") return editFailureOutcome(result);
  const failure = { outcome: "failed", reasonCode: result.reasonCode };
  return action === "read" && result.reasonCode === WORKSPACE_READ_CLEANUP_PENDING
    ? {
        ...failure,
        affectedRelativePath: patchCleanupPresentationName(result.affectedRelativePath),
      }
    : failure;
}

// The one detail a failed verification carries to the facade, in the order the model needs it: a
// red run's structured failure, the steps that never ran, the limit a step reached, the packages to
// choose between. A failure with none of them is a bare reason code.
function verificationFailureOutcome(
  result: Extract<GovernedCodingToolResult, { readonly status: "failed" }>,
  reasonCode: string,
): Record<string, unknown> | undefined {
  if (result.verificationFailure !== undefined) {
    return { outcome: "failed", reasonCode, verificationFailure: result.verificationFailure };
  }
  if (result.notRun !== undefined) {
    return {
      outcome: "failed",
      reasonCode,
      notRun: result.notRun,
      ...(result.shellDependencies === undefined
        ? {}
        : { shellDependencies: result.shellDependencies }),
    };
  }
  if (result.resourceLimit !== undefined) {
    return { outcome: "failed", reasonCode, resourceLimit: result.resourceLimit };
  }
  if (result.packageCandidates !== undefined) {
    return { outcome: "failed", reasonCode, packageCandidates: result.packageCandidates };
  }
  return undefined;
}

export interface EditRefusalCause {
  readonly prepareCause?: EditPrepareCause;
  readonly readReason?: EditReadReason;
  readonly affectedRelativePath?: string;
  readonly windowsSharingPath?: string;
  readonly fileDirectoryTransition?: true;
}

function sharingCause(value: Record<string, unknown>): EditRefusalCause | undefined {
  const { reasonCode, windowsSharingPath } = value;
  if (reasonCode !== "EDIT_WRITE_NOT_APPLIED" && reasonCode !== "EDIT_WRITE_ROLLED_BACK")
    return undefined;
  return isCodingSafeActivityPresentationPath(windowsSharingPath) && !isDenied(windowsSharingPath)
    ? { windowsSharingPath }
    : undefined;
}

function writeRefusalCause(value: Record<string, unknown>): EditRefusalCause | undefined {
  const sharing = sharingCause(value);
  if (sharing !== undefined) return sharing;
  if (
    value.reasonCode === "EDIT_WRITE_NOT_APPLIED" &&
    value.message === FILE_DIRECTORY_TRANSITION_GUIDANCE
  )
    return { fileDirectoryTransition: true };
  if (
    value.reasonCode !== "EDIT_WRITE_NOT_APPLIED" &&
    value.reasonCode !== "EDIT_ROLLBACK_INCOMPLETE"
  )
    return undefined;
  const name = patchCleanupPresentationName(value.affectedRelativePath);
  return name === undefined ? undefined : { affectedRelativePath: name };
}

/** Both the governed delegate and the facade's staged edit port use the same presentation checks. */
export function editRefusalCause(value: Record<string, unknown>): EditRefusalCause | undefined {
  if (value.reasonCode !== "EDIT_PREPARE_FAILED") return writeRefusalCause(value);
  const prepareCause = EDIT_PREPARE_CAUSES.find((word) => word === value.prepareCause);
  if (prepareCause === undefined) return undefined;
  const readReason = EDIT_READ_REASONS.find((word) => word === value.readReason);
  if (readReason === undefined) return { prepareCause };
  const cancelledRead = prepareCause === "cancelled" && readReason === "cancelled";
  if (prepareCause !== "replacement-read-failed" && !cancelledRead) return { prepareCause };
  const path = value.affectedRelativePath;
  return {
    prepareCause,
    readReason,
    ...(isCodingSafeActivityPresentationPath(path) && !isDenied(path)
      ? { affectedRelativePath: path }
      : {}),
  };
}

// A refused edit keeps the editor route's sentence and, for a refusal raised while preparing the
// edit, its closed cause: the facade decides what the model sees, and tells the run's refusal bound
// the rest.
function editFailureOutcome(
  result: Extract<GovernedCodingToolResult, { readonly status: "failed" }>,
): unknown {
  return {
    outcome: "failed",
    reasonCode: result.reasonCode,
    ...(result.message === undefined ? {} : { message: result.message }),
    ...(result.stage === "session-list" ? { stage: result.stage } : {}),
    ...editRefusalCause(result),
  };
}

function gitOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): unknown {
  return (
    deliveryOutcome(action, result) ??
    searchOutcome(action, result) ??
    verificationOutcome(action, result) ??
    skillsOutcome(action, result)
  );
}

function verificationOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): unknown {
  return action === "verification" && result.verification !== undefined
    ? {
        outcome: "completed",
        verification: result.verification,
        ...(result.windowsNotice === undefined ? {} : { windowsNotice: result.windowsNotice }),
      }
    : undefined;
}

function deliveryOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): unknown {
  if (action === "git" && result.ci !== undefined) return { outcome: "completed", ci: result.ci };
  if (action === "git" && result.git !== undefined)
    return { outcome: "completed", git: result.git };
  if (action === "delivery" && result.draftDelivery !== undefined)
    return withApprovalDisposition({ draftDelivery: result.draftDelivery }, result);
  if (action === "delivery" && result.verifiedCommit !== undefined)
    return withApprovalDisposition({ verifiedCommit: result.verifiedCommit }, result);
  return undefined;
}

function withApprovalDisposition(
  domain: Readonly<Record<string, unknown>>,
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): Readonly<Record<string, unknown>> {
  return {
    outcome: "completed",
    ...domain,
    ...(result.approvalDisposition === undefined
      ? {}
      : { approvalDisposition: result.approvalDisposition }),
  };
}

function searchOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): unknown {
  return action === "search" && result.search !== undefined
    ? { outcome: "completed", search: result.search }
    : undefined;
}

function skillsOutcome(
  action: CodingToolActionRequest["action"],
  result: Extract<GovernedCodingToolResult, { readonly status: "completed" }>,
): unknown {
  return action === "skill-discover" && result.skills !== undefined
    ? { outcome: "completed", skills: result.skills }
    : undefined;
}

// One exhaustive line per governed action class: the switch IS the routing table and the compiler
// proves it total. A lookup object would need an `as never` cast to keep the per-action request
// types, trading a proven narrowing for an unchecked one.
// eslint-disable-next-line complexity -- exhaustive port routing table, see above
function dispatch(
  ports: CodingToolGovernedPorts,
  request: CodingToolActionRequest,
  signal: AbortSignal | undefined,
  mutationGuard: CodingToolMutationGuard,
): Promise<GovernedCodingToolResult> {
  switch (request.action) {
    case "read":
      return ports.repositoryRead.execute(request, signal, mutationGuard);
    case "discover":
      return ports.repositoryDiscover.execute(request, signal, mutationGuard);
    case "search":
      return ports.repositorySearch.execute(request, signal, mutationGuard);
    case "edit":
      return ports.editorChangeset.execute(request, signal, mutationGuard);
    case "command":
      return ports.commandRunner.execute(request, signal, mutationGuard);
    case "verification":
      return ports.verificationRunner.execute(request, signal, mutationGuard);
    case "git":
      return ports.gitAuthority.execute(request, signal, mutationGuard);
    case "delivery":
      return ports.deliveryAuthority.execute(request, signal, mutationGuard);
    case "connector":
      return ports.connectorAuthority.execute(request, signal, mutationGuard);
    case "egress":
      return ports.egressAuthority.execute(request, signal, mutationGuard);
    case "skill":
      return ports.skillAuthority?.execute(request, signal, mutationGuard) ?? failed();
    case "skill-discover":
      return ports.skillDiscovery?.execute(request, signal, mutationGuard) ?? failed();
    case "child-agent":
      return ports.childAgentAuthority?.execute(request, signal, mutationGuard) ?? failed();
  }
}

function failed(): Promise<GovernedCodingToolResult> {
  return Promise.resolve({ status: "failed" });
}
