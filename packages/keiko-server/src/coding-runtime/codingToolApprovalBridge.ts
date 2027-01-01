import {
  approvalRequestIsLive,
  approvalRequestSignal,
  bindApprovalRequest,
  carryApprovalRequest,
} from "./approvalRequest.js";
import type { DraftDeliveryService } from "../gitDelivery/draftDeliveryTypes.js";
import { isDraftToolRequest } from "./codingRuntimeDeliveryIpc.js";
import { isRuntimeGitSyncOperation, type RuntimeGitSyncOperation } from "./codingRuntimeGitIpc.js";
import type { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import type { GitDeliveryApprovalClaim } from "@oscharko-dev/keiko-contracts";
import type { VerifiedCommitService } from "../gitDelivery/verifiedCommitTypes.js";
import type { GitDeliveryIssuedApproval } from "../gitDelivery/approvalStore.js";
import { createHash, timingSafeEqual } from "node:crypto";

import type {
  CodingToolActionRequest,
  CodingToolApprovalProof,
  CodingToolRequestIdentity,
} from "./codingToolIpc.js";

const MAX_PENDING_RECORDS = 64;
const MAX_APPROVED_RECORDS = 64;
// The replay memory of a run: every ask it has shown stays known until it expires, also once it was
// decided. It grants nothing, so it takes none of the places above and is sized for a whole run's
// tool calls, far past what a run can ask within one hour.
const MAX_BINDING_RECORDS = 10_000;
const MAX_DECLINED_RECORDS = 64;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * 3941816393 / authority-matrix-2 redemption: a "git ci" observation and a generic "connector"
 * read carry the same bounded-action risk as command/verification -- allowed only with a consumed,
 * per-run approval in governed-assist/supervised-coding -- so they are approvable through the exact
 * same pendingPermission review flow (observePermission/activatePermission/matches/consume), never
 * a second mechanism. Today's wire schema (codingToolIpc.ts) does not yet parse an `approvalProof`
 * for these two actions, so `approvalProof` stays structurally optional and always reads as
 * `undefined` from a real request until that parser is extended; the shapes below are additive and
 * change nothing for a real request that omits the field.
 */
export interface ApprovableCiObservationRequest extends CodingToolRequestIdentity {
  readonly action: "git";
  readonly operation: "ci";
  readonly approvalProof?: CodingToolApprovalProof | undefined;
}
/** #3902 AC2: a governed fetch or fast-forward pull, redeemable the same way as a CI observation. */
export interface ApprovableGitSyncRequest extends CodingToolRequestIdentity {
  readonly action: "git";
  readonly operation: RuntimeGitSyncOperation;
  readonly approvalProof?: CodingToolApprovalProof | undefined;
}
/**
 * #3907: a governed task branch, redeemable the same way. The approval is bound to the branch name
 * through its digest (`codingToolBranchApprovalTargetId`), so approving one branch name approves no
 * other.
 */
export interface ApprovableGitBranchRequest extends CodingToolRequestIdentity {
  readonly action: "git";
  readonly operation: "branch";
  readonly branchName: string;
  readonly approvalProof?: CodingToolApprovalProof | undefined;
}
export interface ApprovableConnectorRequest extends CodingToolRequestIdentity {
  readonly action: "connector";
  readonly scope: string;
  readonly approvalProof?: CodingToolApprovalProof | undefined;
}

export type ApprovableToolRequest =
  | Extract<CodingToolActionRequest, { readonly action: "command" | "verification" }>
  | ApprovableCiObservationRequest
  | ApprovableGitSyncRequest
  | ApprovableGitBranchRequest
  | ApprovableConnectorRequest;

/** The one predicate every caller uses to decide whether a request can carry a redeemable proof. */
export function isApprovableToolRequest(
  request: CodingToolActionRequest,
): request is ApprovableToolRequest {
  return (
    request.action === "command" ||
    request.action === "verification" ||
    request.action === "connector" ||
    (request.action === "git" &&
      (request.operation === "ci" ||
        request.operation === "branch" ||
        isRuntimeGitSyncOperation(request.operation)))
  );
}

interface ApprovalBinding {
  readonly runId: string;
  readonly action: ApprovableToolRequest["action"];
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly targetId: string;
  readonly proof: CodingToolApprovalProof;
}

interface PendingApproval extends ApprovalBinding {
  readonly redemptionKey: string;
  readonly requestId: string;
  readonly expiresAtMs: number;
  readonly planShown?: boolean | undefined;
  readonly planDigest?: string | undefined;
}

interface ApprovedAction extends ApprovalBinding {
  readonly approvalAuthorityDigest: string;
  readonly expiresAtMs: number;
  readonly planShown?: boolean | undefined;
  readonly planDigest?: string | undefined;
}

export interface CodingToolApprovalObservation extends ApprovalBinding {
  readonly requestId: string;
  readonly packageDir?: string | undefined;
  readonly requestingSignal?: AbortSignal | undefined;
  readonly expiresAt: string;
  readonly nowMs: number;
  /** The ask showed the person command lines; its approval is then bound to `planDigest`. */
  readonly planShown?: boolean | undefined;
  readonly planDigest?: string | undefined;
}

export interface CodingToolApprovalActivation {
  readonly runId: string;
  readonly requestId: string;
  readonly approvalAuthorityDigest: string;
  readonly expiresAtMs: number;
  readonly nowMs: number;
}

export type CommitToolRequest = Extract<CodingToolActionRequest, { readonly action: "delivery" }>;
export interface CodingToolApprovalProofVerifier {
  /**
   * Hands out, once, the digest of the command lines the person was shown when they approved THIS
   * call (ADR-0124 D6); absent when the approval showed none. The digest lives on the approved
   * record the call's own consumption spent, so it cannot be bound under another call's identity.
   */
  readonly takeApprovedPlan: (input: {
    readonly runId: string;
    readonly request: ApprovableToolRequest;
  }) => string | undefined;
  readonly matchesDelivery?: (runId: string, request: CommitToolRequest) => boolean;
  readonly consumeDelivery?: (runId: string, request: CommitToolRequest) => object | undefined;
  readonly matchesStage?: (runId: string, proposalId: string) => boolean;
  readonly consumeStage?: (runId: string, proposalId: string) => object | undefined;
  readonly matchesCommit?: (runId: string, request: CommitToolRequest) => boolean;
  readonly consumeCommit?: (runId: string, request: CommitToolRequest) => object | undefined;
  /** Whether the operator declined this run's Git stage, commit, push or pull-request proposal. */
  readonly proposalDeclined?: (runId: string, proposalId: string) => boolean;
  /** Whether the system refused this run's proposal (a full approval queue): never a person's "no". */
  readonly proposalRefused?: (runId: string, proposalId: string) => boolean;
  readonly matches: (input: {
    readonly runId: string;
    readonly request: ApprovableToolRequest;
    readonly nowMs: number;
  }) => boolean;
  readonly consume: (input: {
    readonly runId: string;
    readonly request: ApprovableToolRequest;
    readonly nowMs: number;
  }) => boolean;
}

export interface CodingToolApprovalBridge extends CodingToolApprovalProofVerifier {
  readonly deliveryService?: DraftDeliveryService;
  readonly issueDelivery?: (
    runId: string,
    proposalId: string,
  ) => GitDeliveryIssuedApproval | undefined;
  readonly gitService?: RuntimeGitService;
  readonly issueStage?: (
    runId: string,
    proposalId: string,
  ) => GitDeliveryIssuedApproval | undefined;
  readonly issueCommit?: (
    runId: string,
    proposalId: string,
  ) => GitDeliveryIssuedApproval | undefined;
  readonly commitService?: VerifiedCommitService;
  /**
   * Records the operator's "no" to one of this run's proposals, which the proposal's own server-side
   * wait reads (ADR-0124 D6). A decline grants nothing: it only ends that run's wait for that id.
   */
  readonly declineProposal?: (runId: string, proposalId: string) => void;
  /** Ends that run's wait for that id like a decline, without recording a person's "no". */
  readonly refuseProposal?: (runId: string, proposalId: string) => void;
  /** Ends a tool ask that will not be approved. It keeps its place in the replay memory only. */
  readonly forgetPermission?: (runId: string, requestId: string) => void;
  readonly observePermission: (input: CodingToolApprovalObservation) => boolean;
  readonly activatePermission: (input: CodingToolApprovalActivation) => boolean;
  readonly invalidateRun: (runId: string) => void;
}

export type ApprovalDigestInput =
  | Pick<
      Extract<ApprovableToolRequest, { readonly action: "command" }>,
      "action" | "actionId" | "commandId" | "idempotencyKey"
    >
  | Pick<
      Extract<ApprovableToolRequest, { readonly action: "verification" }>,
      "action" | "actionId" | "idempotencyKey" | "verifierId" | "targetPath"
    >
  | Pick<ApprovableConnectorRequest, "action" | "actionId" | "idempotencyKey" | "scope">
  | Pick<ApprovableCiObservationRequest, "action" | "actionId" | "idempotencyKey" | "operation">
  | Pick<ApprovableGitSyncRequest, "action" | "actionId" | "idempotencyKey" | "operation">
  | Pick<
      ApprovableGitBranchRequest,
      "action" | "actionId" | "idempotencyKey" | "operation" | "branchName"
    >;

export function codingToolApprovalBindingDigest(
  runId: string,
  request: ApprovalDigestInput,
): string {
  const targetId = requestTargetId(request);
  return approvalBindingDigest(runId, request, targetId);
}

function approvalBindingDigest(
  runId: string,
  request: Pick<ApprovalDigestInput, "action" | "actionId" | "idempotencyKey">,
  targetId: string,
): string {
  const payload = JSON.stringify([
    "coding-tool-approval-v1",
    runId,
    request.action,
    request.actionId,
    request.idempotencyKey,
    targetId,
  ]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function createCodingToolApprovalBridge(
  commitService?: VerifiedCommitService,
  gitService?: RuntimeGitService,
  deliveryService?: DraftDeliveryService,
): CodingToolApprovalBridge {
  const pending = new Map<string, PendingApproval>();
  const approved = new Map<string, ApprovedAction>();
  const bindings = new Map<string, number>();
  const declined = new Set<string>();
  const refused = new Set<string>();
  const consumedPlans = new Map<string, ApprovedAction>();
  return {
    takeApprovedPlan: ({ runId, request }): string | undefined => {
      const key = requestBindingKey(runId, request);
      const record = consumedPlans.get(key);
      consumedPlans.delete(key);
      return approvalRequestSignal(record)?.aborted === true ? undefined : record?.planDigest;
    },
    ...(commitService === undefined ? {} : commitApprovalMethods(commitService)),
    ...(gitService === undefined ? {} : stageApprovalMethods(gitService)),
    ...(deliveryService === undefined ? {} : deliveryApprovalMethods(deliveryService)),
    declineProposal: (runId, proposalId): void => {
      recordDecline(declined, runId, proposalId);
    },
    refuseProposal: (runId, proposalId): void => {
      recordDecline(refused, runId, proposalId);
    },
    forgetPermission: (runId, requestId): void => {
      pending.delete(permissionKey(runId, requestId));
    },
    proposalDeclined: (runId, proposalId): boolean =>
      declined.has(permissionKey(runId, proposalId)),
    proposalRefused: (runId, proposalId): boolean => refused.has(permissionKey(runId, proposalId)),
    observePermission: (input): boolean => observePermission(pending, approved, bindings, input),
    activatePermission: (input): boolean => activatePermission(pending, approved, bindings, input),
    matches: (input): boolean => matchesApprovedAction(approved, input),
    consume: (input): boolean => consumeApprovedAction(approved, consumedPlans, input),
    invalidateRun: (runId): void => {
      invalidateRun(pending, approved, bindings, runId);
      forgetRunPlans(consumedPlans, runId);
      forgetRunKeys(declined, runId);
      forgetRunKeys(refused, runId);
      commitService?.invalidate();
      gitService?.invalidate();
      deliveryService?.invalidate();
    },
  };
}

function stageApprovalMethods(
  service: RuntimeGitService,
): Pick<CodingToolApprovalBridge, "gitService" | "matchesStage" | "consumeStage" | "issueStage"> {
  return {
    gitService: service,
    matchesStage: (runId, id) => service.review(id)?.runId === runId && service.matchesApproval(id),
    consumeStage: (runId, id) =>
      service.review(id)?.runId === runId ? service.consumeApproval(id) : undefined,
    issueStage: (runId, id) =>
      service.review(id)?.runId === runId ? service.issueApproval(id) : undefined,
  };
}

function commitApprovalMethods(
  service: VerifiedCommitService,
): Pick<
  CodingToolApprovalBridge,
  "matchesCommit" | "consumeCommit" | "issueCommit" | "commitService"
> {
  return {
    commitService: service,
    matchesCommit: (runId, request): boolean =>
      matchingCommit(service, runId, request) &&
      service.matchesApproval(request.proposalId ?? "", commitClaim(request)),
    consumeCommit: (runId, request): object | undefined =>
      matchingCommit(service, runId, request)
        ? service.consumeApproval(request.proposalId ?? "", commitClaim(request))
        : undefined,
    issueCommit: (runId, proposalId): GitDeliveryIssuedApproval | undefined =>
      service.review(proposalId)?.binding.runId === runId
        ? service.issueApproval(proposalId)
        : undefined,
  };
}
function matchingCommit(
  service: VerifiedCommitService,
  runId: string,
  request: CommitToolRequest,
): boolean {
  return (
    request.intent === "commit" &&
    request.phase === "execute" &&
    service.review(request.proposalId ?? "")?.binding.runId === runId
  );
}
// #3384 F4: exported so the admission path (codingToolAuthorityPort.ts) can build the same raw,
// un-consumed claim it used to obtain only via the eager `consumeCommit` mutation below, and thread
// it through to VerifiedCommitService.execute() instead — that method's own preflightBlock ->
// consumeApproval -> executeConsumed order is what must decide whether the claim gets spent.
export function commitClaim(request: CommitToolRequest): GitDeliveryApprovalClaim | undefined {
  const proof = request.approvalProof;
  return proof === undefined
    ? undefined
    : { schemaVersion: "1", approvalId: proof.approvalId, approvalToken: proof.approvalDigest };
}

function validObservation(input: CodingToolApprovalObservation, expiresAtMs: number): boolean {
  return (
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > input.nowMs &&
    input.proof.approvalId === input.actionId &&
    validBinding(input) &&
    input.proof.approvalDigest === bindingDigest(input)
  );
}

function observePermission(
  pending: Map<string, PendingApproval>,
  approved: Map<string, ApprovedAction>,
  bindings: Map<string, number>,
  input: CodingToolApprovalObservation,
): boolean {
  prune(pending, approved, bindings, input.nowMs);
  const expiresAtMs = Date.parse(input.expiresAt);
  if (!validObservation(input, expiresAtMs)) return false;
  const key = permissionKey(input.runId, input.requestId);
  const exactBindingKey = bindingKey(input);
  if (
    pending.has(key) ||
    bindings.has(exactBindingKey) ||
    pending.size >= MAX_PENDING_RECORDS ||
    bindings.size >= MAX_BINDING_RECORDS
  ) {
    return false;
  }
  // One wire approval per call. Bind the package privately even when no commands were shown.
  const { packageDir, requestingSignal, ...binding } = input;
  const redemptionKey = packageBindingKey(exactBindingKey, packageDir);
  const record = { ...binding, expiresAtMs, redemptionKey };
  if (requestingSignal !== undefined) bindApprovalRequest(record, requestingSignal);
  if (!approvalRequestIsLive(record, expiresAtMs, input.nowMs)) return false;
  pending.set(key, record);
  bindings.set(exactBindingKey, expiresAtMs);
  return true;
}

function activatePermission(
  pending: Map<string, PendingApproval>,
  approved: Map<string, ApprovedAction>,
  bindings: Map<string, number>,
  input: CodingToolApprovalActivation,
): boolean {
  prune(pending, approved, bindings, input.nowMs);
  const key = permissionKey(input.runId, input.requestId);
  const requested = pending.get(key);
  if (
    requested === undefined ||
    input.expiresAtMs <= input.nowMs ||
    !DIGEST_PATTERN.test(input.approvalAuthorityDigest)
  ) {
    return false;
  }
  const approvedKey = requested.redemptionKey;
  if (approved.has(approvedKey) || approved.size >= MAX_APPROVED_RECORDS) return false;
  pending.delete(key);
  approved.set(
    approvedKey,
    carryApprovalRequest(requested, {
      ...requested,
      expiresAtMs: Math.min(requested.expiresAtMs, input.expiresAtMs),
      approvalAuthorityDigest: input.approvalAuthorityDigest,
    }),
  );
  return true;
}

function consumeApprovedAction(
  approved: Map<string, ApprovedAction>,
  consumedPlans: Map<string, ApprovedAction>,
  input: {
    readonly runId: string;
    readonly request: ApprovableToolRequest;
    readonly nowMs: number;
  },
): boolean {
  if (!matchesApprovedAction(approved, input)) return false;
  const key = requestBindingKey(input.runId, input.request);
  // A digest an earlier spent approval left behind belongs to that approval, never to this one.
  consumedPlans.delete(key);
  const record = approved.get(key);
  if (record === undefined || !carryPlan(record, consumedPlans, key)) return false;
  // Redemption already checked the card deadline. The exact requesting call can still be
  // cancelled, so its signal follows the authorized invocation through its effects and result.
  carryApprovalRequest(record, input.request);
  approved.delete(key);
  return true;
}

/**
 * An approval that showed command lines hands their digest to the call that spends it. It fails
 * closed: an approval that showed commands but holds no digest, or a full hand-over table, spends
 * nothing, so the check at run time can never be skipped by an absent entry (ADR-0124 D6).
 */
function carryPlan(
  record: ApprovedAction | undefined,
  consumedPlans: Map<string, ApprovedAction>,
  key: string,
): boolean {
  if (record?.planShown !== true) return true;
  // Cancellation ends the handover, but the original binding still prevents replay.
  for (const [spentKey, spent] of consumedPlans) {
    if (approvalRequestSignal(spent)?.aborted === true) consumedPlans.delete(spentKey);
  }
  if (record.planDigest === undefined || consumedPlans.size >= MAX_APPROVED_RECORDS) return false;
  consumedPlans.set(key, record);
  return true;
}

function matchesApprovedAction(
  approved: Map<string, ApprovedAction>,
  input: {
    readonly runId: string;
    readonly request: ApprovableToolRequest;
    readonly nowMs: number;
  },
): boolean {
  pruneApproved(approved, input.nowMs);
  const proof = input.request.approvalProof;
  if (proof === undefined) return false;
  const key = requestBindingKey(input.runId, input.request);
  const record = approved.get(key);
  const digest = codingToolApprovalBindingDigest(input.runId, input.request);
  return approvedActionMatches(record, input.request, proof, digest);
}

function approvedActionMatches(
  record: ApprovedAction | undefined,
  request: ApprovableToolRequest,
  proof: CodingToolApprovalProof,
  digest: string,
): boolean {
  if (record === undefined) return false;
  return [
    record.action === request.action,
    record.actionId === request.actionId,
    record.idempotencyKey === request.idempotencyKey,
    record.targetId === requestTargetId(request),
    record.proof.approvalId === proof.approvalId,
    proof.approvalId === request.actionId,
    DIGEST_PATTERN.test(record.approvalAuthorityDigest),
    safeDigestEqual(record.proof.approvalDigest, proof.approvalDigest),
    safeDigestEqual(digest, proof.approvalDigest),
  ].every(Boolean);
}

function validPlan(input: CodingToolApprovalObservation): boolean {
  return input.planDigest === undefined || DIGEST_PATTERN.test(input.planDigest);
}

function validBinding(input: CodingToolApprovalObservation): boolean {
  return (
    input.runId.length > 0 &&
    input.requestId.length > 0 &&
    input.actionId.length > 0 &&
    input.idempotencyKey.length > 0 &&
    input.targetId.length > 0 &&
    input.actionId.length <= 512 &&
    input.idempotencyKey.length <= 512 &&
    input.targetId.length <= 512 &&
    DIGEST_PATTERN.test(input.proof.approvalDigest) &&
    validPlan(input)
  );
}

function bindingDigest(input: ApprovalBinding): string {
  return approvalBindingDigest(input.runId, input, input.targetId);
}

// The one implicit target of a "git ci" observation is the run's CI status itself -- unlike
// command/verification/connector, there is no caller-chosen identifier to bind to.
const CI_OBSERVATION_TARGET_ID = "ci";

function requestTargetId(request: ApprovalDigestInput): string {
  if (request.action === "command") return request.commandId;
  if (request.action === "verification") {
    const targetPathHash =
      request.targetPath === undefined
        ? undefined
        : createHash("sha256").update(request.targetPath, "utf8").digest("hex");
    const targetId = codingToolVerificationApprovalTargetId(request.verifierId, targetPathHash);
    if (targetId === undefined) throw new TypeError("verification approval target is invalid");
    return targetId;
  }
  if (request.action === "connector") return request.scope;
  if (request.operation === "branch") return codingToolBranchApprovalTargetId(request.branchName);
  // A fetch and a pull are approved as what they are; the ask names the same target.
  return request.operation === "ci" ? CI_OBSERVATION_TARGET_ID : request.operation;
}

/** #3907: a task branch is approved as `branch:` plus the SHA-256 of its name, never the name. */
export function codingToolBranchApprovalTargetId(branchName: string): string {
  return `branch:${createHash("sha256").update(branchName, "utf8").digest("hex")}`;
}

export function codingToolVerificationApprovalTargetId(
  verifierId: string,
  targetPathHash?: string,
): string | undefined {
  if (verifierId === "targeted-test") {
    return targetPathHash !== undefined && DIGEST_PATTERN.test(targetPathHash)
      ? `${verifierId}:${targetPathHash}`
      : undefined;
  }
  return targetPathHash === undefined ? verifierId : undefined;
}

// Keyed by run and proposal, so a decline can only ever end that run's own wait for that id.
// Bounded like every other record here: the oldest decline goes first, and a run's declines leave
// with the run.
function recordDecline(declined: Set<string>, runId: string, proposalId: string): void {
  const key = permissionKey(runId, proposalId);
  declined.delete(key);
  declined.add(key);
  if (declined.size <= MAX_DECLINED_RECORDS) return;
  const oldest = declined.values().next().value;
  if (oldest !== undefined) declined.delete(oldest);
}

function forgetRunKeys(keys: Set<string>, runId: string): void {
  const prefix = `${runId}\u0000`;
  for (const key of keys) {
    if (key.startsWith(prefix)) keys.delete(key);
  }
}

function forgetRunPlans(plans: Map<string, ApprovedAction>, runId: string): void {
  const prefix = `${runId}\u0000`;
  for (const key of plans.keys()) {
    if (key.startsWith(prefix)) plans.delete(key);
  }
}

function permissionKey(runId: string, requestId: string): string {
  return `${runId}\u0000${requestId}`;
}

function bindingKey(input: ApprovalBinding): string {
  return `${input.runId}\u0000${bindingDigest(input)}`;
}

function requestBindingKey(runId: string, request: ApprovableToolRequest): string {
  const key = `${runId}\u0000${codingToolApprovalBindingDigest(runId, request)}`;
  return request.action === "verification" ? packageBindingKey(key, request.packageDir) : key;
}

function packageBindingKey(key: string, packageDir: string | undefined): string {
  if (packageDir === undefined || packageDir === "") return key;
  return `${key}\u0000${createHash("sha256").update(packageDir, "utf8").digest("hex")}`;
}

function safeDigestEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function prune(
  pending: Map<string, PendingApproval>,
  approved: Map<string, ApprovedAction>,
  bindings: Map<string, number>,
  nowMs: number,
): void {
  for (const [key, record] of pending) {
    if (!approvalRequestIsLive(record, record.expiresAtMs, nowMs)) pending.delete(key);
  }
  pruneApproved(approved, nowMs);
  for (const [key, expiresAtMs] of bindings) {
    if (expiresAtMs <= nowMs) bindings.delete(key);
  }
}

function pruneApproved(approved: Map<string, ApprovedAction>, nowMs: number): void {
  for (const [key, record] of approved) {
    if (!approvalRequestIsLive(record, record.expiresAtMs, nowMs)) approved.delete(key);
  }
}

function invalidateRun(
  pending: Map<string, PendingApproval>,
  approved: Map<string, ApprovedAction>,
  bindings: Map<string, number>,
  runId: string,
): void {
  const prefix = `${runId}\u0000`;
  for (const key of pending.keys()) {
    if (key.startsWith(prefix)) pending.delete(key);
  }
  for (const key of approved.keys()) {
    if (key.startsWith(prefix)) approved.delete(key);
  }
  for (const key of bindings.keys()) {
    if (key.startsWith(prefix)) bindings.delete(key);
  }
}

function matchingDelivery(
  service: DraftDeliveryService,
  runId: string,
  request: CommitToolRequest,
): boolean {
  if (!isDraftToolRequest(request) || request.phase !== "execute") return false;
  const review = service.review(request.proposalId ?? "");
  return (
    review?.record.binding.runId === runId &&
    (review.record.phase === "push-proposed"
      ? request.intent === "push"
      : request.intent === "pull-request")
  );
}
function deliveryApprovalMethods(
  service: DraftDeliveryService,
): Pick<
  CodingToolApprovalBridge,
  "deliveryService" | "issueDelivery" | "matchesDelivery" | "consumeDelivery"
> {
  return {
    deliveryService: service,
    issueDelivery: (runId, id) =>
      service.review(id)?.record.binding.runId === runId ? service.issueApproval(id) : undefined,
    matchesDelivery: (runId, request) =>
      matchingDelivery(service, runId, request) &&
      service.matchesApproval(request.proposalId ?? ""),
    consumeDelivery: (runId, request) =>
      matchingDelivery(service, runId, request)
        ? service.consumeApproval(request.proposalId ?? "")
        : undefined,
  };
}
