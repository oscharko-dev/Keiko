import { isolationWithholdsShell, type OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import { toolOutputPreview } from "./codingSafeActivityToolDetail.js";
import {
  CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS,
  isCodingRuntimeDeliveryResult,
} from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import {
  VERIFIED_COMMIT_BLOCKING_PATHS_MAX,
  type VerifiedCommitBlockingPaths,
} from "../gitDelivery/verifiedCommitTypes.js";
import { isCodingRuntimeCiResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-ci";
import { isDraftToolRequest } from "./codingRuntimeDeliveryIpc.js";
import { emitToolHandlerFailure } from "./codingToolFacadeFailure.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import {
  isCodingRuntimeGitResult,
  normalizePersistedCodingRuntimeGitResult,
  isSafeTaskBranchName,
  type CodingRuntimeGitBranch,
  type CodingRuntimeGitResult,
  type CodingRuntimeGitStageCause,
} from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import {
  isVerifiedCommitResult,
  type VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import {
  isPushedDraftDeliveryPhase,
  type DraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import { isVerificationKind } from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import {
  closedWindowsNotice,
  closedWindowsStepIssue,
  windowsScriptRefusal,
  windowsToolchainNotice,
} from "@oscharko-dev/keiko-tools/internal/exec";
import {
  boundedCodingRepositoryResult,
  isCodingRepositoryResult,
} from "./codingRepositorySearchHandler.js";
import {
  NO_ACTIVE_SESSION_MESSAGE,
  WORKSPACE_READ_REFUSAL_CODES,
  WORKSPACE_DISCOVERY_REFUSAL_CODES,
} from "./codingToolReadEditPorts.js";
import { FILE_DIRECTORY_TRANSITION_GUIDANCE } from "./codingToolReplacementEdits.js";
import { isValidScopePath } from "@oscharko-dev/keiko-contracts/connected-context";
import { WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS } from "@oscharko-dev/keiko-contracts/runtime/workspace";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { isContainedAgentPath } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { isDenied } from "@oscharko-dev/keiko-workspace";

import type {
  AuxiliaryCapabilityOutcomeV1,
  VerificationFailureLocation,
  WorkspacePathDiscoveryEntry,
  WorkspacePathDiscoveryTruncationReason,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_SAFE_ACTIVITY_EDIT_REFUSAL_REASON_CODES,
  type CodingSafeActivityEditRefusalReason,
  type CodingSafeActivityToolFailureOrigin,
  type CodingSafeActivityGitAction,
  type CodingSafeActivityGitOutcome,
  type CodingSafeActivityToolPresentation,
  type CodingSafeActivityVerificationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { validateAuxiliaryCapabilityOutcomeV1 } from "@oscharko-dev/keiko-contracts/runtime/code-task-auxiliary";
import { validateSkillDiscoveryResultV1 } from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import {
  isVerificationDependencySummary,
  isVerificationFailureLocation,
  VERIFICATION_DEPENDENCY_FAILURE_STATES,
  VERIFICATION_OUTPUT_EXCERPT_MAX_CHARS,
  type VerificationDependencyRefusalReason,
} from "@oscharko-dev/keiko-contracts/runtime/verification";

import {
  CODING_TOOL_MAX_IN_FLIGHT,
  CODING_TOOL_MAX_REQUEST_BODY_BYTES,
  CODING_TOOL_MAX_READ_BYTES,
  CODING_TOOL_VERIFICATION_FAILURE_MAX_LOCATIONS,
  CODING_TOOL_VERIFICATION_SUMMARY_MAX_CHARS,
  declaredCodingToolAction,
  codingToolDiscoveryText,
  dependencyBootstrapFailureSummary,
  isPermissionObservation,
  parseCodingToolRequest,
  type CodingToolAction,
  type CodingToolActionRequest,
  type CodingToolEgressReadResult,
  type CodingToolReadResult,
  type CodingToolDiscoveryResult,
  type CodingToolResult,
  type CodingToolVerificationFailure,
  type CodingToolVerificationResult,
  type CodingToolCommitProofResult,
  type VerificationNotRunReason,
  VERIFICATION_RESOURCE_LIMIT_WORDS,
  GOVERNED_ASK_DECLINED_REASON_CODE,
  GOVERNED_ASK_EXPIRED_REASON_CODE,
  COMMIT_PROOF_UNAVAILABLE_CAUSES,
} from "./codingToolIpc.js";
import { isPermanentCommitProofCause } from "./codingCommitProofCause.js";
import {
  patchCleanupPresentationName,
  WORKSPACE_READ_CLEANUP_PENDING,
  editRefusalCause,
  type EditRefusalCause,
} from "./codingToolGovernedDelegate.js";
import type {
  CodingToolAdmission,
  CodingToolEditOutcome,
  CodingToolFacade,
  CodingToolFacadeInput,
  CodingToolFacadeOptions,
  CodingToolFacadePorts,
  CodingToolMutationGuard,
  EditPrepareCause,
  EditReadReason,
} from "./codingToolFacadePorts.js";
import {
  VERIFICATION_RUNNER_ERROR_CODES,
  type VerificationRunnerErrorCode,
} from "../editor/verificationRunnerErrors.js";

const READ_DIGEST = /^[a-f0-9]{64}$/u;
const VERIFICATION_FAILURE_SUMMARY =
  /^(?:test|targeted-test|typecheck|lint|build) failed; (?:0|[2-8]) structured failure locations$|^(?:test|targeted-test|typecheck|lint|build) failed; 1 structured failure location$/u;

// The contract-owned vocabulary combines the existing editor conflict/failure codes with the
// governed port's refusal and transport markers. Unknown delegate strings are withheld.
// Exported so the run's refusal escalation pins complete classification without a second list.
export const EDIT_FAILURE_REASON_CODES: ReadonlySet<string> = new Set<string>(
  CODING_SAFE_ACTIVITY_EDIT_REFUSAL_REASON_CODES,
);
// The verification PORT's own closed markers (productionManagedWorktreeTools.ts), as opposed to the
// runner vocabulary sourced below. The first two are raised BEFORE the runner is called: the run's
// authority or managed-workspace liveness was already gone when the tool call arrived, or the
// sidecar named a verifier this server does not implement (cursor review, PR #3381). The rest
// describe a run the runner actually finished — and only a RED run says VERIFICATION_FAILED: a
// timeout and a resource ceiling name their own cause, and a run that never executed
// (skipped/denied/cancelled) says so, because telling the model its tests failed when they did not
// run sends it back to code that is fine (PR #3381 review). The status→code mapping is exhaustive
// by type at the producer; this list is the vocabulary it may draw from.
const GOVERNED_VERIFICATION_REASON_CODES = [
  "verification-authority-revoked",
  "verification-verifier-unsupported",
  "verification-plan-changed",
  "checkout-busy",
  "VERIFICATION_FAILED",
  "VERIFICATION_TIMED_OUT",
  "VERIFICATION_RESOURCE_EXCEEDED",
  "VERIFICATION_NOT_RUN",
  "VERIFICATION_ISOLATION_UNAVAILABLE",
] as const;
export type GovernedVerificationReasonCode = (typeof GOVERNED_VERIFICATION_REASON_CODES)[number];
// The three runner codes that can only be minted at the HTTP boundary from the request envelope
// itself (verificationRoutes.ts: a malformed body, an oversized body, a run id naming no in-flight
// run). `runToReport` — the only runner entry point the governed verification port calls — cannot
// answer one, so they stay out of the model-facing set. Everything else in the closed runner
// vocabulary is forwarded, INCLUDING future additions: restating the codes here let a new runner
// refusal collapse back to a bare "failed" with no test failing (PR #3381 review).
const HTTP_ONLY_VERIFICATION_RUNNER_CODES: ReadonlySet<VerificationRunnerErrorCode> = new Set([
  VERIFICATION_RUNNER_ERROR_CODES.BAD_REQUEST,
  VERIFICATION_RUNNER_ERROR_CODES.PAYLOAD_TOO_LARGE,
  VERIFICATION_RUNNER_ERROR_CODES.RUN_NOT_FOUND,
]);
// Why a push or pull request proposal could not be recorded: the contract's own closed vocabulary,
// sourced rather than restated. A delivery refusal used to reach the model as a bare "failed", so it
// invented a cause (a "remote that is not accessible") for a run that simply had no issue
// (Coding Workbench live lab, 2026-10-30). Forwarded for the delivery action only.
const DELIVERY_FAILURE_REASON_CODES: ReadonlySet<string> = new Set<string>(
  CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS,
);
const GOVERNED_FAILURE_REASON_CODES: ReadonlySet<string> = new Set<string>([
  "ci-repair-budget-blocked",
  "ci-observation-required",
  "capability-backend-unavailable",
  "command-backend-unavailable",
  "command-authority-revoked",
  "command-execution-failed",
  "git-authority-revoked",
  "git-proposal-unknown",
  "git-execution-failed",
  "delivery-authority-revoked",
  // The workspace is an ordinary folder, not a Git repository (owner decision 2026-10-30): every
  // repository tool refuses with this one closed reason while edits, commands and verification work.
  "repository-required",
  "connector-authority-revoked",
  "search-authority-revoked",
  // A read the port refused for the model's own request (#3615): named, so the model can act on it
  // and the catalog settles the call as a refusal instead of a handler fault.
  ...Object.values(WORKSPACE_READ_REFUSAL_CODES),
  WORKSPACE_READ_CLEANUP_PENDING,
  ...Object.values(WORKSPACE_DISCOVERY_REFUSAL_CODES),
  ...GOVERNED_VERIFICATION_REASON_CODES,
  // The verification runner's own closed codes (editor/verificationRunnerErrors.ts), sourced rather
  // than restated for the same reason the two contract enums above are. A verification the runner
  // refused used to reach the model as a bare "failed", indistinguishable from a red test run, so
  // the agent re-ran it instead of reporting the blocker (end-to-end run, 2026-09-03).
  ...Object.values(VERIFICATION_RUNNER_ERROR_CODES).filter(
    (code) => !HTTP_ONLY_VERIFICATION_RUNNER_CODES.has(code),
  ),
]);
import type {
  CodingToolInvocationRegistry,
  CodingToolInvocationTakeResult,
} from "./codingToolInvocationRegistry.js";
import { windowsWorkbenchShellEnabled } from "./opencodeAgents.js";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";
import { SHELL_VERIFICATION_STATUS_RULE } from "./codingRuntimeVerificationContinuation.js";
import {
  openCodeToolMayAwaitOperator,
  type CanonicalCatalogFacadeBridge,
} from "../tool-catalog/catalogToolFacadeBridge.js";

// F8 (#3413): an optional, additive extension of CodingToolFacadeOptions. `codingToolFacadePorts.ts`
// stays the single owner of the base shape; this widens only the LOCAL parameter type accepted by
// this file's own composition function, so every existing caller that passes a plain
// CodingToolFacadeOptions (no `catalogBridge`) keeps its exact prior behaviour unchanged.
export interface CodingToolFacadeCreateOptions extends CodingToolFacadeOptions {
  /** Server-selected catalog and shell capability used for verification and delivery guidance. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /** LEGACY-WINDOWS-TOOLS: the mapped command runner may bind the Windows shell. */
  readonly windowsMappedShell?: boolean | undefined;
  /** The run's isolation on Windows; a sandboxed native run has no shell (step 1). */
  readonly toolIsolation?: OpenCodeToolIsolation | undefined;
  /** Resolves a catalog binding per covered tool call and settles it around the existing handler
   * execution (descriptor, disposition, budget, tool-catalog.* lifecycle log lines). Actions the
   * catalog does not cover dispatch exactly as before -- no behaviour change, no log line. */
  readonly catalogBridge?: CanonicalCatalogFacadeBridge | undefined;
  /** Where a governed handler's thrown failure is recorded; the process sink when absent. */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

/** The facade's guidance, verification evidence and host dependency checks share this decision. */
export function runHasShell(
  input: Pick<
    CodingToolFacadeCreateOptions,
    "toolProfile" | "windowsMappedShell" | "toolIsolation"
  >,
): boolean {
  return (
    (input.toolProfile === "native" && !isolationWithholdsShell(input.toolIsolation)) ||
    (input.toolProfile === "direct" &&
      input.windowsMappedShell === true &&
      windowsWorkbenchShellEnabled())
  );
}

export function createCodingToolFacade(
  ports: CodingToolFacadePorts,
  options: CodingToolFacadeCreateOptions = {},
): CodingToolFacade {
  const context: ExecutionContext = {
    ports,
    hasShell: runHasShell(options),
    maxBodyBytes: boundedOption(options.maxBodyBytes, CODING_TOOL_MAX_REQUEST_BODY_BYTES),
    maxInFlight: boundedOption(options.maxInFlight, CODING_TOOL_MAX_IN_FLIGHT),
    invocationRegistry: options.invocationRegistry,
    requireInvocationRegistryForEdits: options.requireInvocationRegistryForEdits === true,
    catalogBridge: options.catalogBridge,
    diagnostics: options.diagnostics,
    onToolSettled: options.onToolSettled,
    observeEditOutcome: options.observeEditOutcome,
    inFlight: { count: 0 },
    operatorLane: { count: 0 },
  };
  return {
    execute: async (input) => execute(context, input),
  };
}

interface ExecutionContext {
  readonly hasShell: boolean;
  readonly ports: CodingToolFacadePorts;
  readonly maxBodyBytes: number;
  readonly maxInFlight: number;
  readonly invocationRegistry: CodingToolInvocationRegistry | undefined;
  readonly requireInvocationRegistryForEdits: boolean;
  readonly catalogBridge: CanonicalCatalogFacadeBridge | undefined;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly onToolSettled: CodingToolFacadeOptions["onToolSettled"];
  readonly observeEditOutcome: ((outcome: CodingToolEditOutcome) => void) | undefined;
  readonly inFlight: { count: number };
  readonly operatorLane: { count: number };
}

async function executeCatalogRequest(
  context: ExecutionContext,
  input: DelegateInput,
  request: CodingToolActionRequest,
): Promise<CodingToolResult> {
  const bridge = context.catalogBridge;
  if (bridge === undefined) return empty("denied");
  const delegateState = { threw: false };
  try {
    const result = await bridge.execute(request, input, async (signal, mutationGuard) => {
      input.onDelegateStarted?.();
      try {
        const guard =
          request.action === "edit" ? observedEditGuard(input, mutationGuard) : mutationGuard;
        const value = await context.ports.delegate.execute(request, signal, guard);
        if (request.action === "edit") input.recordRollback?.(value);
        return project(request, value, context.hasShell);
      } catch (error) {
        // The canonical settlement owner needs the original stack and cause for ADR-0173.
        // Preserve only the old opaque failure marker here, after that owner has settled.
        delegateState.threw = true;
        throw error;
      }
    });
    return delegateState.threw && result.status === "failed" ? projected("failed") : result;
  } finally {
    if (request.action === "edit" && Buffer.isBuffer(input.body)) input.body.fill(0);
  }
}

async function execute(
  context: ExecutionContext,
  input: CodingToolFacadeInput,
): Promise<CodingToolResult> {
  if (hasOrigin(input.headers)) return empty("denied");
  if (isPermissionObservation(input.body, context.maxBodyBytes)) return empty("observed");
  const request = parseCodingToolRequest(input.body, context.maxBodyBytes);
  if (request === undefined) {
    const action = declaredCodingToolAction(input.body, context.maxBodyBytes);
    return answered(context, action, empty("invalid"));
  }
  return answered(context, request.action, await executeParsed(context, input, request));
}

// #3873: the run's effort roll-up counts each call the facade answered by its closed action and the
// status of the answer — never the request or the result.
function answered(
  context: ExecutionContext,
  action: CodingToolAction | undefined,
  result: CodingToolResult,
): CodingToolResult {
  context.onToolSettled?.(action, result.status);
  return result;
}

async function executeParsed(
  context: ExecutionContext,
  input: CodingToolFacadeInput,
  request: CodingToolActionRequest,
): Promise<CodingToolResult> {
  if (input.signal?.aborted === true) return empty("cancelled");
  // A call that may park on a human decision counts in its own lane (same bound), so pending
  // approvals never starve a read or a search of its slot.
  const lane = openCodeToolMayAwaitOperator(request) ? context.operatorLane : context.inFlight;
  if (lane.count >= context.maxInFlight) return empty("busy");
  lane.count += 1;
  try {
    if (request.action === "edit") return await executeEdit(context, input, request);
    return await routeParsed(context, input, request);
  } finally {
    lane.count -= 1;
  }
}

interface DelegateInput extends CodingToolFacadeInput {
  readonly onEditCommitted?: (() => void) | undefined;
  readonly recordRollback?: (value: unknown) => void;
}

// Cancellation can settle before the write delegate returns. Keep only the closed restoration
// reason, privately attached to this exact answer, never the late result or its file data.
const INTERRUPTED_EDIT_REASONS = new WeakMap<
  CodingToolResult,
  CodingSafeActivityEditRefusalReason
>();

function rollbackReason(value: unknown): CodingSafeActivityEditRefusalReason | undefined {
  const outcome = outcomeRecord(value);
  if (outcome?.outcome !== "failed") return undefined;
  switch (outcome.reasonCode) {
    case "EDIT_ROLLBACK_INCOMPLETE":
    case "EDIT_CANCELLED_ROLLED_BACK":
    case "EDIT_LEASE_ROLLED_BACK":
    case "EDIT_WRITE_ROLLED_BACK":
      return outcome.reasonCode;
    default:
      return undefined;
  }
}

function observedEditGuard(
  input: DelegateInput,
  guard: CodingToolMutationGuard,
): CodingToolMutationGuard {
  return input.onEditCommitted === undefined
    ? guard
    : { ...guard, onEditCommitted: input.onEditCommitted };
}

// Retain only the paths admitted for this call. A late response is never proof of a write.
function editReceipt(
  context: ExecutionContext,
  actionId: string,
  changedPaths: readonly string[],
): { readonly applied: () => boolean; readonly record: () => void } | undefined {
  const { observeEditOutcome, diagnostics } = context;
  if (!observeEditOutcome) return undefined;
  let applied = false;
  return {
    applied: () => applied,
    record(): void {
      if (applied) return;
      applied = true;
      try {
        observeEditOutcome({ kind: "applied", changedPaths });
      } catch (error) {
        emitToolHandlerFailure(diagnostics, actionId, error);
      }
    },
  };
}

// The catalog decides the answer and budget exactly once. The run must also learn whether
// the workspace was restored, whichever of the two facts arrived first.
async function executeEdit(
  context: ExecutionContext,
  input: CodingToolFacadeInput,
  request: Extract<CodingToolActionRequest, { readonly action: "edit" }>,
): Promise<CodingToolResult> {
  let interrupted: CodingToolResult | undefined;
  let reason: CodingSafeActivityEditRefusalReason | undefined;
  const report = (): void => {
    if (!interrupted || !reason) return;
    INTERRUPTED_EDIT_REASONS.set(interrupted, reason);
    try {
      input.onInterruptedEdit?.(codingToolEditPresentation(interrupted));
    } catch (error) {
      emitToolHandlerFailure(context.diagnostics, request.actionId, error);
    }
    try {
      context.observeEditOutcome?.({ kind: "refused", reasonCode: reason });
    } catch (error) {
      emitToolHandlerFailure(context.diagnostics, request.actionId, error);
    }
  };
  const recordRollback = (value: unknown): void => {
    if (reason !== undefined) return;
    reason = rollbackReason(value);
    report();
  };
  const paths = editChangedPaths(request);
  const receipt = editReceipt(context, request.actionId, paths);
  const result = await routeParsed(
    context,
    { ...input, recordRollback, onEditCommitted: receipt?.record },
    request,
  );
  if (receipt?.applied()) return result;
  if (result.status === "cancelled" || result.status === "timeout" || result.status === "denied") {
    interrupted = result;
    report();
  } else {
    observeEditResult(context.observeEditOutcome, result, paths);
  }
  return result;
}

// An admitted request's one path: the canonical catalog bridge for a covered action, else the
// governed delegate.
function routeParsed(
  context: ExecutionContext,
  input: DelegateInput,
  request: CodingToolActionRequest,
): Promise<CodingToolResult> {
  if (context.catalogBridge?.covers(request) === true) {
    return executeCatalogRequest(context, input, request);
  }
  context.catalogBridge?.recordUnbound(request, input);
  return executeAdmitted(context.ports, input, request, context);
}

// F5 (#3873): the run's refusal bound counts the edit as the model received it, whatever path
// answered it — the catalog bridge or the admitted delegate.
function observeEditResult(
  observe: ((outcome: CodingToolEditOutcome) => void) | undefined,
  result: CodingToolResult,
  changedPaths: readonly string[],
): void {
  if (observe === undefined) return;
  const outcome = codingToolEditOutcome(result);
  if (outcome === undefined) return;
  observe(outcome.kind === "applied" ? { kind: "applied", changedPaths } : outcome);
}

/**
 * The workspace paths a governed edit request names: its files, deletions and both sides of a
 * rename. A superset of what was applied is safe (it can only ask for a check, never skip one).
 * Paths are read for the documentation-only decision and stay in memory.
 */
function editChangedPaths(request: CodingToolActionRequest): readonly string[] {
  if (request.action !== "edit") return [];
  const { changeset } = request;
  const named = changeset.files.map((file) => file.file);
  if (!("edits" in changeset)) return named;
  return [
    ...new Set([
      ...named,
      ...(changeset.deletions ?? []),
      ...(changeset.renames ?? []).flatMap((rename) => [rename.from, rename.to]),
    ]),
  ];
}

/**
 * An answered edit's outcome: applied, or refused under the closed code the model was given — the
 * `reasonCode` the result exposes, else its governed-delegate evidence code, which carries the same
 * closed vocabulary (`projectEditFailure`). A refusal whose code the facade withheld reads as
 * `UNCLASSIFIED`; a human decision, cancellation or busy answer is not an outcome to count. An
 * `EDIT_PREPARE_FAILED` refusal also reports the closed cause the edit port gave it, which the model
 * never sees (`EDIT_REFUSAL_CAUSES`).
 */
function codingToolEditOutcome(result: CodingToolResult): CodingToolEditOutcome | undefined {
  if (result.status === "completed") return { kind: "applied" };
  if (result.status !== "failed") return undefined;
  const code = returnedEditReason(result);
  return {
    kind: "refused",
    reasonCode: code === undefined || code === "failed" ? "UNCLASSIFIED" : code,
    ...bodyFreeEditRefusalCause(EDIT_REFUSAL_CAUSES.get(result)),
  };
}

function returnedEditReason(
  result: Extract<CodingToolResult, { status: "failed" }>,
): string | undefined {
  return (
    result.reasonCode ?? result.evidence.find((item) => item.kind === "governed-delegate")?.code
  );
}

function bodyFreeEditRefusalCause(
  cause: EditRefusalCause | undefined,
): Omit<Extract<CodingToolEditOutcome, { kind: "refused" }>, "kind" | "reasonCode"> {
  return {
    ...(cause?.prepareCause === undefined ? {} : { prepareCause: cause.prepareCause }),
    ...(cause?.readReason === undefined ? {} : { readReason: cause.readReason }),
    ...(cause?.windowsSharingPath === undefined ? {} : { confirmedSharingLock: true }),
  };
}

/** Server-private live presentation; the affected path never enters the model reply or evidence. */
export function codingToolEditPresentation(
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  const candidate =
    result.status === "failed" ? returnedEditReason(result) : INTERRUPTED_EDIT_REASONS.get(result);
  const refusalReason = CODING_SAFE_ACTIVITY_EDIT_REFUSAL_REASON_CODES.find(
    (code) => code === candidate,
  );
  if (refusalReason === undefined) return {};
  const cause = EDIT_REFUSAL_CAUSES.get(result);
  const { prepareCause, readReason } = cause ?? {};
  const affectedRelativePath = cause?.windowsSharingPath ?? cause?.affectedRelativePath;
  return Object.freeze({
    refusalReason,
    failureOrigin: editAdvice(refusalReason, cause).origin,
    ...(prepareCause === undefined ? {} : { editPrepareCause: prepareCause }),
    ...(readReason === undefined ? {} : { editReadReason: readReason }),
    ...(affectedRelativePath === undefined ? {} : { affectedRelativePath }),
  });
}

// Only the checked explanation belongs in the live tool row. Never copy a delegate's
// free-form detail into presentation or the Activity Log.
const READ_CLEANUP_PATHS = new WeakMap<CodingToolResult, string>();

export function codingToolReadCleanupPresentation(
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  const affectedRelativePath = READ_CLEANUP_PATHS.get(result);
  return affectedRelativePath === undefined
    ? {}
    : { affectedRelativePath, failureOrigin: "keiko-refused" };
}

function rememberReadCleanupPath(
  request: CodingToolActionRequest,
  reason: string,
  result: CodingToolResult,
  path: unknown,
): void {
  if (request.action !== "read" || reason !== WORKSPACE_READ_CLEANUP_PENDING) return;
  const name = patchCleanupPresentationName(path);
  if (name !== undefined) READ_CLEANUP_PATHS.set(result, name);
}

const WINDOWS_STEP_EXPLANATIONS = new WeakMap<CodingToolResult, string>();

// The closed refusal codes of a governed verification that were never a check failing (#3579): the
// operator's package-script decision, a repository without a runnable step, and a run whose steps
// were skipped, denied or cancelled. A failed dependency install is distinguished below from a
// failed check even though both fail the verification report.
// Only reasons proving that the runner did not start can say it refused to run. Authority
// revocation can also withhold a result after the runner has already executed.
const VERIFICATION_OUTCOME_BY_REASON: ReadonlyMap<string, CodingSafeActivityVerificationOutcome> =
  new Map([
    ["WORKSPACE_TRUST_REQUIRED", "waiting-for-trust"],
    ["NO_RUNNABLE_STEPS", "no-runnable-steps"],
    ["VERIFICATION_NOT_RUN", "not-run"],
    ["VERIFICATION_ISOLATION_UNAVAILABLE", "isolation-unavailable"],
    ["VERIFICATION_RUNNER_UNAVAILABLE", "runner-unavailable"],
    ["PROJECT_NOT_FOUND", "runner-refused"],
    ["verification-verifier-unsupported", "runner-refused"],
    ["verification-plan-changed", "runner-refused"],
    ["checkout-busy", "runner-refused"],
    ["VERIFICATION_FAILED", "failed-check"],
  ]);

/**
 * Server-private live presentation of one answered `keiko_verification` call: why it ended as it
 * did, in the contract's closed words, from the result the model received. The same closed code the
 * model reads, never its prose, so the card cannot say a trust wait or an empty repository "failed".
 */
export function codingToolVerificationPresentation(
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  if (result.status === "completed") {
    if (!("verification" in result)) return {};
    return passedVerificationPresentation(result.windowsNotice);
  }
  if (result.status !== "failed") return {};
  if (dependenciesUnavailable(result)) {
    const issue = closedWindowsStepIssue(result.verificationFailure?.dependencies?.detail);
    return verificationIssue("dependencies-unavailable", issue);
  }
  const outcome = failedVerificationOutcome(result);
  if (outcome === undefined) return limitNotice(result);
  return verificationIssue(
    outcome,
    WINDOWS_STEP_EXPLANATIONS.get(result) ?? windowsToolchainNotice(result.windowsNotice),
  );
}

function failedVerificationOutcome(
  result: Extract<CodingToolResult, { status: "failed" }>,
): CodingSafeActivityVerificationOutcome | undefined {
  if (result.reasonCode === undefined) return undefined;
  const outcome = VERIFICATION_OUTCOME_BY_REASON.get(result.reasonCode);
  const refused = windowsScriptRefusal(result.windowsNotice) !== undefined;
  return outcome === "failed-check" && refused ? "scripts-refused" : outcome;
}

function limitNotice(
  result: Extract<CodingToolResult, { status: "failed" }>,
): CodingSafeActivityToolPresentation {
  const note = windowsToolchainNotice(result.windowsNotice);
  return note ? { errorText: { text: note, truncated: false } } : {};
}

function passedVerificationPresentation(
  notice: string | undefined,
): CodingSafeActivityToolPresentation {
  const note = windowsToolchainNotice(notice);
  const output = note === undefined ? undefined : toolOutputPreview(note);
  return Object.freeze({
    verificationOutcome: "passed",
    ...(output === undefined ? {} : { output }),
  });
}

function verificationIssue(
  verificationOutcome: CodingSafeActivityVerificationOutcome,
  issue: string | undefined,
): CodingSafeActivityToolPresentation {
  return Object.freeze({
    verificationOutcome,
    ...(issue === undefined ? {} : { errorText: { text: issue, truncated: false } }),
  });
}

// ADR-0043 D17 fails the report when dependency setup fails for either consumer. The validated
// bootstrap summary says no step ran. Never hide evidence of a failed check behind that label.
function dependenciesUnavailable(
  result: Extract<CodingToolResult, { readonly status: "failed" }>,
): boolean {
  if (result.reasonCode !== "VERIFICATION_FAILED") return false;
  const failure = result.verificationFailure;
  return (
    failure?.dependencies !== undefined &&
    failure.locations.length === 0 &&
    !failure.truncated &&
    summaryNamesItsSubject(failure.summary, failure.dependencies)
  );
}

// The shared lifecycle statuses of a stage, an unstage, a branch and the verified commit. A status
// this table does not name fails closed to `not-done`: an unknown outcome never reads "Succeeded".
const GIT_STEP_OUTCOME_BY_STATUS: ReadonlyMap<string, CodingSafeActivityGitOutcome> = new Map([
  ["succeeded", "completed"],
  ["approval-required", "waiting-for-approval"],
  ["blocked", "blocked"],
  ["drift", "changed"],
  ["failed", "not-done"],
  ["recovery-required", "not-done"],
  ["verification-failed", "verification-missing"],
]);

// Commit refusals whose cause the card names exactly (lab T37 audit, #4271): a failed check, a
// change only partly staged, and open editor files with unsaved changes. Every other reason keeps
// its status word.
const COMMIT_OUTCOME_BY_REASON: ReadonlyMap<string, CodingSafeActivityGitOutcome> = new Map([
  ["verification-failed", "verification-failed"],
  ["earlier-check-failed", "verification-failed"],
  ["candidate-not-staged", "not-staged"],
  ["buffers-dirty", "unsaved-changes"],
]);

// A refused task branch names its one cause on the card (lab U-24: a branch step refused as
// not-on-base read the generic policy sentence). authority-denied and policy-block stay `blocked`,
// which says exactly that; every other reason falls back to it too, never to a success word.
const BRANCH_OUTCOME_BY_REASON: ReadonlyMap<string, CodingSafeActivityGitOutcome> = new Map([
  ["invalid-name", "branch-invalid-name"],
  ["protected-name", "branch-protected-name"],
  ["branch-exists", "branch-exists"],
  ["not-on-base", "branch-not-on-base"],
  ["not-local-checkout", "branch-not-local-checkout"],
  ["executable-filters", "branch-executable-filters"],
  ["preflight-block", "branch-preflight"],
]);

// Push and pull request refusals the card can name. Every other reason, a GitHub sign-in, a refusal
// by Git or a provider failure among them, stays `not-done`: only a denied right is `blocked`. The
// run's delivery record holds the exact reason.
const DELIVERY_OUTCOME_BY_REASON: ReadonlyMap<string, CodingSafeActivityGitOutcome> = new Map([
  ["completed", "completed"],
  ["approval-required", "waiting-for-approval"],
  ["authority-denied", "blocked"],
  ["remote-drift", "changed"],
  ["issue-drift", "changed"],
  ["payload-changed", "changed"],
]);

const GIT_SYNC_COMPLETED_STATUSES: ReadonlySet<string> = new Set(["succeeded", "up-to-date"]);

function gitStepOutcome(status: string): CodingSafeActivityGitOutcome {
  return GIT_STEP_OUTCOME_BY_STATUS.get(status) ?? "not-done";
}

function commitOutcome(commit: VerifiedCommitResult): CodingSafeActivityGitOutcome {
  // The run sits on a protected branch (lab U-48): the same `blocked` status as any policy refusal,
  // but the closed block reason names the cause, so the card can say why. The decision is unchanged.
  if (commit.status === "blocked" && commit.blockReason === "protected-branch")
    return "commit-protected-branch";
  return COMMIT_OUTCOME_BY_REASON.get(commit.reason) ?? gitStepOutcome(commit.status);
}

function branchOutcome(
  git: Extract<CodingRuntimeGitResult, { readonly kind: "branch" }>,
): CodingSafeActivityGitOutcome {
  return git.status === "blocked"
    ? (BRANCH_OUTCOME_BY_REASON.get(git.reason) ?? "blocked")
    : gitStepOutcome(git.status);
}

// `ready` is a stage or unstage proposal prepared but not yet carried out: it claims no outcome.
function gitResultOutcome(git: CodingRuntimeGitResult): CodingSafeActivityGitOutcome | undefined {
  if (git.kind === "fetch" || git.kind === "pull")
    return GIT_SYNC_COMPLETED_STATUSES.has(git.status) ? "completed" : "not-done";
  if (git.kind === "branch") return branchOutcome(git);
  if (git.kind !== "stage" && git.kind !== "unstage") return undefined;
  return git.status === "ready" ? undefined : gitStepOutcome(git.status);
}

/**
 * Server-private live presentation of one answered Git step (stage, unstage, fetch, pull, branch,
 * the verified commit, a push or a pull request): how it really ended, in the contract's closed
 * words, from the result the model received. The facade answers a refusal as a completed call that
 * carries it, so without this the card reads "Succeeded" for a commit that never happened (lab T37,
 * #4271). A read, a stage or unstage that is only prepared and every other result present nothing.
 * `intent` is what a delivery call asked for: its record serves the push and the pull request alike.
 */
export function codingToolGitPresentation(
  result: CodingToolResult,
  intent?: DeliveryIntent,
): CodingSafeActivityToolPresentation {
  if (result.status === "failed") return deliveryRefusalPresentation(result.reasonCode, intent);
  if (result.status !== "completed") return {};
  const gitOutcome = gitStepOutcomeOf(result, intent);
  // Stage and unstage share the `keiko_git_stage` tool name: the row names which one it was (U-49).
  const gitAction = "git" in result ? gitIndexAction(result.git) : undefined;
  if (gitOutcome === undefined && gitAction === undefined) return {};
  return Object.freeze({
    ...(gitOutcome === undefined ? {} : { gitOutcome }),
    ...(gitAction === undefined ? {} : { gitAction }),
  });
}

// Early refusals never write a delivery record. Project only the closed causes of a
// delivery request. Neither guidance nor a repository identifier enters the presentation.
function deliveryRefusalPresentation(
  reason: string | undefined,
  intent: DeliveryIntent | undefined,
): CodingSafeActivityToolPresentation {
  if (intent !== "push" && intent !== "pull-request") return {};
  switch (reason) {
    case "verified-commit-required":
    case "remote-required":
    case "github-origin-required":
    case "github-connection-required":
      return { gitOutcome: reason };
    default:
      return {};
  }
}

/** The opaque reference a proposal and the execute that redeems it share (a digest of the id). */
export function codingGitProposalRef(proposalId: string): string {
  return createHash("sha256")
    .update(`keiko-git-proposal-ref\u0000${proposalId}`)
    .digest("hex")
    .slice(0, 16);
}

function resultProposalId(result: CodingToolResult): string | undefined {
  if ("verifiedCommit" in result) return result.verifiedCommit.proposalId;
  if ("draftDelivery" in result)
    return result.draftDelivery.status === "recorded"
      ? result.draftDelivery.record.proposalId
      : undefined;
  if ("git" in result)
    return result.git.kind === "stage" || result.git.kind === "unstage"
      ? result.git.proposalId
      : undefined;
  return undefined;
}

function requestProposalId(request: CodingToolActionRequest): string | undefined {
  if (request.action === "git" && "phase" in request && request.phase === "execute")
    return request.proposalId;
  if (request.action === "delivery" && request.phase === "execute") return request.proposalId;
  return undefined;
}

/**
 * Server-private live presentation tying a Git proposal to the `keiko_git_execute` that redeemed
 * it: both rows carry the same opaque reference, so the Workbench names exactly which proposal an
 * execute carried out instead of guessing from order. Absent when the call names no proposal.
 */
export function codingToolGitProposalPresentation(
  request: CodingToolActionRequest,
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  const proposalId = requestProposalId(request) ?? resultProposalId(result);
  return proposalId === undefined ? {} : { gitProposalRef: codingGitProposalRef(proposalId) };
}

/**
 * A proposal answered with `approvalDisposition: "ready"` needs no decision: policy authorized it or
 * the person already approved it, and only its execute step is left. It must not claim to wait for a
 * human (lab 2026-11-27, Full access).
 */
function proposalOutcome(
  outcome: CodingSafeActivityGitOutcome,
  approvalDisposition: "ready" | undefined,
): CodingSafeActivityGitOutcome {
  return outcome === "waiting-for-approval" && approvalDisposition === "ready"
    ? "prepared"
    : outcome;
}

type DeliveryIntent = Extract<CodingToolActionRequest, { readonly action: "delivery" }>["intent"];

/**
 * How a push or a pull request ended. A record speaks of the newest delivery step, not of the one
 * asked for: a second `keiko_pull_request` may answer with the completed push, and a second push
 * with the pull request proposed since. So the phase says whether THIS step happened.
 */
function deliveryOutcome(
  record: DraftDeliveryRecord,
  intent: DeliveryIntent | undefined,
): CodingSafeActivityGitOutcome {
  const { phase, reason } = record;
  if (intent === "push" && isPushedDraftDeliveryPhase(phase)) return "completed";
  if (intent === "pull-request" && phase === "pushed") return "not-done";
  return DELIVERY_OUTCOME_BY_REASON.get(reason) ?? "not-done";
}

function gitStepOutcomeOf(
  result: CodingToolResult,
  intent: DeliveryIntent | undefined,
): CodingSafeActivityGitOutcome | undefined {
  if ("verifiedCommit" in result)
    return proposalOutcome(commitOutcome(result.verifiedCommit), result.approvalDisposition);
  if ("draftDelivery" in result) {
    const delivery = result.draftDelivery;
    const outcome =
      delivery.status === "recorded" ? deliveryOutcome(delivery.record, intent) : "not-done";
    return proposalOutcome(outcome, result.approvalDisposition);
  }
  return "git" in result ? gitResultOutcome(result.git) : undefined;
}

function gitIndexAction(git: CodingRuntimeGitResult): CodingSafeActivityGitAction | undefined {
  return git.kind === "stage" || git.kind === "unstage" ? git.kind : undefined;
}

async function executeAdmitted(
  ports: CodingToolFacadePorts,
  input: DelegateInput,
  request: CodingToolActionRequest,
  options: Pick<
    ExecutionContext,
    "invocationRegistry" | "requireInvocationRegistryForEdits" | "diagnostics" | "hasShell"
  >,
): Promise<CodingToolResult> {
  const { invocationRegistry, requireInvocationRegistryForEdits, diagnostics } = options;
  const admission = ports.authority.admit(input.capability, request);
  if (!admission.ok) return empty("denied");
  if (input.signal?.aborted === true) return empty("cancelled");
  if (!admission.mutationGuard.check()) return empty("denied");
  if (request.action === "edit" && invocationRegistry !== undefined) {
    return executeStagedEdit(ports, input, request, admission, {
      registry: invocationRegistry,
      diagnostics,
    });
  }
  if (request.action === "edit" && requireInvocationRegistryForEdits) return empty("denied");
  return executePlainAction(ports, input, request, admission, options);
}

// F8 (#3413): every non-edit action's delegate call, optionally resolved as a catalog binding and
// settled by `catalogBridge` around the exact same call -- split out so `executeAdmitted` stays
// under the file's own complexity ceiling.
async function executePlainAction(
  ports: CodingToolFacadePorts,
  input: CodingToolFacadeInput,
  request: CodingToolActionRequest,
  admission: Extract<CodingToolAdmission, { readonly ok: true }>,
  options: Pick<ExecutionContext, "diagnostics" | "hasShell">,
): Promise<CodingToolResult> {
  input.onDelegateStarted?.();
  const runDelegate = (): Promise<unknown> =>
    ports.delegate.execute(request, input.signal, admission.mutationGuard);
  try {
    const outcome = await runDelegate();
    return project(request, outcome, options.hasShell);
  } catch (error) {
    return recordHandlerThrow(input.signal, request.actionId, error, options.diagnostics);
  }
}

async function executeStagedEdit(
  ports: CodingToolFacadePorts,
  input: DelegateInput,
  request: Extract<CodingToolActionRequest, { readonly action: "edit" }>,
  admission: Extract<CodingToolAdmission, { readonly ok: true }>,
  staging: {
    readonly registry: CodingToolInvocationRegistry;
    readonly diagnostics: ServerDiagnosticSink | undefined;
  },
): Promise<CodingToolResult> {
  const { registry, diagnostics } = staging;
  const binding = admission.binding ?? admission.mutationGuard.binding;
  const payload = typeof input.body === "string" ? Buffer.from(input.body, "utf8") : input.body;
  if (binding === undefined) return wipeAndReturn(payload, empty("denied"));
  const identity = {
    runId: binding.runId,
    actionId: request.actionId,
    idempotencyKey: request.idempotencyKey,
  };
  const staged = registry.stage({
    ...identity,
    digest: createHash("sha256").update(payload).digest("hex"),
    authorityExpiresAt: binding.expiresAt,
    payload,
  });
  if (staged.kind !== "staged") {
    return wipeAndReturn(payload, empty(staged.kind === "busy" ? "busy" : "denied"));
  }
  const claimed = registry.take(identity);
  if (claimed.kind !== "ready") return wipeAndReturn(payload, empty("denied"));
  try {
    return await executeClaimedEdit(ports, input, request, admission, { claimed, diagnostics });
  } finally {
    registry.settle(identity);
  }
}

// F8 (#3413): the ONE production path a governed `edit` actually takes (a real invocation registry
// is always supplied in production, per `createRuntimeCodingToolFacade`'s
// `requireInvocationRegistryForEdits: true`) -- so `keiko.changeset.edit` coverage belongs here,
// not only in the plain-action path `executeStagedEdit`'s caller never reaches for `edit`. Wraps
// the exact same single delegate call `executePlainAction` wraps, with the same denied-fault
// branch; the staging/claim/wipe security path above and the post-delegate cancellation recheck
// below are both untouched.
async function executeClaimedEdit(
  ports: CodingToolFacadePorts,
  input: DelegateInput,
  request: Extract<CodingToolActionRequest, { readonly action: "edit" }>,
  admission: Extract<CodingToolAdmission, { readonly ok: true }>,
  staged: {
    readonly claimed: Extract<CodingToolInvocationTakeResult, { readonly kind: "ready" }>;
    readonly diagnostics: ServerDiagnosticSink | undefined;
  },
): Promise<CodingToolResult> {
  const { claimed, diagnostics } = staged;
  const signal =
    input.signal === undefined ? claimed.signal : AbortSignal.any([input.signal, claimed.signal]);
  if (isAborted(signal)) return empty("cancelled");
  input.onDelegateStarted?.();
  const runDelegate = (): Promise<unknown> =>
    ports.delegate.execute(request, signal, observedEditGuard(input, admission.mutationGuard));
  try {
    const result = await runDelegate();
    if (!isAborted(signal)) return project(request, result);
    input.recordRollback?.(result);
    return empty("cancelled");
  } catch (error) {
    return recordHandlerThrow(signal, request.actionId, error, diagnostics);
  }
}

// A handler that threw its own abort because its caller went away was cancelled and records no
// failure. Any other throw is recorded, also when an abort raced it, so the defect stays visible;
// a caller that left is still answered cancelled.
function recordHandlerThrow(
  signal: AbortSignal | undefined,
  actionId: string,
  error: unknown,
  diagnostics: ServerDiagnosticSink | undefined,
): CodingToolResult {
  const aborted = signal?.aborted === true;
  const abortCaused = aborted && (error === signal.reason || isAbortError(error));
  if (!abortCaused) emitToolHandlerFailure(diagnostics, actionId, error);
  return aborted ? empty("cancelled") : projected("failed");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function wipeAndReturn<T extends CodingToolResult>(payload: Buffer, result: T): T {
  payload.fill(0);
  return result;
}

function outcomeRecord(
  value: unknown,
): (Record<string, unknown> & { readonly outcome: "completed" | "failed" }) | undefined {
  if (!isRecord(value)) return undefined;
  return value.outcome === "completed" || value.outcome === "failed"
    ? (value as Record<string, unknown> & { readonly outcome: "completed" | "failed" })
    : undefined;
}

function project(
  request: CodingToolActionRequest,
  input: unknown,
  hasShell = false,
): CodingToolResult {
  const value = outcomeRecord(input);
  if (value === undefined) return projected("failed");
  const editFailure = projectEditFailure(request, value);
  if (editFailure !== undefined) return editFailure;
  if (value.outcome === "failed") return projectGovernedFailure(request, value, hasShell);
  const domain = projectDomainResult(request, value, hasShell);
  if (domain !== undefined) return domain;
  const auxiliary = projectAuxiliary(request, value.auxiliary);
  if (auxiliary !== undefined) {
    return {
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      auxiliary,
    };
  }
  if (request.action === "skill" || request.action === "child-agent") return projected("failed");
  return projectCompletedPayload(request, value.read);
}

function projectCompletedPayload(
  request: CodingToolActionRequest,
  value: unknown,
): CodingToolResult {
  const read = projectPayload(request, value);
  if (read === undefined) return projected(request.action === "discover" ? "failed" : "completed");
  return {
    status: "completed",
    evidence: [{ kind: "governed-delegate", code: "completed" }],
    read,
  };
}

function isCodingToolVerificationResult(value: unknown): value is CodingToolVerificationResult {
  if (!isRecord(value) || value.status !== "passed" || !Array.isArray(value.completed))
    return false;
  if (value.completed.length === 0 || !Array.from(value.completed).every(isVerificationKind))
    return false;
  if (new Set(value.completed).size !== value.completed.length) return false;
  return value.commit === undefined
    ? Object.keys(value).length === 2
    : Object.keys(value).length === 3 && isCodingToolCommitProofResult(value.commit);
}

// The one next action each unavailable-proof reason admits. Unsaved editor buffers are saved, not
// staged: the stage-then-verify answer they got before sent the model into a loop (#3612).
const COMMIT_PROOF_NEXT_ACTIONS: ReadonlyMap<unknown, string> = new Map([
  ["candidate-drift", "verify-again"],
  ["proof-unavailable", "verify-again"],
  ["buffers-dirty", "save-then-verify"],
  ["earlier-check-failed", "repair-then-verify"],
  ["candidate-not-staged", "stage-then-verify"],
]);

function isCodingToolCommitProofResult(value: unknown): value is CodingToolCommitProofResult {
  if (!isRecord(value)) return false;
  if (value.commitProof === "recorded") return Object.keys(value).length === 1;
  if (value.commitProof === "admitted")
    return Object.keys(value).length === 2 && isVerifiedCommitBlockingPaths(value.blocking);
  return value.commitProof === "unavailable" && isUnavailableCommitProof(value);
}

function isUnavailableCommitProof(value: Record<string, unknown>): boolean {
  if (value.reasonCode === "proof-unavailable" && value.cause !== undefined)
    return isCausedUnavailableProof(value);
  const nextAction = COMMIT_PROOF_NEXT_ACTIONS.get(value.reasonCode);
  if (nextAction === undefined || value.nextAction !== nextAction) return false;
  if (value.reasonCode !== "candidate-not-staged" || value.blocking === undefined) {
    return Object.keys(value).length === 3;
  }
  return Object.keys(value).length === 4 && isVerifiedCommitBlockingPaths(value.blocking);
}

// A failed worktree read names its closed cause; the next action follows from whether reading
// again can ever help.
function isCausedUnavailableProof(value: Record<string, unknown>): boolean {
  const cause = COMMIT_PROOF_UNAVAILABLE_CAUSES.find((candidate) => candidate === value.cause);
  if (cause === undefined || Object.keys(value).length !== 4) return false;
  return (
    value.nextAction ===
    (isPermanentCommitProofCause(cause) ? "resolve-then-verify" : "verify-again")
  );
}

// Bounded, workspace-relative and exact-keyed, like every other payload crossing this boundary. A
// path is held to the repository's one root-relative identifier contract, never a POSIX-only
// approximation of it: drive, rooted, backslash and NUL forms are refused as surely as "..".
function isVerifiedCommitBlockingPaths(value: unknown): value is VerifiedCommitBlockingPaths {
  if (!isRecord(value) || Object.keys(value).length !== 4) return false;
  return (
    isBlockingCount(value.unstagedCount) &&
    isBlockingCount(value.untrackedCount) &&
    isBlockingPathList(value.unstaged) &&
    isBlockingPathList(value.untracked)
  );
}

function isBlockingCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isBlockingPathList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= VERIFIED_COMMIT_BLOCKING_PATHS_MAX &&
    value.every(
      (path) =>
        typeof path === "string" && path.length <= 512 && isRootRelativeFileIdentifier(path),
    )
  );
}

// The three closed, already-typed domain payloads a governed delegate outcome may carry, tried in
// a fixed order so `project()` itself stays a single flat dispatch instead of inlining every
// action's own branching (each helper already returns `undefined` for an action it does not own).
function projectDomainResult(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
  hasShell: boolean,
): CodingToolResult | undefined {
  return (
    projectRuntimeGit(request, value) ??
    projectVerifiedCommit(request, value, hasShell) ??
    projectSearch(request, value) ??
    projectVerification(request, value) ??
    projectSkillDiscovery(request, value)
  );
}

function projectVerification(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult | undefined {
  if (request.action !== "verification" || !isCodingToolVerificationResult(value.verification))
    return undefined;
  return {
    status: "completed",
    evidence: [{ kind: "governed-delegate", code: "completed" }],
    verification: value.verification,
    ...validatedToolchainNotice(request, value),
  };
}

// #3417: a discovery answers with the contract's closed listing or not at all; anything else the
// handler returned collapses to a failure rather than reaching the model.
function projectSkillDiscovery(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult | undefined {
  if (request.action !== "skill-discover") return undefined;
  const validated = validateSkillDiscoveryResultV1(value.skills);
  return validated.ok
    ? {
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        skills: validated.value,
      }
    : projected("failed");
}

function projectGitResult(git: unknown): CodingToolResult {
  return isCodingRuntimeGitResult(git)
    ? {
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        git,
        ...stageGuidance(git),
        ...branchGuidance(git),
      }
    : projected("failed");
}

function projectRuntimeGit(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult | undefined {
  if (request.action === "git" && request.operation === "ci")
    return isCodingRuntimeCiResult(value.ci)
      ? {
          status: "completed",
          evidence: [{ kind: "governed-delegate", code: "completed" }],
          ci: value.ci,
        }
      : projected("failed");
  if (request.action === "git" && request.operation !== "read" && request.operation !== "write")
    return projectGitResult(normalizePersistedCodingRuntimeGitResult(value.git));
  return undefined;
}

// Owner audit finding b2-5: a `draftDelivery` payload shaped `{ status: "unavailable", reason }`
// (no lease granted, or the delivery service busy — CodingRuntimeDeliveryResult, contracts) proves
// nothing was recorded. Reporting it as a "completed" delivery tells the model its push or PR
// succeeded when it did not. Only `status: "recorded"` rides out as completed; `"unavailable"`
// collapses to the facade's own closed "failed" reasonCode vocabulary, the same shape
// `projectGovernedFailure` already uses for a governed refusal.
function projectDraftDelivery(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult {
  if (!isCodingRuntimeDeliveryResult(value.draftDelivery)) return projected("failed");
  if (value.draftDelivery.status === "unavailable") {
    const reason = value.draftDelivery.reason;
    return { ...projected("failed", reason, true), ...governedFailureCoaching(request, reason) };
  }
  const disposition = approvalDisposition(value);
  if (disposition === false) return projected("failed");
  return {
    status: "completed",
    evidence: [{ kind: "governed-delegate", code: "completed" }],
    draftDelivery: value.draftDelivery,
    ...(disposition === undefined ? {} : { approvalDisposition: disposition }),
  };
}

function approvalDisposition(value: Record<string, unknown>): "ready" | false | undefined {
  if (!Object.hasOwn(value, "approvalDisposition")) return undefined;
  return value.approvalDisposition === "ready" ? "ready" : false;
}

function projectVerifiedCommit(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
  hasShell: boolean,
): CodingToolResult | undefined {
  if (isDraftToolRequest(request)) return projectDraftDelivery(request, value);
  if (request.action === "delivery" && request.intent === "commit") {
    const disposition = approvalDisposition(value);
    return isVerifiedCommitResult(value.verifiedCommit) && disposition !== false
      ? {
          status: "completed",
          evidence: [{ kind: "governed-delegate", code: value.verifiedCommit.status }],
          verifiedCommit: value.verifiedCommit,
          ...(disposition === undefined ? {} : { approvalDisposition: disposition }),
          ...commitBlockGuidance(value.verifiedCommit, hasShell),
        }
      : projected("failed");
  }
  return undefined;
}

// Coding Workbench Jira lab, 2026-10-30: a Local checkout on `main` had its commit blocked as
// `protected-branch` and the model, seeing only the code, looped on the pull request until the run
// timed out. Keiko never commits to a protected branch, but since the owner decision of 2026-10-31
// (#3907) the model can give the run a task branch itself: `keiko_git_branch` creates one at the
// current commit and switches the run to it, through Keiko's Git kernel. When that tool refuses
// too (a managed worktree, an existing name, ...), the operator report stays the fallback; the
// other policy blocks keep their bare codes.
const PROTECTED_BRANCH_COMMIT_GUIDANCE =
  "This run works directly on a protected branch (such as main or dev), and Keiko never commits there. Create a task branch with keiko_git_branch (a new name such as feature/short-description; your uncommitted changes carry over) (this also holds in a repository with no commit yet: the new branch takes the first commit and the protected branch stays unborn), then stage, verify and commit again on it. Do not retry this commit unchanged and do not propose a push or pull request yet. If keiko_git_branch refuses, report to the operator that the change is ready and that committing it needs a task branch, either a new worktree or a Local checkout of a feature branch.";

// AC3 lab T17 (round I, #3907): the staged candidate had no verification, the governed verifier could
// not run on the host and named the shell instead, and the model, seeing only `verification-missing`
// on every commit, restaged and re-proposed until the deadline. The refusal names the model's step.
const STAGED_VERIFICATION_REQUIRED =
  "No verification covers this commit candidate yet. Do not stage again and do not retry this commit unchanged. Verify the staged change first with keiko_verification";
const COMMIT_AFTER_VERIFICATION =
  "If verification cannot run, report the reason and leave the change staged. Once checks have run, report the result including failures and propose the commit again only as the accepted task and the current commit policy permit.";
const UNVERIFIED_COMMIT_WITHOUT_SHELL = `${STAGED_VERIFICATION_REQUIRED}. ${COMMIT_AFTER_VERIFICATION}`;
const UNVERIFIED_COMMIT_GUIDANCE = `${STAGED_VERIFICATION_REQUIRED} or, when it says to run the check in your shell, run the repository's own test command in your shell, where it counts for the staged change. ${SHELL_VERIFICATION_STATUS_RULE} ${COMMIT_AFTER_VERIFICATION}`;

// Lab T17 on OpenCode 2.4.1 (#4546): Git could not sign the commit and the model repeated it until
// the deadline. Nothing was committed and only the person can repair the signing setup.
const SIGNING_FAILED_COMMIT_GUIDANCE =
  "Git could not sign this commit, so nothing was committed. Keiko signs every commit with the person's own Git signing setup and never commits unsigned. Do not retry this commit and do not try to change the Git signing configuration. Report the actual verification result. Explain that committing requires a working Git signing setup (key, agent or signing program).";

const EARLIER_CHECK_FAILED_COMMIT_GUIDANCE =
  "A check failed on this staged change, or since the last code edit, and has not passed since; another check passing does not answer it. Run each check named in failedChecks again for this change: the same target, or for a shell command the same command line. If it fails, fix the cause, stage the change and verify it, then propose the commit again. Never report the change as verified while such a check is failing.";

function commitBlockGuidance(
  result: VerifiedCommitResult,
  hasShell: boolean,
): { readonly guidance?: string } {
  if (result.status === "blocked" && result.blockReason === "protected-branch")
    return { guidance: PROTECTED_BRANCH_COMMIT_GUIDANCE };
  if (result.status === "failed" && result.reason === "signing-failed")
    return { guidance: SIGNING_FAILED_COMMIT_GUIDANCE };
  if (result.status === "verification-failed" && result.reason === "earlier-check-failed")
    return { guidance: EARLIER_CHECK_FAILED_COMMIT_GUIDANCE };
  return result.status === "verification-failed" && result.reason === "verification-missing"
    ? { guidance: hasShell ? UNVERIFIED_COMMIT_GUIDANCE : UNVERIFIED_COMMIT_WITHOUT_SHELL }
    : {};
}

// A search's OWN outcome (`ok: false`, e.g. scope-denied/file-too-large/cancelled/timeout) is
// content-free by construction (CodingRepositoryFailureReason) and rides out on a "completed"
// governed-delegate outcome, exactly like a search hit — only a pre-invoke authority/backend
// refusal (no live workspace, revoked mid-request) produces the outer "failed" status above.
function projectSearch(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult | undefined {
  if (request.action !== "search") return undefined;
  const search = isCodingRepositoryResult(value.search)
    ? boundedCodingRepositoryResult(value.search)
    : undefined;
  return search === undefined
    ? projected("failed")
    : {
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: search.ok ? "completed" : search.reason }],
        search,
      };
}

function validatedToolchainNotice(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): {
  readonly windowsNotice?: string;
} {
  if (request.action !== "verification") return {};
  const windowsNotice = closedWindowsNotice(value.windowsNotice);
  return windowsNotice === undefined ? {} : { windowsNotice };
}

function projectGovernedFailure(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
  hasShell: boolean,
): CodingToolResult {
  const reasonCode = value.reasonCode;
  // The operator declined a server-raised ask (a Git stage, commit, push or pull-request proposal):
  // the same decision as a declined step, so the model reads why and goes on (ADR-0124 D6).
  if (reasonCode === GOVERNED_ASK_DECLINED_REASON_CODE) return humanDecisionToolResult("denied");
  if (reasonCode === GOVERNED_ASK_EXPIRED_REASON_CODE) return humanDecisionToolResult("expired");
  if (typeof reasonCode !== "string" || !forwardsReasonCode(request, reasonCode)) {
    return projected("failed");
  }
  const { windowsIssue, ...notRun } = verificationNotRunDetail(
    request,
    reasonCode,
    value,
    hasShell,
  );
  const result = {
    ...projected("failed", reasonCode, true),
    ...governedFailureCoaching(request, reasonCode, hasShell),
    ...notRun,
    ...validatedToolchainNotice(request, value),
    ...verificationPackageDetail(request, reasonCode, value.packageCandidates),
    ...verificationResourceLimitDetail(request, reasonCode, value.resourceLimit),
  };
  if (windowsIssue !== undefined) WINDOWS_STEP_EXPLANATIONS.set(result, windowsIssue);
  rememberReadCleanupPath(request, reasonCode, result, value.affectedRelativePath);
  const verificationFailure =
    request.action === "verification" && reasonCode === "VERIFICATION_FAILED"
      ? codingToolVerificationFailure(value.verificationFailure)
      : undefined;
  return verificationFailure === undefined
    ? result
    : {
        status: "failed",
        reasonCode,
        evidence: [{ kind: "governed-delegate", code: reasonCode }],
        verificationFailure,
        ...validatedToolchainNotice(request, value),
        ...(hasShell ? hostShellDependencyGuidance(verificationFailure) : {}),
      };
}

// #4522: what the model is told when Keiko could not install the dependencies its own shell needs.
// Fixed sentences keyed by the closed refusal reason, never derived from content; every other state
// or reason of that installation gets the general sentence. The governed verifier's installation for
// its own steps keeps its existing answer (ADR-0043 D17).
const HOST_SHELL_DEPENDENCY_GUIDANCE: Readonly<
  Partial<Record<VerificationDependencyRefusalReason, string>>
> = {
  "install-scripts-required":
    "Keiko did not install this project's dependencies: the project names an install script (preinstall, install or postinstall) or builds a native addon from binding.gyp, and Keiko's installation never runs one, so the installed dependencies would be incomplete. Nothing was verified. Do not retry keiko_verification unchanged and do not run the install script another way. Explain that the dependencies need their install scripts.",
  "package-manager-unsupported":
    "Keiko did not install this project's dependencies: they belong to Yarn or pnpm, and Keiko installs npm dependencies only. Nothing was verified. Do not retry keiko_verification unchanged and do not convert the project to npm. Explain that the dependencies need the project's own package manager.",
  "lockfile-mismatch":
    "Keiko did not install this project's dependencies: the lockfile no longer records what package.json declares, and Keiko installs only what the lockfile records. Nothing was verified. Do not retry keiko_verification unchanged and do not edit package.json or the lockfile only to make the installation pass. Tell the person to restore the matching declarations or update and review the lockfile, then run verification again.",
  // FU-1219-52.3: the tree belongs to the person and may be in use by the container that built it.
  "installed-platform-foreign":
    "Keiko ran no check: node_modules holds packages installed for another operating system than this computer's, for example by an install inside a container, so a check would fail for that reason and not because of the project. Nothing was verified. Do not retry keiko_verification unchanged, do not read a failure on a missing native package as a failure of the project, and do not remove or replace node_modules unasked. Explain that the dependencies must be installed again on this computer.",
  // #4491 Nexus lab: the general sentence told the model to stop, although a registry the person
  // configured for npm answers its shell through the repository credential relay (ADR-0184).
  "unapproved-source":
    "Keiko did not install this project's dependencies: Keiko's own installation reads only the one npm registry configured for this computer (npm's public registry when none is configured), and this project names another source, such as a second registry or a git or URL dependency. Nothing was verified yet. Do not retry keiko_verification unchanged. Keiko relays a registry the person configured for npm on this computer to your shell, so install the dependencies there with the project's own command (npm ci when a lockfile is present, otherwise npm install) and run the project's tests in your shell. If that installation fails too, do not work around it. Report the reason.",
};
const HOST_SHELL_DEPENDENCY_FALLBACK_GUIDANCE =
  "Keiko could not install this project's dependencies, so nothing was verified. The dependency summary names the state and, for a refusal, its reason. Do not retry keiko_verification unchanged. Report this blocker and its reason.";

function hostShellDependencyGuidance(failure: CodingToolVerificationFailure): {
  readonly guidance?: string;
} {
  const dependencies = failure.dependencies;
  if (
    dependencies?.consumer !== "host-shell" ||
    !VERIFICATION_DEPENDENCY_FAILURE_STATES.has(dependencies.state)
  ) {
    return {};
  }
  const reason = dependencies.refusalReason;
  const guidance =
    (reason === undefined ? undefined : HOST_SHELL_DEPENDENCY_GUIDANCE[reason]) ??
    HOST_SHELL_DEPENDENCY_FALLBACK_GUIDANCE;
  return {
    guidance: `${guidance} Report only edits confirmed by tool results and say which checks ran.`,
  };
}

function forwardsReasonCode(request: CodingToolActionRequest, reasonCode: string): boolean {
  return (
    GOVERNED_FAILURE_REASON_CODES.has(reasonCode) ||
    (isDraftToolRequest(request) && DELIVERY_FAILURE_REASON_CODES.has(reasonCode))
  );
}

// What the model is told about a governed refusal it can act on, by action and closed reasonCode.
// Verification: the runner refused for want of package-script trust (ADR-0147 D3) — only the
// operator can change that state, in the Coding Workbench header; the bare code left the model to
// retry the verifier or route around it (Coding Workbench run 8, 2026-09-10). Git: the two runtime
// Git service refusals that are the model's to repair (runtimeGitService.ts) — a stale proposal id
// and a thrown Git failure — which used to reach it as a revoked authority (run 13, 2026-09-10).
const REPOSITORY_REQUIRED_GUIDANCE =
  "This workspace is a plain folder, not a Git repository, so Git tools (status, diff, stage, commit, sync, push, pull request) are unavailable here. Keep working with file edits and verification, and report the result; do not try to initialize a repository or run Git another way.";

const VERIFICATION_LIMIT_GUIDANCE =
  "A verification step was ended because it reached a resource limit before it finished; the detail names the closed limit. This is not a failing test and nothing was verified. Do not retry the same verifier unchanged: for output-limit the command wrote an endless stream of output (a runaway loop, not an ordinary verbose test log), so find and stop what prints without end; for memory-limit narrow the check to the changed code.";

const GOVERNED_FAILURE_GUIDANCE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // A window past the read byte bound is cut to whole lines with nextStartLine, so a read refused as
  // too large has a first line that alone exceeds the bound (audit 2026-11-06, finding 6).
  read: {
    "workspace-read-too-large":
      "The first line of this window alone is larger than the read limit, so this file cannot be returned as text by this tool. Locate the part you need with keiko_repository_search (literal or regex mode) instead of retrying the same read, or report the file as unreadable.",
    "workspace-read-not-text":
      "This file is not readable text (binary or not valid UTF-8). Do not retry it; continue with other files or report it.",
    "workspace-read-not-found":
      "No such file in the allowed workspace. Check the path with keiko_workspace_discover before reading again.",
    "workspace-read-denied":
      "This path is outside what the run may read. Do not retry it or route around the denial.",
    "workspace-read-changed":
      "The project changed while this file was read, so nothing was returned. Read it again. If this keeps happening, wait for the command, test or build that writes in this folder to finish.",
    [WORKSPACE_READ_CLEANUP_PENDING]:
      "Keiko left the file unchanged while it checks a temporary file from an earlier edit. The Workbench shows its name. Ask the user to close any program using the file, then retry. If this comes back, ask them to save a copy of that file elsewhere and then delete it in its folder; moving it does not help.",
  },
  // #4130 lab: a refused discovery reached the model as a bare code, and it retried the same call.
  discover: {
    [WORKSPACE_DISCOVERY_REFUSAL_CODES.SCOPE_DENIED]:
      "This directory is outside what the run may read or is excluded, or the workspace root changed during the discovery. Do not retry it or route around the denial; discover in another directory of the workspace.",
    [WORKSPACE_DISCOVERY_REFUSAL_CODES.INVALID_REQUEST]:
      "These discovery arguments are invalid. Pass directory as an existing folder relative to the workspace root (empty for the root, never an absolute path or ..), query as a non-empty glob or keywords, and maxResults as a whole number within the limit. Fix the arguments instead of retrying the same call.",
    [WORKSPACE_DISCOVERY_REFUSAL_CODES.TIMEOUT]:
      "This discovery ran out of time before it finished. Narrow it with a directory or a more specific query instead of retrying the same call.",
  },
  verification: {
    // ADR-0124 D6: the person approved the command lines the card showed; the project planned
    // something else when the call ran, so nothing ran.
    "checkout-busy":
      "A commit is in progress in this checkout. Wait for it to finish, then retry verification.",
    "verification-plan-changed":
      "The project changed after the person approved this verification, so the commands it would run are no longer the ones they saw, and nothing ran. Call the same verifier again so the person can approve the current commands; do not work around it or run the check another way.",
    WORKSPACE_TRUST_REQUIRED:
      "Package scripts in this workspace may not run yet: either the repository's scripts were never allowed, or this run changed package.json and the operator has to allow the rewritten scripts. The check that needs approval has not started. Only the operator can allow them, in the Coding Workbench header. Report this blocker, do not retry verification until it has been allowed, and never run the scripts another way.",
    // F74 (Coding Workbench run 24): a verifier with nothing to run answered a bare code, and the
    // model picked another verifier at once without knowing why. A run cancelled after a passing
    // step still checked something, so the guidance claims no more than the named steps (PR #3452).
    // A Python repository read "add the script" as an order and gained a package.json the task
    // forbade (AC3 lab T19, #3907); the shell command is the verification that already counts.
    VERIFICATION_NOT_RUN: `Not every verification step ran; where the detail names a step, it says why. A missing script means package.json defines no script for that verifier, or the repository has no package.json at all: choose a verifier the repository defines, or run the repository's own command for that check in your shell (for example python3 -m unittest or pytest), where its result counts as that verification. Never add a package.json or a script only to satisfy this verifier. A step to run in your own shell cannot run in the isolated verifier on this host: run the repository's own command for that check (its package script, or the tool itself) in your shell, where its result counts as that verification. ${SHELL_VERIFICATION_STATUS_RULE} Dependencies that did not install, a policy denial or a cancellation are blockers to report. Do not retry the same verifier unchanged.`,
    // This profile has no shell. Even a verified step supervisor can be refused at launch.
    // The result alone cannot identify the host policy or establish that a runner is missing.
    VERIFICATION_ISOLATION_UNAVAILABLE:
      "A protected runner was unavailable or could not start. Do not retry verification, switch verifiers or look for another way to run the command. Tell the person which checks did not run and which changes remain unverified. They can verify again when an approved runner such as Docker, Podman or the Windows step supervisor is available.",
    // #4271 lab (T39): a verifier with no step for the package it resolved answered a bare code,
    // and the model gave up instead of running the build tool the repository already uses.
    // A step that ran into a limit settled neither red nor green: its result says what to do next.
    // The runaway ceiling is the only output bound, so a verbose but healthy suite never lands here.
    VERIFICATION_RESOURCE_EXCEEDED:
      VERIFICATION_LIMIT_GUIDANCE +
      " Where you have a shell of your own, the repository's own command run there counts as the verification.",
    VERIFICATION_TIMED_OUT:
      "A verification step ran out of its wall-time limit before it finished; the detail names the closed limit. This is not a failing test and nothing was verified. Do not retry the same verifier unchanged: narrow the check to the changed code (the targeted-test verifier), or look for a test that hangs.",
    NO_RUNNABLE_STEPS: `This verifier has nothing to run for that package. Where the detail names several packages, pass one as packageDir. Otherwise run the repository's own test command for the changed code in your shell (for example mvn test, ./gradlew test, npm test or pytest), where its result counts as that verification. ${SHELL_VERIFICATION_STATUS_RULE} Never add a script or build file only to satisfy this verifier, and do not retry the same verifier unchanged.`,
  },
  // Push and pull request proposals (CodingRuntimeDeliveryResult, contracts). Each names the true
  // cause and the one next step that is the model's to take; none suggests another remote or URL.
  delivery: {
    "authority-denied":
      "The run's authority no longer covers this delivery step, or the approval it needed is gone. Report this blocker; do not retry or route around it.",
    "issue-unavailable":
      "The issue this run is bound to could not be read, so the delivery cannot be checked against it. Report this blocker.",
    "verified-commit-required":
      "There is no verified commit of this run to deliver yet. Commit the verified change with the commit tool first, then propose the push again.",
    "proposal-unavailable":
      "This delivery proposal is no longer valid: it expired, was replaced, or was already redeemed. Propose it again and redeem the new id promptly.",
    "operation-in-flight":
      "Another delivery step of this run is still running. Wait for it to settle, then retry once.",
    "payload-invalid": "The delivery request was malformed. Correct the request and send it again.",
    "provider-unavailable":
      "The remote could not be reached or refused the request. Retry once; if it fails again, report the blocker instead of working around it.",
    "repository-required":
      "This run has no verified Git repository context to deliver from; a plain folder that is not a Git repository has none. This is not a remote or network problem: keep editing and verifying, report the result, and do not initialize a repository or run Git another way.",
    "remote-required":
      "This repository has no 'origin' remote, so there is nowhere to push. Report this blocker to the operator; do not add a remote or push to any other URL.",
    "github-origin-required":
      "A draft pull request can only be opened where this repository's 'origin' is on github.com or on a GitHub server connected in Knowledge Pods whose Pod holds it, and when this run started it was not. The branch push is this run's complete delivery: when the push succeeded, report the pushed branch name, and do not retry the pull request in this run. Where the server has been connected since, a new task can open one. This is not about an issue: no issue is needed for a pull request.",
    "github-connection-required":
      "Keiko has no usable GitHub connection for this repository right now: exactly one current connection must hold it in a GitHub Pod. Report this blocker: the person can check that in Knowledge Pods. Do not retry before that, and do not push to any other remote or URL.",
    "issue-binding-required":
      "Observing a delivered pull request's CI needs a run that is bound to an issue, and this run has none. The pull request itself is delivered: report it and do not retry the observation.",
    "task-branch-required":
      "This run stands on the branch its pull request would merge into, so the pull request would have nothing to compare. Do not retry it unchanged. While the change is not pushed, create a task branch with keiko_git_branch (it starts at the current commit), push that branch and propose the pull request again. When the change is already pushed to this branch, report that the push delivered it there and that a pull request needs the work on a branch of its own.",
    "sending-switched-off":
      "The administrator has switched off pushing and new pull requests in Keiko. Do not retry and do not push another way. The committed work stays in this checkout: report that and that the administrator can allow it again.",
  },
  git: {
    "repository-required": REPOSITORY_REQUIRED_GUIDANCE,
    "git-proposal-unknown":
      "This proposal id cannot be redeemed: it was never proposed in this run, was already redeemed, or has expired. Propose the change again with the proposing tool and redeem the new id promptly.",
    "git-execution-failed":
      "Git could not complete this operation. Read keiko_git_status, then retry once against the current state; if it fails again, report the blocker instead of working around it.",
  },
};

const VERIFICATION_WITHOUT_SHELL: Readonly<Record<string, string>> = {
  VERIFICATION_RESOURCE_EXCEEDED: VERIFICATION_LIMIT_GUIDANCE,
  VERIFICATION_NOT_RUN:
    "Not every verification step ran. Report skipped checks and their reasons. For a missing script, choose a verifier the project defines. Never add a package.json or a script only to satisfy this verifier. Do not retry the same verifier unchanged or work around a denial.",
  NO_RUNNABLE_STEPS:
    "This verifier has nothing to run for that package. Where the detail names several packages, pass one as packageDir. Otherwise report what could not be checked. Never add a script or build file only to satisfy this verifier. Do not retry the same verifier unchanged.",
};

function governedFailureCoaching(
  request: CodingToolActionRequest,
  reasonCode: string,
  hasShell = false,
): { readonly guidance?: string } {
  const withoutShell =
    request.action === "verification" && !hasShell
      ? VERIFICATION_WITHOUT_SHELL[reasonCode]
      : undefined;
  const guidance = withoutShell ?? GOVERNED_FAILURE_GUIDANCE[request.action]?.[reasonCode];
  return guidance === undefined ? {} : { guidance };
}

// The steps of a verification that never executed, in closed words (F74). The port builds them from
// its own report; they are still checked here, like every value the facade forwards to the model.
const NOT_RUN_WORDS: Readonly<Record<VerificationNotRunReason, string>> = {
  "script-missing": "no such script in package.json",
  "dependencies-unavailable": "dependencies did not install",
  "native-shell-required":
    "the isolated verifier cannot install dependencies for this host; run this check in your own shell",
  "isolation-unavailable": "the verifier could not run this check in a protected environment",
  denied: "denied by policy",
  cancelled: "cancelled",
  skipped: "skipped",
};

function isNotRunStep(
  value: unknown,
): value is { kind: string; reason: VerificationNotRunReason; windowsIssue?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    "reason" in value &&
    isVerificationKind(value.kind) &&
    typeof value.reason === "string" &&
    Object.hasOwn(NOT_RUN_WORDS, value.reason)
  );
}

function verificationNotRunDetail(
  request: CodingToolActionRequest,
  reasonCode: string,
  { notRun, shellDependencies }: Record<string, unknown>,
  hasShell: boolean,
): { readonly detail?: string; readonly windowsIssue?: string } {
  if (
    request.action !== "verification" ||
    (reasonCode !== "VERIFICATION_NOT_RUN" && reasonCode !== "VERIFICATION_ISOLATION_UNAVAILABLE")
  ) {
    return {};
  }
  const steps = Array.isArray(notRun) ? notRun.filter(isNotRunStep).slice(0, 5) : [];
  if (steps.length === 0) return {};
  const shell = hasShell && reasonCode === "VERIFICATION_NOT_RUN";
  let windowsIssue: string | undefined;
  const named = steps.map((step) => {
    const issue =
      step.reason === "denied" || step.reason === "isolation-unavailable"
        ? closedWindowsStepIssue(step.windowsIssue)
        : undefined;
    windowsIssue ??= issue;
    return step.kind + " (" + (issue ?? notRunWords(step.reason, shell)) + ")";
  });
  const installed =
    shell && shellDependencies === "installed" ? ` ${SHELL_DEPENDENCIES_INSTALLED}` : "";
  return {
    ...(windowsIssue === undefined ? {} : { windowsIssue }),
    detail: `These verification steps did not run: ${named.join(", ")}.${installed}`,
  };
}

// #4522, #4530: Keiko's installation for the run's own shell succeeded in this call. The shell's
// earlier check failed for want of those dependencies, and a real model that was not told replaced
// a dependency with its own code instead of running the check again. One fixed sentence, only for a
// run with a shell (VERIFICATION_NOT_RUN); its value is the closed word the port forwards.
const SHELL_DEPENDENCIES_INSTALLED =
  "Keiko has now installed this project's npm dependencies for your shell, without install scripts: run the project's check in your shell again, where its result counts as the verification. Do not replace, remove or reimplement a dependency to make the check pass.";

// A run with a shell can carry this check under its own command policy.
const ISOLATION_UNAVAILABLE_WITH_SHELL = `${NOT_RUN_WORDS["isolation-unavailable"]}, so run this check in your own shell`;

function notRunWords(reason: VerificationNotRunReason, shell: boolean): string {
  if (!shell && reason === "native-shell-required") {
    return "the verifier cannot prepare this check and the required shell is unavailable";
  }
  return shell && reason === "isolation-unavailable"
    ? ISOLATION_UNAVAILABLE_WITH_SHELL
    : NOT_RUN_WORDS[reason];
}

const RESOURCE_LIMIT_WORDS: ReadonlySet<string> = new Set(VERIFICATION_RESOURCE_LIMIT_WORDS);

// The closed word for the limit a step reached. Anything outside the vocabulary is withheld, like
// every value the facade forwards to the model.
function verificationResourceLimitDetail(
  request: CodingToolActionRequest,
  reasonCode: string,
  resourceLimit: unknown,
): { readonly detail?: string } {
  if (
    request.action !== "verification" ||
    (reasonCode !== "VERIFICATION_RESOURCE_EXCEEDED" && reasonCode !== "VERIFICATION_TIMED_OUT") ||
    typeof resourceLimit !== "string" ||
    !RESOURCE_LIMIT_WORDS.has(resourceLimit)
  ) {
    return {};
  }
  return { detail: `Limit reached: ${resourceLimit}.` };
}

// A workspace with several packages: the runner names the workspace-relative folders so the model can
// pass one as `packageDir`. Each is a bounded path the tool schema would accept itself; anything else
// is withheld, like every value the facade forwards to the model.
const PACKAGE_CANDIDATE_LIMIT = 10;

function verificationPackageDetail(
  request: CodingToolActionRequest,
  reasonCode: string,
  candidates: unknown,
): { readonly detail?: string } {
  if (request.action !== "verification" || reasonCode !== "NO_RUNNABLE_STEPS") return {};
  const folders = (Array.isArray(candidates) ? (candidates as readonly unknown[]) : [])
    .filter(
      (entry): entry is string =>
        typeof entry === "string" && isContainedAgentPath(entry) && !isDenied(entry),
    )
    .slice(0, PACKAGE_CANDIDATE_LIMIT);
  return folders.length === 0
    ? {}
    : { detail: `Several packages were found. Pass one as packageDir: ${folders.join(", ")}.` };
}

// A stage proposal the runtime Git service blocks at admission is a complete Git result, not a
// failure, and its closed reason alone left the model guessing (run 13, 2026-09-10). Each admission
// reason carries the one recovery the model can perform itself; the policy and preflight blocks
// keep their own findings and need none.
const STAGE_BLOCKED_GUIDANCE: Readonly<Record<string, string>> = {
  "selection-unreviewed":
    'At least one requested path names no pending change Git lists for this worktree: a file that is unchanged, absent or in conflict, a directory with no pending change below it, or a selection hidden behind a truncated change list or larger than 10,000 files. A directory selects every pending change below it ("." the whole workspace). Read keiko_git_status and request changed files, or a directory that holds changes.',
  "buffers-dirty":
    "An editor session holds unsaved changes in this workspace, so the bytes to stage are not settled. Report the blocker; only the operator can save or discard them.",
  "proposal-limit":
    "Too many stage proposals are open. Redeem the ones you need with keiko_git_execute or let them expire before proposing again.",
  // #4068, #4491: a refused staging names its closed cause (`STAGE_CAUSE_GUIDANCE`); this text only
  // covers a refusal that carries none (an older record). It never asks the model to run
  // `git config`: the sandbox refuses it and the setting is the operator's.
  "unsupported-transformation":
    "Git would change these files' bytes while staging them, and the stored form would not check out as the bytes Keiko verified. Do not retry with the same bytes. If a file you wrote mixes CRLF and LF line breaks, rewrite it with the line breaks the file already uses and propose again; otherwise report to the operator that this repository's Git configuration or attribute rules must change before Keiko can stage here.",
};

// The closed cause of an `unsupported-transformation` stage refusal (#4491), each with the one step
// that fits it. A setting or an attribute rule is the operator's to change; Keiko's sandbox refuses
// `git config`, so a model is never told to run it. No path or value is echoed.
const STAGE_CAUSE_GUIDANCE: Readonly<Record<CodingRuntimeGitStageCause, string>> = {
  "config-unsupported":
    "Keiko could not read this repository's line-ending configuration, or it holds a value verified staging does not admit (core.safecrlf is not false, an unknown core.autocrlf value, or the read itself failed). Other bytes will not help. Report it to the operator: only they can change that Git setting, and you cannot change it from here.",
  "filter-driver":
    "A configured Git filter driver (filter.<name>.clean, smudge or process) cannot be neutralised for staging. Other bytes will not help. Report it to the operator: the driver configuration is theirs to change.",
  "attribute-filter":
    "A Git attribute rule applies a filter to at least one requested file. The rule may come from .gitattributes, .git/info/attributes or a global attributes file, and may match only some files, such as one extension. Stage the files the rule does not match, and report to the operator that the rule must change before the others can be staged.",
  "attribute-encoding":
    "A Git attribute rule applies a working-tree-encoding to at least one requested file. The rule may come from .gitattributes, .git/info/attributes or a global attributes file, and may match only some files. Stage the other files, and report to the operator that the rule must change before these can be staged.",
  "attribute-ident":
    "A Git attribute rule applies ident expansion to at least one requested file. The rule may come from .gitattributes, .git/info/attributes or a global attributes file, and may match only some files. Stage the other files, and report to the operator that the rule must change before these can be staged.",
  "attribute-line-ending":
    "A Git attribute rule sets a line-ending conversion (crlf, or a text or eol value Keiko does not admit) for at least one requested file. The rule may come from .gitattributes, .git/info/attributes or a global attributes file, and may match only some files, such as one extension. Stage the other files, and report to the operator that the rule must change before these can be staged.",
  "attribute-unreadable":
    "Git could not report the attribute rules for the requested files, so staging cannot be verified. Propose again once; if it repeats, report it to the operator.",
  "content-conversion":
    "At least one requested file would not round-trip under the effective line-ending mode: it mixes CRLF and LF line breaks, or its line breaks differ from what Git would store. Rewrite the file with the line breaks it already uses (CRLF in a CRLF file, LF in an LF file) and propose again.",
};

// An unstage proposal is refused for its own reasons (#3902 AC2).
const UNSTAGE_BLOCKED_GUIDANCE: Readonly<Record<string, string>> = {
  "selection-unreviewed":
    'At least one requested path names no staged change Git lists for this worktree: a file that is unstaged only, unchanged, absent or in conflict, a directory with no staged change below it, or a selection hidden behind a truncated change list or larger than 10,000 files. A directory selects every staged change below it ("." the whole workspace). Read keiko_git_status and request staged files, or a directory that holds staged changes.',
  "proposal-limit":
    "Too many stage and unstage proposals are open. Redeem the ones you need with keiko_git_execute or let them expire before proposing again.",
  "unsupported-transformation":
    "A file below a requested directory cannot be read as a regular file (a submodule, a file without read permission, or a directory where a file was). Unstage the other files by exact path, or request directories that do not hold it, and report the blocker.",
};

// A task branch Keiko refused, with the one step that is the model's to take (#3907).
const BRANCH_BLOCKED_GUIDANCE: Readonly<Record<string, string>> = {
  "invalid-name":
    "That is not a branch name Keiko will create. Use a short name of letters, digits, '-', '_', '.' and '/', such as feature/short-description, without spaces or '..', and not starting with '-'.",
  "protected-name":
    "Keiko never creates or commits on a protected branch such as main or dev. Choose a new task branch name such as feature/short-description.",
  "branch-exists":
    "A branch with that name already exists at a different commit (or is the current branch). Choose a new name; Keiko never moves, resets or deletes an existing branch.",
  "not-on-base":
    "This run already works on its own task branch, so no further branch is created. Continue on it: stage, verify and commit there.",
  "not-local-checkout":
    "Keiko creates a task branch only in a Local checkout that stands on its base branch. This run's workspace is not one, so keep working here and report the result to the operator.",
  "executable-filters":
    "This checkout has executable Git filters, so Keiko will not switch its branch. Report to the operator that a task branch must be created outside Keiko.",
  "authority-denied":
    "The run's authority no longer covers this step. Report this blocker; do not retry or route around it.",
  "policy-block":
    "The repository's Git policy does not allow this branch to be created. Report this blocker to the operator.",
  "preflight-block":
    "Git or Keiko reports a condition that blocks the branch, for example a merge in progress or another Workbench's run in this shared checkout. Read keiko_git_status, resolve nothing yourself, and report the blocker.",
};

function branchGuidance(result: CodingRuntimeGitResult): { readonly guidance?: string } {
  if (result.kind !== "branch") return {};
  const guidance = result.status === "blocked" ? BRANCH_BLOCKED_GUIDANCE[result.reason] : undefined;
  return guidance === undefined ? {} : { guidance };
}

// The status answer lists at most 50 changed files (a context-window bound); a longer list says how
// to proceed, since a model that cannot read every path must not loop on shell output (U-28).
const STATUS_TRUNCATED_GUIDANCE =
  'This list shows only the first 50 changed files of a longer one. Staging a directory stages every change below it: pass a directory such as "src", or "." for every change in the workspace, to keiko_git_stage instead of listing each file.';

function stageGuidance(result: CodingRuntimeGitResult): { readonly guidance?: string } {
  if (result.kind === "status" && result.truncated) return { guidance: STATUS_TRUNCATED_GUIDANCE };
  const guidance =
    (result.kind === "stage" || result.kind === "unstage") && result.status === "blocked"
      ? blockedGuidance(result)
      : undefined;
  return guidance === undefined ? {} : { guidance };
}

// A closed cause names the one step that fits it; without one the refusal reason's text applies.
function blockedGuidance(
  result: Extract<CodingRuntimeGitResult, { readonly kind: "stage" | "unstage" }>,
): string | undefined {
  if (result.kind === "stage" && result.cause !== undefined)
    return STAGE_CAUSE_GUIDANCE[result.cause];
  const table = result.kind === "unstage" ? UNSTAGE_BLOCKED_GUIDANCE : STAGE_BLOCKED_GUIDANCE;
  return table[result.reason];
}

const VERIFICATION_FAILURE_KEYS: ReadonlySet<string> = new Set([
  "summary",
  "locations",
  "truncated",
  "excerpt",
  "dependencies",
]);

function codingToolVerificationFailure(value: unknown): CodingToolVerificationFailure | undefined {
  if (!isRecord(value) || !Object.keys(value).every((key) => VERIFICATION_FAILURE_KEYS.has(key))) {
    return undefined;
  }
  if (
    !validVerificationFailureHeader(value) ||
    !validVerificationFailureLocations(value.locations) ||
    !validVerificationFailureExcerpt(value.excerpt) ||
    (value.dependencies !== undefined && !isVerificationDependencySummary(value.dependencies))
  ) {
    return undefined;
  }
  return {
    summary: value.summary,
    locations: value.locations,
    truncated: value.truncated,
    ...(value.excerpt === undefined ? {} : { excerpt: value.excerpt }),
    ...(value.dependencies === undefined ? {} : { dependencies: value.dependencies }),
  };
}

// The orchestrator's redacted output tail (ADR-0126 D3): bounded by the same cap it was cut to.
function validVerificationFailureExcerpt(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= VERIFICATION_OUTPUT_EXCERPT_MAX_CHARS + 1)
  );
}

function validVerificationFailureHeader(
  value: Record<string, unknown>,
): value is Record<string, unknown> & { readonly summary: string; readonly truncated: boolean } {
  if (typeof value.summary !== "string") return false;
  return (
    value.summary.length > 0 &&
    value.summary.length <= CODING_TOOL_VERIFICATION_SUMMARY_MAX_CHARS &&
    summaryNamesItsSubject(value.summary, value.dependencies) &&
    typeof value.truncated === "boolean"
  );
}

// A step failure carries the step's closed summary and no dependency summary; a failed dependency
// bootstrap carries its own closed summary for exactly the state its dependency summary reports.
// Before this, every bootstrap failure failed the step pattern and the facade dropped the whole
// failure (reason, excerpt and dependency summary) before it reached the model (#3452).
function summaryNamesItsSubject(summary: string, dependencies: unknown): boolean {
  if (dependencies === undefined) return VERIFICATION_FAILURE_SUMMARY.test(summary);
  return (
    isVerificationDependencySummary(dependencies) &&
    VERIFICATION_DEPENDENCY_FAILURE_STATES.has(dependencies.state) &&
    summary === dependencyBootstrapFailureSummary(dependencies.state)
  );
}

function validVerificationFailureLocations(
  value: unknown,
): value is readonly VerificationFailureLocation[] {
  if (
    !Array.isArray(value) ||
    value.length > CODING_TOOL_VERIFICATION_FAILURE_MAX_LOCATIONS ||
    Object.keys(value).length !== value.length
  ) {
    return false;
  }
  return value.every(isVerificationFailureLocation);
}

// What the model is told to do next for the refusals it can act on. Fixed sentences keyed by the
// closed reason code -- never derived from content. Before this the model received the bare code
// and, in the probe rehearsal of 2026-09-08, resent the same rejected patch six times and then
// ended its run without delivering (#3390).
// #3873: the model sees one edit form, exact replacements plus deletions and renames, so these
// sentences name that form and never a patch the schema does not offer.
interface EditAdvice {
  readonly origin: CodingSafeActivityToolFailureOrigin;
  readonly guidance: string;
}

const EDIT_FAILURE_ADVICE: Readonly<Record<CodingSafeActivityEditRefusalReason, EditAdvice>> = {
  DIRTY: {
    origin: "keiko-refused",
    guidance: "The file has unsaved changes. Ask the user to save it, then read the file again.",
  },
  VERSION_MISMATCH: {
    origin: "keiko-refused",
    guidance: "The file changed. Read the current version before proposing a new edit.",
  },
  CONTENT_HASH_MISMATCH: {
    origin: "keiko-refused",
    guidance:
      "The file changed after the read that produced expectedContentHash; an earlier successful edit of yours changes it too. Re-read the file with keiko_workspace_read, copy its current text and digest, and submit a fresh edit. Do not resend the same edit.",
  },
  NO_ACTIVE_SESSION: { origin: "keiko-refused", guidance: NO_ACTIVE_SESSION_MESSAGE },
  NO_ACTIVE_BRIDGE: {
    origin: "keiko-refused",
    guidance: "The Workbench disconnected. Ask the user to reopen this task and keep it open.",
  },
  OUT_OF_SCOPE: {
    origin: "keiko-refused",
    guidance:
      "The path is outside the workspace or protected by policy. This is a decision, not a transient error; do not retry it.",
  },
  POLICY_DENIED: {
    origin: "keiko-refused",
    guidance: "Policy blocks this edit. Stop editing and report the restriction.",
  },
  APPROVAL_REQUIRED: {
    origin: "keiko-refused",
    guidance: "This edit requires approval. Ask the user to review a fresh proposal.",
  },
  QUEUE_FULL: {
    origin: "keiko-refused",
    guidance:
      "The review queue is full. Wait for pending reviews to finish before proposing changes.",
  },
  LIMIT_EXCEEDED: {
    origin: "keiko-refused",
    guidance:
      "The edit is larger than the run or one changeset allows. Narrow replaceAll, split the call into smaller changesets, or finish with the changes already applied; do not resend it unchanged.",
  },
  DUPLICATE_ACTION: {
    origin: "keiko-refused",
    guidance: "The edit was already requested. Check the original result before continuing.",
  },
  MUTATION_IN_FLIGHT: {
    origin: "keiko-refused",
    guidance: "An earlier edit is still pending. Wait for the result, then read the files again.",
  },
  REDIRECT_BLOCKED: {
    origin: "keiko-refused",
    guidance: "Keiko blocked a redirect from the editor. Check the files before continuing.",
  },
  WORKSPACE_ACCESS_LOST: {
    origin: "keiko-refused",
    guidance: "Workspace access was lost. Ask the user to reconnect the folder.",
  },
  FILE_NOT_UTF8: {
    origin: "keiko-refused",
    guidance: "The file is not UTF-8 text. Leave it unchanged and tell the user.",
  },
  "ci-observation-required": {
    origin: "keiko-refused",
    guidance: "Check the latest CI result before proposing another edit.",
  },
  INVALID_EDITS: {
    origin: "invalid-arguments",
    guidance:
      "The edit does not apply to the file as it is now: an oldString is missing or not unique, or a path is named twice, addressed after being renamed away, or missing from files or selectedFiles. Re-read the file, copy its exact current text into oldString, and submit one fresh call that declares every path it touches.",
  },
  PRECONDITION_REQUIRED: {
    origin: "invalid-arguments",
    guidance:
      "Read the file with keiko_workspace_read first and bind the edit to the digest that read returns.",
  },
  DECOMPOSE_PER_ROOT: {
    origin: "invalid-arguments",
    guidance: "The edit spans multiple workspace roots. Propose a separate edit for each root.",
  },
  UNSUPPORTED_OPERATION: {
    origin: "invalid-arguments",
    guidance: "The editor cannot perform this change. Leave the file unchanged and tell the user.",
  },
  PROVIDER_UNAVAILABLE: {
    origin: "tool-error",
    guidance:
      "The editor service is unavailable. Check the files and ask the user to reopen this task.",
  },
  RESPONSE_TOO_LARGE: {
    origin: "tool-error",
    guidance: "The editor response was too large. Check the files before continuing.",
  },
  TRANSPORT_FAILURE: {
    origin: "tool-error",
    guidance: "The connection to the editor failed. Check the files before continuing.",
  },
  EDIT_SESSION_LOOKUP_FAILED: {
    origin: "tool-error",
    guidance:
      "Keiko could not check the editor session. No edit was submitted. Ask the user to reopen this task.",
  },
  EDIT_TRANSPORT_ERROR: {
    origin: "tool-error",
    guidance: "Keiko could not reach the editor. Check the files before continuing.",
  },
  EDIT_PREPARE_FAILED: {
    origin: "tool-error",
    guidance:
      "The edit could not be prepared. Read the files again and check the proposed changes.",
  },
  EDIT_MUTATION_FAILED: {
    origin: "tool-error",
    guidance: "The edit failed. Check the files before continuing.",
  },
  EDIT_ROLLBACK_INCOMPLETE: {
    origin: "tool-error",
    guidance:
      "Some files could not be restored. Stop editing and ask the user to review the workspace.",
  },
  TIMED_OUT: {
    origin: "timed-out",
    guidance: "The editor did not respond in time. Check the files before continuing.",
  },
  CANCELLED: {
    origin: "cancelled",
    guidance: "The edit was cancelled. Check the files before continuing.",
  },
  EDIT_IDENTITY_MISMATCH: {
    origin: "keiko-refused",
    guidance:
      "The session, run or action did not match this edit. Stop editing and ask the user to reopen the task.",
  },
  EDIT_LEASE_REFUSED: {
    origin: "keiko-refused",
    guidance:
      "The edit had no current write permission. Ask the user to check access before continuing.",
  },
  EDIT_WORKSPACE_UNAVAILABLE: {
    origin: "keiko-refused",
    guidance: "The workspace folder is unavailable. Ask the user to reconnect the folder.",
  },
  EDIT_OUTSIDE_WORKSPACE: {
    origin: "keiko-refused",
    guidance: "The edit targets a path outside the workspace. Leave it unchanged.",
  },
  EDIT_REVIEW_REQUIRED: {
    origin: "keiko-refused",
    guidance: "This change needs approval and was not queued. Submit a fresh proposal for review.",
  },
  EDIT_WRITE_BUSY: {
    origin: "keiko-refused",
    guidance:
      "A native write is in progress. Wait for it to finish and read the files again before editing.",
  },
  EDIT_VALIDATION_FAILED: {
    origin: "keiko-refused",
    guidance:
      "The final check rejected the edit. Review the current files and requirements before proposing another change.",
  },
  EDIT_WRITE_NOT_APPLIED: {
    origin: "tool-error",
    guidance:
      "Keiko changed no files. Ask the user to check folder access and whether another app has a file open. Read the files again before editing.",
  },
  EDIT_LEASE_ROLLED_BACK: {
    origin: "keiko-refused",
    guidance: "Write permission ended. Keiko restored the files. Ask the user to check access.",
  },
  EDIT_CANCELLED_ROLLED_BACK: {
    origin: "cancelled",
    guidance: "The edit was cancelled. Keiko restored the files. Wait for the user to continue.",
  },
  EDIT_WRITE_ROLLED_BACK: {
    origin: "tool-error",
    guidance:
      "The write failed and was rolled back. Read the current files before proposing another change.",
  },
  EDIT_COMMIT_FAILED: {
    origin: "tool-error",
    guidance:
      "The file changes could not be committed atomically. Check the files before making another edit.",
  },
  EDIT_RESULT_UNAVAILABLE: {
    origin: "tool-error",
    guidance:
      "The edit result is unknown. Check the files before continuing. Do not repeat the edit.",
  },
  EDIT_REVIEW_FAILED: {
    origin: "tool-error",
    guidance:
      "The queued review failed without a clear result. Ask the user to check the review and the files before continuing.",
  },
};

const EDIT_PREPARE_ADVICE: Readonly<Record<EditPrepareCause, EditAdvice>> = {
  "workspace-access-lost": {
    origin: "keiko-refused",
    guidance: "Workspace access was lost. Ask the user to reconnect the folder.",
  },
  cancelled: {
    origin: "cancelled",
    guidance: "Edit preparation was cancelled. Leave the files unchanged.",
  },
  "guard-denied": {
    origin: "keiko-refused",
    guidance: "The run no longer has permission to edit. Stop editing and report the restriction.",
  },
  "changeset-invalid": {
    origin: "invalid-arguments",
    guidance:
      "The proposed changes are invalid. Check the edit format and file list before submitting a corrected change.",
  },
  "binding-unavailable": {
    origin: "keiko-refused",
    guidance:
      "Keiko could not verify the edit belongs to this run and workspace. Stop editing and ask the user to reopen the task.",
  },
  "editor-context-unavailable": {
    origin: "keiko-refused",
    guidance:
      "Keiko could not verify the edit belongs to this run and workspace. Stop editing and ask the user to reopen the task.",
  },
  "lease-unavailable": {
    origin: "keiko-refused",
    guidance:
      "Keiko could not obtain write permission for this edit. Wait for the user to check access.",
  },
  "replacement-read-failed": {
    origin: "tool-error",
    guidance:
      "The file could not be read before the edit. Leave it unchanged and report the failed read.",
  },
};

const EDIT_READ_ADVICE: Readonly<Record<EditReadReason, EditAdvice>> = {
  "unsupported-platform": {
    origin: "keiko-refused",
    guidance:
      "The file reader does not support this platform. Leave it unchanged and report the failed read.",
  },
  "workspace-unavailable": {
    origin: "keiko-refused",
    guidance:
      "The workspace was unavailable for reading. Leave it unchanged and report the failed read.",
  },
  "artifact-unverified": {
    origin: "keiko-refused",
    guidance:
      "Keiko could not verify the file reader. Leave it unchanged and report the failed read.",
  },
  busy: {
    origin: "keiko-refused",
    guidance: "The file reader was busy. Leave it unchanged and report the failed read.",
  },
  cancelled: { origin: "cancelled", guidance: "The file read was cancelled. Leave it unchanged." },
  timeout: {
    origin: "timed-out",
    guidance: "The file read timed out. Leave it unchanged and report the failed read.",
  },
  "process-failed": {
    origin: "tool-error",
    guidance:
      "The file reader stopped unexpectedly. Leave it unchanged and report the failed read.",
  },
  "protocol-invalid": {
    origin: "tool-error",
    guidance:
      "The file reader returned an invalid response. Leave it unchanged and report the failed read.",
  },
  denied: {
    origin: "keiko-refused",
    guidance: "Read access to the file was denied. Leave it unchanged and report the failed read.",
  },
  "not-found": {
    origin: "tool-error",
    guidance: "The file could not be found. Leave it unchanged and report the failed read.",
  },
  "not-text": {
    origin: "keiko-refused",
    guidance: "The file is not UTF-8 text. Leave it unchanged and report the failed read.",
  },
  "too-large": {
    origin: "keiko-refused",
    guidance: "The file exceeds the read limit. Leave it unchanged and report the failed read.",
  },
  unstable: {
    origin: "keiko-refused",
    guidance:
      "The project changed while the file was read. Leave it unchanged, read it again, then retry the edit.",
  },
  exception: {
    origin: "tool-error",
    guidance: "An error interrupted the file read. Leave it unchanged and report the failed read.",
  },
  "postflight-refused": {
    origin: "keiko-refused",
    guidance:
      "The file failed the check after reading. Leave it unchanged and report the failed read.",
  },
  "preflight-refused": {
    origin: "keiko-refused",
    guidance:
      "The file failed the check before reading. Leave it unchanged and report the failed read.",
  },
  "response-too-large": {
    origin: "tool-error",
    guidance:
      "The file reader returned too much data. Leave it unchanged and report the failed read.",
  },
};

function editAdvice(
  code: CodingSafeActivityEditRefusalReason,
  cause: EditRefusalCause | undefined,
): EditAdvice {
  if (cause === undefined) return EDIT_FAILURE_ADVICE[code];
  if (cause.fileDirectoryTransition === true)
    return { origin: "keiko-refused", guidance: FILE_DIRECTORY_TRANSITION_GUIDANCE };
  if (cause.windowsSharingPath !== undefined) {
    const state =
      code === "EDIT_WRITE_NOT_APPLIED" ? "Keiko changed no files." : "Keiko restored the files.";
    return {
      origin: "tool-error",
      guidance:
        state +
        " The file is open in another program. Ask the user to close it there before retrying. Read the files again before editing.",
    };
  }
  if (code === "EDIT_WRITE_NOT_APPLIED" && cause.affectedRelativePath !== undefined) {
    return {
      origin: "keiko-refused",
      guidance:
        "Keiko kept the files as they were. A temporary file from an earlier edit still needs cleanup. The Workbench shows its name. Ask the user to close any program using the file, then retry. If this comes back, ask them to save a copy of that file elsewhere and then delete it in its folder; moving it does not help.",
    };
  }
  if (cause.readReason !== undefined) return EDIT_READ_ADVICE[cause.readReason];
  if (cause.prepareCause !== undefined) return EDIT_PREPARE_ADVICE[cause.prepareCause];
  return EDIT_FAILURE_ADVICE[code];
}

// The refusals whose route sentence is structural (paths, hunk indexes, line numbers, sizes) and
// therefore safe to show. All other refusals use only fixed guidance.
const EDIT_FAILURE_DETAIL_REASON_CODES: ReadonlySet<string> = new Set([
  "CONTENT_HASH_MISMATCH",
  "INVALID_EDITS",
  "PRECONDITION_REQUIRED",
  "LIMIT_EXCEEDED",
  "OUT_OF_SCOPE",
]);
// EditorAgentHttpClient replaces conflict and failure messages with this marker. It fits
// the structural text bounds but tells the model nothing about how to repair the edit.
const REDACTED_EDITOR_DETAIL = "Editor agent route detail redacted.";
// One printable ASCII line, bounded: anything else is not a route sentence and is dropped.
const EDIT_FAILURE_DETAIL = /^[\x20-\x7e]{1,240}$/u;

function projectEditFailure(
  request: CodingToolActionRequest,
  value: Record<string, unknown>,
): CodingToolResult | undefined {
  if (request.action !== "edit" || value.outcome !== "failed") return undefined;
  const reasonCode =
    value.reasonCode === "EDIT_MUTATION_FAILED" ? "EDIT_RESULT_UNAVAILABLE" : value.reasonCode;
  // The human rejected the change in its review, the only approval an edit asks for: the same
  // decision as a declined step, so the model reads why and goes on without it (ADR-0124 D6).
  if (reasonCode === "CHANGE_REJECTED") return humanDecisionToolResult("denied");
  // Nobody decided that review in time: the same words as any other expired approval.
  if (reasonCode === "CHANGE_REVIEW_EXPIRED") return humanDecisionToolResult("expired");
  const safeReasonCode = CODING_SAFE_ACTIVITY_EDIT_REFUSAL_REASON_CODES.find(
    (code) => code === reasonCode,
  );
  const base = projected("failed", safeReasonCode, safeReasonCode === "ci-observation-required");
  if (safeReasonCode === undefined) return base;
  if (value.stage === "session-list") {
    return {
      status: "failed",
      evidence: base.evidence,
      reasonCode: "EDIT_SESSION_LOOKUP_FAILED",
      guidance: EDIT_FAILURE_ADVICE.EDIT_SESSION_LOOKUP_FAILED.guidance,
    };
  }
  const cause = editRefusalCause(value);
  const result = { ...base, ...editFailureCoaching(safeReasonCode, value.message, cause) };
  if (cause !== undefined) EDIT_REFUSAL_CAUSES.set(result, cause);
  return result;
}

// The closed cause the edit port gave an `EDIT_PREPARE_FAILED` refusal (which preparation step
// refused, and why a materialization read failed) rides BESIDE the model-facing result, keyed by the
// result object, never in it: `JSON.stringify(result)` is what the model receives, and the run's
// refusal bound reads only its closed words (`codingToolEditOutcome`); the authenticated live UI
// reads an optional authoritative affected path through `codingToolEditPresentation`. The path
// never enters the model-facing result, the outcome observer or the Activity Log. Every answered edit
// hands back the object `project` built — the admitted delegate and the catalog bridge alike — so
// the key survives both. A word outside the closed vocabularies is dropped, and the refusal then
// reads as the code alone, exactly as before.
const EDIT_REFUSAL_CAUSES = new WeakMap<CodingToolResult, EditRefusalCause>();

function editFailureCoaching(
  reasonCode: CodingSafeActivityEditRefusalReason,
  message: unknown,
  cause: EditRefusalCause | undefined,
): { readonly detail?: string; readonly guidance: string } {
  const { guidance } = editAdvice(reasonCode, cause);
  const detail =
    EDIT_FAILURE_DETAIL_REASON_CODES.has(reasonCode) &&
    typeof message === "string" &&
    message !== REDACTED_EDITOR_DETAIL &&
    EDIT_FAILURE_DETAIL.test(message)
      ? message
      : undefined;
  return { guidance, ...(detail === undefined ? {} : { detail }) };
}

// Owner decision 2026-09-26 (ADR-0124 D6): a human's "no" rejects one step, not the run. The model
// reads why the step did not happen and goes on without it.
const HUMAN_DECISION_GUIDANCE = {
  denied:
    "The user declined this step, so it was not performed. Do not repeat it; continue with the rest of the task without it, or ask the user how to proceed.",
  expired:
    "Nobody decided this approval in time, so the step was not performed. Continue with the rest of the task without it, or ask the user before trying it again.",
} as const;

/**
 * What a task-branch ask answers when Keiko would refuse the name at execution anyway: the same
 * blocked `invalid-name` result and guidance the branch tool itself gives, so no human is asked and
 * the model can tell a bad name from a human denial (U-27).
 */
export function invalidBranchNameToolResult(): CodingToolResult {
  return blockedBranchToolResult("invalid-name");
}

/**
 * The blocked result of a task branch Keiko refuses, shared by the step that runs after a decision
 * and the ask that is refused before one (U-32): one result and one guidance for either, so the
 * model cannot tell an early refusal from a late one. The name is echoed only when it is a safe,
 * option-free ref name, exactly as the step does.
 */
export function blockedBranchToolResult(
  reason: CodingRuntimeGitBranch["reason"],
  branchName?: string,
): CodingToolResult {
  const git: CodingRuntimeGitBranch = {
    kind: "branch",
    status: "blocked",
    reason,
    ...(branchName !== undefined && isSafeTaskBranchName(branchName) ? { branch: branchName } : {}),
  };
  return {
    status: "completed",
    evidence: [{ kind: "governed-delegate", code: "completed" }],
    git,
    ...branchGuidance(git),
  };
}

/** The feedback a declined or expired step gives the model in place of the call (ADR-0124 D6). */
export function humanDecisionFeedback(outcome: "denied" | "expired"): string {
  return HUMAN_DECISION_GUIDANCE[outcome];
}

/** The result a declined or expired governed ask answers in place of its call (ADR-0124 D6). */
export function humanDecisionToolResult(outcome: "denied" | "expired"): CodingToolResult {
  return {
    status: outcome === "denied" ? "denied" : "cancelled",
    evidence: [],
    guidance: HUMAN_DECISION_GUIDANCE[outcome],
  };
}

/**
 * Server-private live presentation of a step a person declined or nobody decided in time. Both
 * approval sources (the runtime permission ask and the server-raised proposal ask) answer with the
 * same human-decision result, so both name the same closed refusal cause on the row; a refusal
 * Keiko's own policy made carries none.
 */
export function codingToolHumanDecisionPresentation(
  result: CodingToolResult,
): CodingSafeActivityToolPresentation {
  const cause = humanDecisionCause(result);
  return cause === undefined ? {} : { failureOrigin: "keiko-refused", refusalCause: cause };
}

function humanDecisionCause(
  result: CodingToolResult,
): CodingSafeActivityToolPresentation["refusalCause"] {
  if (!("guidance" in result)) return undefined;
  if (result.status === "denied" && result.guidance === HUMAN_DECISION_GUIDANCE.denied)
    return "approval-declined";
  if (result.status === "cancelled" && result.guidance === HUMAN_DECISION_GUIDANCE.expired)
    return "approval-expired";
  return undefined;
}

function projectAuxiliary(
  request: CodingToolActionRequest,
  value: unknown,
): AuxiliaryCapabilityOutcomeV1 | undefined {
  if (request.action !== "skill" && request.action !== "child-agent") return undefined;
  const validated = validateAuxiliaryCapabilityOutcomeV1(value);
  return validated.ok ? validated.value : undefined;
}

function projectPayload(
  request: CodingToolActionRequest,
  value: unknown,
): CodingToolReadResult | CodingToolEgressReadResult | undefined {
  if (request.action === "read" || request.action === "discover")
    return projectRead(value, request.action === "discover" ? request.maxResults : undefined);
  if (request.action === "egress") return projectEgressRead(value);
  return undefined;
}

// The digest is validated and passed through, never recomputed: it covers the WHOLE governed
// file while `text` may be only the requested window (#2473), and recomputing it over the window
// would break the changeset expectedContentHash anchor.
function projectRead(value: unknown, maxPaths?: number): CodingToolReadResult | undefined {
  if (!isRecord(value) || typeof value.text !== "string") return undefined;
  const bytes = Buffer.from(value.text, "utf8");
  if (bytes.length > CODING_TOOL_MAX_READ_BYTES || !isUtf8(bytes)) return undefined;
  if (typeof value.digest !== "string" || !READ_DIGEST.test(value.digest)) return undefined;
  const facts = readWindowFacts(value);
  if (facts === undefined) return undefined;
  const discovery = discoveryCountFacts(value, maxPaths);
  if (discovery === undefined) return undefined;
  const result = {
    text: value.text,
    byteCount: bytes.length,
    digest: value.digest,
    ...facts,
    ...discovery,
  };
  return checkedDiscoveryReadProjection(result);
}

function checkedDiscoveryReadProjection(
  read: CodingToolReadResult,
): CodingToolReadResult | undefined {
  if (read.discovery === undefined) return read;
  return validDiscoveryReadProjection(read) ? read : undefined;
}

function validDiscoveryReadProjection(read: CodingToolReadResult): boolean {
  return (
    read.discovery !== undefined &&
    read.text === codingToolDiscoveryText(read.discovery.entries) &&
    read.totalLines === (read.text.length === 0 ? 0 : read.text.split("\n").length - 1) &&
    Buffer.byteLength(JSON.stringify(read), "utf8") <= CODING_TOOL_MAX_READ_BYTES
  );
}

function discoveryCountFacts(
  value: Record<string, unknown>,
  maxPaths: number | undefined,
):
  | {
      readonly returnedPathCount?: number;
      readonly discovery?: CodingToolDiscoveryResult;
    }
  | undefined {
  const count = value.returnedPathCount;
  const discovery = value.discovery;
  if (maxPaths === undefined || count === undefined)
    return discovery === undefined ? {} : undefined;
  if (!boundedLineCount(count, 0) || count > maxPaths) return undefined;
  if (discovery === undefined) return { returnedPathCount: count };
  return isDiscoveryResult(discovery, count)
    ? { returnedPathCount: count, discovery: capturedDiscoveryResult(discovery) }
    : undefined;
}

function isDiscoveryEntry(value: unknown): value is WorkspacePathDiscoveryEntry {
  return (
    plainDiscoveryRecord(value, ["relativePath", "kind", "sizeBytes"]) &&
    isValidScopePath(value.relativePath, { mustBeRelative: true }) &&
    typeof value.relativePath === "string" &&
    !isDenied(value.relativePath) &&
    (value.kind === "file" || value.kind === "directory") &&
    boundedLineCount(value.sizeBytes, 0)
  );
}

function plainDiscoveryRecord(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key)) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every((entry) => "value" in entry)
  );
}

function isDiscoveryReason(value: unknown): value is WorkspacePathDiscoveryTruncationReason {
  const reasons: readonly unknown[] = WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS;
  return reasons.includes(value);
}

function isDiscoveryEntries(
  value: unknown,
  count: number,
): value is readonly WorkspacePathDiscoveryEntry[] {
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    !plainDenseArray(value) ||
    !value.every(isDiscoveryEntry)
  )
    return false;
  const entries: readonly WorkspacePathDiscoveryEntry[] = value;
  return new Set(entries.map((entry) => entry.relativePath)).size === count;
}

function plainDenseArray(value: readonly unknown[]): boolean {
  return (
    Object.getPrototypeOf(value) === Array.prototype &&
    Reflect.ownKeys(value).length === value.length + 1 &&
    Object.keys(value).every((key, index) => key === String(index)) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every((entry) => "value" in entry)
  );
}

function isDiscoveryReasons(
  value: unknown,
): value is readonly WorkspacePathDiscoveryTruncationReason[] {
  return (
    Array.isArray(value) &&
    value.length <= WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS.length &&
    plainDenseArray(value) &&
    value.every(isDiscoveryReason) &&
    new Set(value).size === value.length
  );
}

function isDiscoveryResult(value: unknown, count: number): value is CodingToolDiscoveryResult {
  if (
    !plainDiscoveryRecord(value, [
      "entries",
      "matchedCount",
      "coverageIncomplete",
      "truncationReasons",
    ])
  )
    return false;
  if (!isDiscoveryEntries(value.entries, count) || !isDiscoveryReasons(value.truncationReasons))
    return false;
  if (
    !boundedLineCount(value.matchedCount, count) ||
    value.coverageIncomplete !== value.truncationReasons.length > 0
  )
    return false;
  return value.matchedCount === count
    ? !value.truncationReasons.includes("result-limit")
    : value.truncationReasons.includes("result-limit") ||
        value.truncationReasons.includes("output-limit");
}

function capturedDiscoveryResult(value: CodingToolDiscoveryResult): CodingToolDiscoveryResult {
  return {
    entries: value.entries.map(({ relativePath, kind, sizeBytes }) => ({
      relativePath,
      kind,
      sizeBytes,
    })),
    matchedCount: value.matchedCount,
    coverageIncomplete: value.coverageIncomplete,
    truncationReasons: [...value.truncationReasons],
  };
}

function readWindowFacts(
  value: Record<string, unknown>,
): { readonly totalLines: number; readonly nextStartLine?: number } | undefined {
  if (!boundedLineCount(value.totalLines, 0)) return undefined;
  const nextStartLine = value.nextStartLine;
  if (nextStartLine === undefined) return { totalLines: value.totalLines };
  return boundedLineCount(nextStartLine, 2)
    ? { totalLines: value.totalLines, nextStartLine }
    : undefined;
}

function boundedLineCount(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

// A research page (#2387) may exceed the IPC read ceiling; unlike a repository read it is
// truncated at the last complete UTF-8 boundary instead of dropped, so the model always receives
// the bounded head of the page it was granted. Digest and byte count cover the returned bytes.
function projectEgressRead(value: unknown): CodingToolEgressReadResult | undefined {
  if (!isRecord(value) || typeof value.text !== "string") return undefined;
  let bytes: Buffer = Buffer.from(value.text, "utf8");
  if (bytes.length > CODING_TOOL_MAX_READ_BYTES) {
    bytes = bytes.subarray(0, CODING_TOOL_MAX_READ_BYTES);
    while (bytes.length > 0 && !isUtf8(bytes)) bytes = bytes.subarray(0, -1);
  }
  if (!isUtf8(bytes)) return undefined;
  return {
    text: bytes.toString("utf8"),
    byteCount: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function projected(
  status: "completed" | "failed",
  code: string = status,
  exposeReasonCode = false,
): CodingToolResult {
  const evidence = [{ kind: "governed-delegate", code }] as const;
  if (status === "failed") {
    return exposeReasonCode && code !== status
      ? { status, evidence, reasonCode: code }
      : { status, evidence };
  }
  return { status, evidence };
}
function hasOrigin(headers: CodingToolFacadeInput["headers"]): boolean {
  return (
    headers !== undefined &&
    (headers instanceof Headers
      ? headers.has("origin")
      : Object.keys(headers).some((key) => key.toLowerCase() === "origin"))
  );
}
function empty(
  status: Exclude<CodingToolResult["status"], "completed" | "failed">,
): CodingToolResult {
  return { status, evidence: [] };
}
function boundedOption(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isSafeInteger(value) || value <= 0 || value > fallback
    ? fallback
    : value;
}
