import {
  approvalRequestIsLive,
  issueApprovalOnce,
  withdrawApprovalRequest,
} from "../coding-runtime/approvalRequest.js";
import { hasIssueClosingDirective } from "@oscharko-dev/keiko-contracts/runtime/issue-closing-directive";
import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { readGitRawWorktreeSnapshotAtHead } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { runtimeGitReadDeps } from "./runtimeGitRead.js";
import {
  readVerifiedCommitReview,
  type VerifiedCommitReviewIncompleteCause,
} from "./verifiedCommitReview.js";
import { mintProposalId } from "./proposalId.js";
import type {
  VerificationKind,
  VerificationReport,
  GitCommitSigningDecision,
  GitCommitSigningReadFailure,
  GitDeliveryApprovalClaim,
  GitDeliveryApprovalRequirement,
} from "@oscharko-dev/keiko-contracts";
import { isVerifiedCommitCheckFolder } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import type {
  VerifiedCommitBinding,
  VerifiedCommitReason,
  VerifiedCommitResult,
  VerifiedCommitCheckPackage,
  VerifiedCommitStatus,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { GitMutationLifecycleResult } from "@oscharko-dev/keiko-tools";
import {
  createGitReadSession,
  type GitReadSession,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { describeError } from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  type GitDeliveryApprovalBinding,
  type GitDeliveryIssuedApproval,
} from "./approvalStore.js";
import {
  commitSigningOf,
  commitSigningReadFailureOf,
  executeGovernedMutation,
  gitDeliveryActivityCode,
  gitDeliveryActivityErrorKind,
  gitDeliveryActivityFailureKind,
  readStagedConflictMarkerFileCountFor,
} from "./execution.js";
import { withReservedCodingCheckout } from "../coding-runtime/codingRunAdmission.js";
import {
  readVerifiedCommitFacts,
  sameVerifiedCommitFacts,
  verifiedBaseObjectId,
  verifiedHeadObjectId,
  untrackedOutsideCandidate,
  verifiedCommitMessageDigest,
  sameVerifiedCheckout,
  verificationCheckout,
} from "./verifiedCommitFacts.js";
import { gateKey } from "../coding-runtime/nativeWriteGate.js";
import { reconcileVerifiedCommit } from "./verifiedCommitRecovery.js";
import {
  commitVerificationReportFailed,
  commitVerificationReportPassed,
} from "./verifiedCommitVerification.js";
import {
  appendVerificationCheck,
  EMPTY_VERIFICATION_CHECK_HISTORY,
  CoveredChecks,
  verificationCheckRecord,
  type VerificationCheckHistory,
} from "./verificationChecks.js";
import {
  OpenFailedChecks,
  sameCommitCandidate,
  type CheckState,
  type VerificationCheckScope,
} from "./openFailedChecks.js";
import type {
  VerificationReserveRefusal,
  VerificationTicketOutcome,
  VerificationAttemptLease,
  VerifiedCommitFacts,
  VerifiedCommitProposal,
  VerifiedCommitRunContext,
  VerifiedCommitService,
  VerifiedCommitServiceOptions,
  VerifiedCommitBlockingPaths,
  VerifiedCommitMessageVerdict,
} from "./verifiedCommitTypes.js";

const VERIFIED_COMMIT_RESULT_REASONS = [
  "approval-required",
  "approval-invalid",
  "authority-denied",
  "checkout-busy",
  "verification-running",
  "verification-unconfirmed",
  "verification-unreadable",
  "verification-missing",
  "candidate-not-staged",
  "buffers-dirty",
  "verification-failed",
  "earlier-check-failed",
  "verification-stale",
  "candidate-drift",
  "repository-drift",
  "message-policy",
  "review-incomplete",
  "issue-directive",
  "conflict-markers",
  "policy-block",
  "preflight-block",
  "execution-failed",
  "signing-failed",
  "execution-uncertain",
  "restart-reconciliation",
  "completed",
] as const;

const VERIFIED_COMMIT_RESULT_STATES = [
  "succeeded",
  "approval-required",
  "blocked",
  "failed",
  "recovery-required",
  "verification-failed",
  "drift",
] as const;

const VERIFIED_COMMIT_FRAMES_FIELD = {
  type: "string-array",
  dataClass: "safe-platform-class",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const;

const VERIFIED_COMMIT_CAUSE_CHAIN_FIELD = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const;

const VERIFIED_COMMIT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.verified-commit",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/verifiedCommitService.VerifiedCommitService.log",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "verification-started",
        "verification-unavailable",
        "verification-discarded",
        "verification",
        "verification-observed",
        "approval",
        "execute",
        "write-ahead",
        "result",
        "persist-failed",
        "reconcile",
      ],
    },
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...VERIFIED_COMMIT_RESULT_REASONS],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["issued", "consumed", "policy-authorized", ...VERIFIED_COMMIT_RESULT_STATES],
    },
    unstagedCount: { type: "integer", dataClass: "count", required: false },
    untrackedCount: { type: "integer", dataClass: "count", required: false },
    verificationGeneration: { type: "integer", dataClass: "count", required: false },
    currentGeneration: { type: "integer", dataClass: "count", required: false },
    proofAgeMs: { type: "integer", dataClass: "duration", required: false },
    // The Git processes the operation's scope had started when the line was written (W-4, #4491).
    gitSpawnCount: { type: "integer", dataClass: "count", required: false },
    passed: { type: "boolean", dataClass: "closed-enum", required: false },
    verificationEvidenceId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    checkCount: { type: "integer", dataClass: "count", required: false },
    failedCheckCount: { type: "integer", dataClass: "count", required: false },
    // Kinds of checks still red on this candidate (two red test targets count once), this report's
    // and earlier ones it did not run again.
    openFailedCheckCount: { type: "integer", dataClass: "count", required: false },
    omittedCount: { type: "integer", dataClass: "count", required: false },
    coveredChecksOmittedCount: { type: "integer", dataClass: "count", required: false },
    proposalId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    stagedTreeDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    violations: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 7,
      values: [
        "empty-subject",
        "missing-conventional-prefix",
        "disallowed-type",
        "subject-too-long",
        "missing-issue-key",
        "missing-signoff",
        "message-too-large",
      ],
    },
    violationCount: { type: "integer", dataClass: "count", required: false },
    messagePolicyMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["keiko-conventional", "repository-native"],
    },
    messagePolicySource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["setting", "repository", "fallback"],
    },
    reviewFileCount: { type: "integer", dataClass: "count", required: false },
    reviewRenameCount: { type: "integer", dataClass: "count", required: false },
    reviewPathsTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    reviewIncompleteCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["diff-truncated", "file-truncated", "payload-invalid"],
    },
    attemptedStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...VERIFIED_COMMIT_RESULT_STATES],
    },
    attemptedReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...VERIFIED_COMMIT_RESULT_REASONS],
    },
    effectPhase: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["pre-effect", "post-effect"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    code: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: VERIFIED_COMMIT_FRAMES_FIELD,
    causeChain: VERIFIED_COMMIT_CAUSE_CHAIN_FIELD,
    signing: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "configured",
        "required-by-branch-protection",
        "not-configured",
        "not-configured-protection-unavailable",
        "unknown-fail-closed",
      ],
    },
    signingReadFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["timeout", "cancelled", "denied", "spawn", "truncated", "exit", "malformed"],
    },
  },
  causal: "correlation",
  diagnosticWhen: [{ field: "failedCheckCount", positive: true }],
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-verified-commit"],
  proofIds: ["git.verified-commit.emitted-line"],
  releaseImpact: "patch",
});

type VerifiedCommitActivityPhase =
  | "verification-started"
  | "verification-unavailable"
  | "verification-discarded"
  | "verification"
  | "verification-observed"
  | "approval"
  | "execute"
  | "write-ahead"
  | "result"
  | "persist-failed"
  | "reconcile";

interface VerifiedCommitActivityFields {
  readonly verificationGeneration?: number;
  readonly currentGeneration?: number;
  readonly proofAgeMs?: number;
  readonly gitSpawnCount?: number;
  readonly reason?: VerifiedCommitReason;
  readonly state?: VerifiedCommitStatus | "issued" | "consumed" | "policy-authorized" | "failed";
  readonly unstagedCount?: number;
  readonly untrackedCount?: number;
  readonly passed?: boolean;
  readonly verificationEvidenceId?: string;
  readonly checkCount?: number;
  readonly failedCheckCount?: number;
  readonly openFailedCheckCount?: number;
  readonly omittedCount?: number;
  readonly coveredChecksOmittedCount?: number;
  readonly proposalId?: string;
  readonly stagedTreeDigest?: string;
  readonly violations?: NonNullable<VerifiedCommitResult["violations"]>;
  readonly violationCount?: number;
  readonly reviewIncompleteCause?: VerifiedCommitReviewIncompleteCause;
  readonly messagePolicyMode?: "keiko-conventional" | "repository-native";
  readonly messagePolicySource?: "setting" | "repository" | "fallback";
  readonly reviewFileCount?: number;
  readonly reviewRenameCount?: number;
  readonly reviewPathsTruncated?: boolean;
  readonly attemptedStatus?: VerifiedCommitStatus;
  readonly attemptedReason?: VerifiedCommitReason;
  readonly effectPhase?: "pre-effect" | "post-effect";
  readonly failureKind?: string;
  readonly errorClass?: string;
  readonly code?: string;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
  readonly signing?: GitCommitSigningDecision;
  readonly signingReadFailure?: GitCommitSigningReadFailure;
}

function verifiedCommitErrorFields(
  error: unknown,
): Pick<
  VerifiedCommitActivityFields,
  "failureKind" | "errorClass" | "code" | "frames" | "causeChain"
> {
  const failureKind = gitDeliveryActivityFailureKind(errorKindOf(error));
  const detail = describeError(error);
  const code = gitDeliveryActivityCode(detail.code);
  return {
    failureKind,
    errorClass: detail.errorClass,
    ...(code === undefined ? {} : { code }),
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  };
}

function failedVerificationCheckCount(report: VerificationReport): number {
  return report.results.filter(
    ({ status }) => status === "failed" || status === "timed-out" || status === "resource-exceeded",
  ).length;
}

// A verification proof is bound to its candidate by content (`sameVerifiedCommitFacts`, the run
// context), not by the clock: the same facts in the same run are as true after 6 minutes as after
// one, and a slow local model's turn can take longer than any short wall-clock bound (live defect
// V-2). Only a backstop remains: no proof outlives the longest run the product allows.
const VERIFICATION_PROOF_BACKSTOP_MS = MAX_RUNTIME_MAX_DURATION_MINUTES * 60 * 1000;

function proofAgeExpired(startedAtMs: number, nowMs: number): boolean {
  return nowMs - startedAtMs >= VERIFICATION_PROOF_BACKSTOP_MS;
}

interface VerificationTicket {
  readonly context: VerifiedCommitRunContext;
  readonly facts: VerifiedCommitFacts;
  readonly startedAtMs: number;
  /** Full access verified a staged candidate while untracked files lay outside it (#3907). */
  readonly untracked: boolean;
}
interface VerificationProof extends VerificationTicket {
  readonly editRevision?: number | undefined;
  /** What the run reported: the evidence is made from it and from what is known later. */
  readonly report: VerificationReport;
  readonly passed: boolean;
  /** The checks ran on this unchanged candidate and at least one failed: evidence, not proof. */
  readonly failed: boolean;
  /** The checks ran on a working tree that also held untracked files: evidence, not proof. */
  readonly unproven: boolean;
}

/** A proof with what is red on its state now, and the evidence that says so. */
interface StandingVerification {
  readonly proof: VerificationProof;
  readonly open: readonly VerificationKind[];
  /** Where those checks ran, for the refusal to say. */
  readonly packages: readonly VerifiedCommitCheckPackage[];
  readonly passed: boolean;
  readonly evidenceId: string;
  /** The red checks the evidence names, one identity each. */
  readonly namedTargets: readonly string[];
}

// Why a completed verification cannot prove the candidate, or undefined when it does. The cause is
// on the verification line: a Linux run whose sandbox left untracked files behind read only as
// `passed: false` beside zero failed checks (PR #4095).
function verificationRejection(
  before: VerificationTicket,
  after: VerifiedCommitFacts,
  report: VerificationReport,
  now: number,
): "verification-failed" | "candidate-drift" | "verification-stale" | undefined {
  if (
    report.workspaceRoot !== before.context.workspace.root ||
    !commitVerificationReportPassed(report, before.startedAtMs, now)
  )
    return "verification-failed";
  if (!sameVerifiedCommitFacts(before.facts, after)) return "candidate-drift";
  if (proofAgeExpired(before.startedAtMs, now)) return "verification-stale";
  return undefined;
}

// A completed verification of this exact, unchanged candidate whose checks ran and failed (#3907).
function failingEvidence(
  before: VerificationTicket,
  after: VerifiedCommitFacts,
  report: VerificationReport,
  now: number,
): boolean {
  return (
    report.workspaceRoot === before.context.workspace.root &&
    commitVerificationReportFailed(report, before.startedAtMs, now) &&
    sameVerifiedCommitFacts(before.facts, after) &&
    !proofAgeExpired(before.startedAtMs, now)
  );
}

// A verification that ran to its end, passing or failing, on an unchanged staged candidate that had
// untracked files beside it: it describes the working tree, not the commit, so it is never a proof.
function untrackedEvidence(
  context: VerifiedCommitRunContext,
  before: VerificationTicket,
  after: VerifiedCommitFacts,
  report: VerificationReport,
  now: number,
): boolean {
  const ran =
    commitVerificationReportPassed(report, before.startedAtMs, now) ||
    commitVerificationReportFailed(report, before.startedAtMs, now);
  return (
    report.workspaceRoot === before.context.workspace.root &&
    ran &&
    sameCommitCandidate(before.facts, after) &&
    (after.clean || untrackedOutsideCandidate(context, after)) &&
    !proofAgeExpired(before.startedAtMs, now)
  );
}

interface VerificationVerdict {
  readonly rejection: ReturnType<typeof verificationRejection> | "candidate-not-staged";
  readonly passed: boolean;
  readonly failed: boolean;
  readonly unproven: boolean;
}

// A ticket issued beside untracked files can never prove the candidate; it is unproven evidence or
// nothing. Any other ticket is a proof, failing evidence, or nothing.
function verificationVerdict(
  context: VerifiedCommitRunContext,
  before: VerificationTicket,
  after: VerifiedCommitFacts,
  report: VerificationReport,
  now: number,
): VerificationVerdict {
  if (before.untracked) {
    const unproven = untrackedEvidence(context, before, after, report, now);
    // Evidence that cannot be admitted names its own cause (a failed report, drift, expiry).
    const rejection = unproven
      ? "candidate-not-staged"
      : (verificationRejection(before, after, report, now) ?? "candidate-not-staged");
    return { rejection, passed: false, failed: false, unproven };
  }
  const rejection = verificationRejection(before, after, report, now);
  const passed = rejection === undefined;
  const failed = !passed && failingEvidence(before, after, report, now);
  return { rejection, passed, failed, unproven: false };
}

function blockingCounts(
  facts: VerifiedCommitFacts,
): Pick<VerifiedCommitActivityFields, "unstagedCount" | "untrackedCount"> {
  if (facts.blocking === undefined) return {};
  return {
    unstagedCount: facts.blocking.unstagedCount,
    untrackedCount: facts.blocking.untrackedCount,
  };
}

function approvalBinding(proposal: VerifiedCommitProposal): GitDeliveryApprovalBinding {
  const b = proposal.binding;
  return {
    projectId: proposal.context.workspace.root,
    operation: "commit",
    command: proposal.command,
    ...b,
    headSha: b.parentSha,
  };
}

function contextMatches(a: VerifiedCommitRunContext, b: VerifiedCommitRunContext): boolean {
  return sameVerifiedCheckout(a, b) && a.stillAuthorized() && b.stillAuthorized();
}

// Git signs a commit before it moves HEAD, so a signing failure left nothing behind: the commit
// failed for a cause only the person can repair. Reported as uncertain, the model repeated the
// same commit until the run's deadline (#4546, lab T17).
function signingFailed(result: GitMutationLifecycleResult): boolean {
  return (
    result.outcome.status === "recovery-required" &&
    result.outcome.executionResult.errorCode === "signature-failed"
  );
}

function kernelStatus(result: GitMutationLifecycleResult): VerifiedCommitStatus {
  return signingFailed(result) ? "failed" : result.outcome.status;
}

function kernelReason(result: GitMutationLifecycleResult): VerifiedCommitReason {
  if (signingFailed(result)) return "signing-failed";
  switch (result.outcome.status) {
    case "succeeded":
      return "completed";
    case "approval-required":
      return "approval-required";
    case "blocked":
      return result.outcome.category;
    case "failed":
      return "execution-failed";
    case "recovery-required":
      return "execution-uncertain";
  }
}

function signingActivity(
  result: GitMutationLifecycleResult,
): Pick<VerifiedCommitActivityFields, "signing" | "signingReadFailure"> {
  const signing = commitSigningOf(result.outcome);
  const signingReadFailure = commitSigningReadFailureOf(result.outcome);
  return {
    ...(signing === undefined ? {} : { signing }),
    ...(signingReadFailure === undefined ? {} : { signingReadFailure }),
  };
}

// Half of the 8192 characters a stored receipt may have; the rest holds the receipt itself.
const MAX_COVERED_CHECKS_LENGTH = 4096;

function kernelDetails(
  result: GitMutationLifecycleResult,
): Pick<VerifiedCommitResult, "blockReason" | "preflightFindings"> {
  if (result.outcome.status !== "blocked") return {};
  return result.outcome.category === "policy-block"
    ? { blockReason: result.outcome.blockReason }
    : { preflightFindings: result.outcome.findings };
}

// #3390: `messageAllowed` accepts a plain boolean (existing wiring) or the full validation the
// pure git-commit-policy validator already computes; only the latter carries closed violation
// codes the model can self-correct against instead of asking the operator.
function messagePolicyAllowed(value: boolean | VerifiedCommitMessageVerdict): boolean {
  return typeof value === "boolean" ? value : value.ok;
}

function messagePolicyViolationDetails(
  value: boolean | VerifiedCommitMessageVerdict,
): Pick<VerifiedCommitResult, "violations"> {
  return typeof value === "boolean" || value.ok ? {} : { violations: value.violations };
}

function commitCommand(
  context: VerifiedCommitRunContext,
  facts: VerifiedCommitFacts,
  message: string,
): VerifiedCommitProposal["command"] {
  return {
    kind: "commit",
    message,
    allowEmpty: false,
    verified: {
      head: facts.head,
      stagedTreeDigest: facts.stagedTreeDigest,
      branchName: context.headRef,
      baseRef: context.baseRef,
      base: facts.base,
    },
  };
}

function reviewActivity(
  review: VerifiedCommitProposal["review"],
  renameCount: number,
): Pick<
  VerifiedCommitActivityFields,
  "reviewFileCount" | "reviewRenameCount" | "reviewPathsTruncated"
> {
  return {
    reviewFileCount: review.fileCount,
    reviewRenameCount: renameCount,
    reviewPathsTruncated: review.pathsTruncated,
  };
}

function messagePolicyActivity(
  value: boolean | VerifiedCommitMessageVerdict,
): Pick<VerifiedCommitActivityFields, "messagePolicyMode" | "messagePolicySource"> {
  if (typeof value === "boolean") return {};
  return {
    ...(value.policyMode === undefined ? {} : { messagePolicyMode: value.policyMode }),
    ...(value.policySource === undefined ? {} : { messagePolicySource: value.policySource }),
  };
}

// The Git processes a commit call had started, once it started any (a refusal before its first read
// reports nothing).
function commitCost(session: GitReadSession | undefined): { readonly gitSpawnCount?: number } {
  return session === undefined || session.spawnCount === 0
    ? {}
    : { gitSpawnCount: session.spawnCount };
}

// The proposal an execution runs, in a Git read scope of its own: the proposal outlives the call that
// made it, so the scope that call held (and the promisor verdict in it) never reaches an execution.
function guardedProposal(
  proposal: VerifiedCommitProposal,
  guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
): VerifiedCommitProposal {
  const scoped = { ...proposal.context, readSession: createGitReadSession() };
  if (guard === undefined) return { ...proposal, context: scoped };
  const signals = [proposal.context.signal, guard.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return {
    ...proposal,
    context: {
      ...scoped,
      signal: AbortSignal.any(signals),
      stillAuthorized: () => proposal.context.stillAuthorized() && guard.check(),
    },
  };
}

function guardedVerificationContext(
  context: VerifiedCommitRunContext,
  guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
): VerifiedCommitRunContext {
  if (guard === undefined) return context;
  const signals = [context.signal, guard.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return {
    ...context,
    signal: AbortSignal.any(signals),
    stillAuthorized: () => context.stillAuthorized() && guard.check(),
  };
}

// The cause split of `recordMissingProof`, for a verification that cannot form a proof (#3612):
// with nothing unstaged or untracked, unsaved editor buffers are what keeps the candidate from
// equalling the working tree, and staging cannot resolve them.
function unverifiableCandidateReason(
  context: VerifiedCommitRunContext,
  blocking: VerifiedCommitBlockingPaths,
): "candidate-not-staged" | "buffers-dirty" {
  return blocking.unstagedCount + blocking.untrackedCount === 0 && !context.buffersClean()
    ? "buffers-dirty"
    : "candidate-not-staged";
}

function verificationGuardLive(
  context: VerifiedCommitRunContext,
  guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
): boolean {
  return (
    context.stillAuthorized() &&
    context.signal?.aborted !== true &&
    guard?.signal?.aborted !== true &&
    (guard?.check() ?? true)
  );
}

type VerificationTicketIdentity = Pick<VerifiedCommitRunContext, "runId" | "correlationId"> & {
  readonly verificationGeneration: number;
};
type IssuedTicketIdentity = VerificationTicketIdentity &
  Pick<VerificationTicket, "facts" | "startedAtMs" | "untracked">;

/** The red checks that stop a commit, with the folders they ran in, read at one instant. */
interface StoppingChecks {
  readonly checks: readonly VerificationKind[];
  readonly packages: readonly VerifiedCommitCheckPackage[];
}

/** What a recorded result may carry beyond its status and reason. */
interface VerifiedCommitRecordExtras {
  readonly headSha?: string | undefined;
  readonly details?: Pick<
    VerifiedCommitResult,
    | "blockReason"
    | "preflightFindings"
    | "violations"
    | "failedChecks"
    | "failedCheckPackages"
    | "coveredChecks"
  >;
  readonly activity?: Pick<
    VerifiedCommitActivityFields,
    | "reviewIncompleteCause"
    | "reviewFileCount"
    | "reviewRenameCount"
    | "reviewPathsTruncated"
    | "coveredChecksOmittedCount"
    | "messagePolicyMode"
    | "messagePolicySource"
    | "signing"
    | "signingReadFailure"
  >;
  readonly proofAgeMs?: number | undefined;
}

interface VerifiedCommitCheckout {
  readonly context: VerifiedCommitRunContext;
  readonly claimHeld: boolean;
}

type VerifiedCommitLogContext = Pick<
  VerifiedCommitRunContext,
  "runId" | "correlationId" | "readSession"
>;

function logVerifiedCommit(
  activityLog: NonNullable<VerifiedCommitServiceOptions["execution"]>["activityLog"],
  context: VerifiedCommitLogContext,
  phase: VerifiedCommitActivityPhase,
  extra: VerifiedCommitActivityFields,
  failed: boolean,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      VERIFIED_COMMIT_OPERATION,
      {
        correlationId: context.correlationId,
        ...(failed
          ? {
              level: "warn",
              errorKind: gitDeliveryActivityErrorKind(extra.failureKind ?? "internal"),
            }
          : {}),
      },
      {
        phase,
        runId: context.runId,
        // What the commit call cost, on the line that settles it.
        ...(phase === "result" ? commitCost(context.readSession) : {}),
        ...extra,
      },
    ),
  );
}

// The evidence of one verification, from what is known now. A run that reported passed reads failed
// while checks are red on its state; either way the red ones are named.
function verificationEvidence(
  proof: VerificationProof,
  open: readonly VerificationKind[],
  history: VerificationCheckHistory,
): Readonly<Record<string, unknown>> {
  const { context, facts, report } = proof;
  const status =
    open.length > 0 && report.overallStatus === "passed" ? "failed" : report.overallStatus;
  return {
    schemaVersion: "1",
    runId: context.runId,
    workspaceDigest: context.workspaceDigest,
    candidate: facts,
    startedAtMs: report.startedAtMs,
    durationMs: report.durationMs,
    status,
    commands: report.results.map((result) => ({
      kind: result.kind,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      truncated: result.truncated,
      outputDigest: sha256Hex(result.outputSummary),
      commandDigest: sha256Hex(canonicalise([result.command, result.args])),
    })),
    // The run's verification history up to this proof, for the pull request's check list (F57).
    checks: history,
    ...(open.length === 0 ? {} : { openFailedChecks: open }),
  };
}

class VerifiedCommitController implements VerifiedCommitService {
  // Weak, body-free log identities survive invalidation without retaining any authority or facts.
  private readonly ticketIdentities = new WeakMap<object, IssuedTicketIdentity>();
  private generation = 0;
  private tickets = new WeakMap<object, VerificationTicket>();
  private proof: VerificationProof | undefined;
  // Kept across invalidate(): the files are what was red.
  private readonly covered = new CoveredChecks();
  private readonly checkReleases = new WeakMap<object, () => void>();
  private readonly openFailures: OpenFailedChecks;
  // The run's verification history for the pull request's check list (F57). Keyed by run so a new
  // run starts empty, and kept across invalidate(), which every new verification calls.
  private checks:
    { readonly runId: string; readonly history: VerificationCheckHistory } | undefined;
  private readonly proposals = new Map<string, VerifiedCommitProposal>();
  private executing = false;
  private executionLeases = new WeakMap<
    object,
    { readonly proposalId: string; readonly claim: GitDeliveryApprovalRequirement }
  >();
  public constructor(private readonly options: VerifiedCommitServiceOptions) {
    this.openFailures = options.openFailures ?? new OpenFailedChecks();
  }

  private now(): number {
    return (this.options.execution?.now ?? Date.now)();
  }
  private context(): VerifiedCommitRunContext | undefined {
    const context = this.options.context();
    const generation = this.generation;
    return context?.stillAuthorized() === true && context.signal?.aborted !== true
      ? {
          ...context,
          stillAuthorized: () => this.generation === generation && context.stillAuthorized(),
          // One Git read scope per call (a verification step, a proposal): its processes are counted
          // and its reads share one promisor verdict. It ends with the call.
          readSession: createGitReadSession(),
        }
      : undefined;
  }
  private facts(context: VerifiedCommitRunContext): Promise<VerifiedCommitFacts> {
    return readVerifiedCommitFacts(context, this.options.execution ?? {});
  }

  public reserveVerification(
    root: string,
    origin?: "native",
  ): VerificationAttemptLease | VerificationReserveRefusal {
    const key = gateKey(root);
    const release = this.openFailures.admitCheck(key);
    if (release === undefined) return "busy";
    try {
      const retire = origin === "native" ? this.reserveNativeCheck(key) : undefined;
      // Hand off synchronously under the shared writer gate. A later tree receipt can
      // retire the durable reservation even if the original run has already been disposed.
      if (retire !== undefined) release();
      if (typeof retire === "string") return retire;
      return {
        begin: () => this.issueTicket(root),
        release: retire ?? release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  private reserveNativeCheck(key: string): (() => void) | VerificationReserveRefusal | undefined {
    const ledger = this.options.snapshots.nativeVerification;
    if (ledger === undefined) return undefined;
    const owner = this.options.context()?.runId;
    return owner === undefined ? "busy" : ledger.acquire(key, owner);
  }

  private checkoutBlock(key: string): VerifiedCommitReason | undefined {
    if (this.openFailures.busy(key)) return "checkout-busy";
    const ledger = this.options.snapshots.nativeVerification;
    if (ledger?.blockReason) return ledger.blockReason(key);
    return ledger?.busy(key) ? "checkout-busy" : undefined;
  }

  // Direct users hold the check by ticket. The runtime holds its own lease across the entire
  // command, including an unavailable proof, so even an unstaged check has a settlement.
  public async beginVerification(): Promise<VerificationTicketOutcome> {
    const run = this.options.context();
    if (run === undefined) return { kind: "unavailable" };
    const check = this.reserveVerification(run.workspace.root);
    if (typeof check === "string") return { kind: "busy" };
    try {
      const outcome = await check.begin();
      if (outcome.kind === "ticket") this.checkReleases.set(outcome.ticket, check.release);
      else check.release();
      return outcome;
    } catch (error) {
      check.release();
      throw error;
    }
  }

  private async issueTicket(root: string): Promise<VerificationTicketOutcome> {
    const run = this.options.context();
    if (
      run === undefined ||
      verificationCheckout(run.workspace.root) !== verificationCheckout(root)
    )
      return { kind: "unavailable" };
    // An unclean read always carries its paths; the empty set only types the impossible absence.
    this.invalidate();
    const context = this.context();
    if (context?.workspace.root !== run.workspace.root) return { kind: "unavailable" };
    const identity = {
      runId: context.runId,
      correlationId: context.correlationId,
      verificationGeneration: this.generation,
    };
    this.log(context, "verification-started", {
      verificationGeneration: identity.verificationGeneration,
    });
    // Read under the run's own authority: a later check overtakes this one, and its red result
    // still belongs to the candidate it ran on.
    const facts = await this.facts({
      ...context,
      stillAuthorized: () => this.options.context()?.stillAuthorized() === true,
    });
    const untracked = this.admitsUntracked(context, facts);
    if (!facts.clean && !untracked) {
      // Named, not merely counted, for the model: the blocking paths travel on the tool result,
      // only their counts on this line (run 16, 2026-09-10).
      const blocking = facts.blocking ?? NO_BLOCKING_PATHS;
      const reason = unverifiableCandidateReason(context, blocking);
      this.log(context, "verification-unavailable", {
        reason,
        unstagedCount: blocking.unstagedCount,
        untrackedCount: blocking.untrackedCount,
      });
      return { kind: "refused", reason, blocking };
    }
    const ticket = {};
    const startedAtMs = this.now();
    this.tickets.set(ticket, { context, facts, startedAtMs, untracked });
    this.ticketIdentities.set(ticket, { ...identity, facts, startedAtMs, untracked });
    return { kind: "ticket", ticket };
  }

  private verificationGuardLive(
    context: VerifiedCommitRunContext,
    guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
  ): boolean {
    const live = verificationGuardLive(context, guard);
    if (!live) this.log(context, "verification-discarded", { reason: "authority-denied" });
    return live;
  }

  public async completeVerification(
    ticket: object,
    report: VerificationReport,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
    scope: VerificationCheckScope = {},
  ): Promise<boolean> {
    const release = this.checkReleases.get(ticket);
    this.checkReleases.delete(ticket);
    try {
      return await this.finishTicket(ticket, report, guard, scope);
    } finally {
      release?.();
    }
  }

  private async finishTicket(
    ticket: object,
    report: VerificationReport,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
    scope: VerificationCheckScope = {},
  ): Promise<boolean> {
    const before = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    const identity = this.ticketIdentities.get(ticket);
    this.ticketIdentities.delete(ticket);
    if (identity === undefined) return false;
    const { runId, facts: candidate } = identity;
    const state = {
      checkout: candidate.checkout,
      runId,
      candidate,
      editRevision: scope.editRevision,
    };
    this.arrive(report, scope, state, candidate.stagedTreeDigest);
    const context = this.context();
    if (before === undefined || context === undefined || !contextMatches(context, before.context)) {
      const logged = await this.releaseOvertaken(context, identity, report, scope, state, guard);
      if (!logged) this.recordDiscardedTicket(identity, state);
      return false;
    }
    const after = await this.factsAfterRun(context, guard);
    // Checked again here, with no await before the proof is adopted: authority may have gone.
    if (after === undefined || !this.verificationGuardLive(context, guard)) return false;
    return this.adoptVerification(context, before, after, report, scope);
  }

  // Every result arrives here first, whatever the run is doing by now: paused, stopped, its mode
  // changed, the check overtaken or a commit under way. A red one is held from this moment on.
  private arrive(
    report: VerificationReport,
    scope: VerificationCheckScope,
    state: Omit<CheckState, "candidate"> & { readonly candidate: VerifiedCommitFacts | undefined },
    stagedTreeDigest?: string,
  ): boolean {
    const arrivedAtMs = scope.arrivedAtMs?.() ?? this.now();
    const red = this.openFailures.recordRed(report, scope, state, arrivedAtMs);
    this.covered.fail(report);
    // The check list keeps every red result of the run, and the green ones of a live run.
    if (this.options.context()?.runId === state.runId && (red || this.context() !== undefined))
      this.recordCheck(state.runId, report, stagedTreeDigest, scope.packageDir);
    return red;
  }

  // A later check took this one's place, so it proves nothing. Where it would have counted as a
  // passing run, it still answers the red results that had arrived before it started. A candidate
  // that cannot be read releases nothing and must not end the check that took this one's place.
  private async releaseOvertaken(
    context: VerifiedCommitRunContext | undefined,
    identity: IssuedTicketIdentity,
    report: VerificationReport,
    scope: VerificationCheckScope,
    state: CheckState,
    guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
  ): Promise<boolean> {
    if (context?.runId !== identity.runId || report.overallStatus !== "passed") return false;
    if (verificationCheckout(context.workspace.root) !== state.checkout) return false;
    try {
      const after = await this.factsAfterRun(context, guard);
      if (after === undefined) return false;
      // Authority may have gone during the read: then this pass releases nothing.
      if (!this.verificationGuardLive(context, guard)) return false;
      const before = { ...identity, context };
      if (verificationVerdict(context, before, after, report, this.now()).passed)
        this.openFailures.recordPassed(report, scope, state);
      return false;
    } catch (error) {
      const fields = this.discardedFields(identity, state);
      logVerifiedCommit(
        this.options.execution?.activityLog,
        identity,
        "verification-discarded",
        { ...verifiedCommitErrorFields(error), ...fields },
        true,
      );
      return true;
    }
  }

  private async factsAfterRun(
    context: VerifiedCommitRunContext,
    guard: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined } | undefined,
  ): Promise<VerifiedCommitFacts | undefined> {
    if (!this.verificationGuardLive(context, guard)) return undefined;
    let after: VerifiedCommitFacts;
    try {
      after = await this.facts(guardedVerificationContext(context, guard));
    } catch (error) {
      if (!this.verificationGuardLive(context, guard)) return undefined;
      throw error;
    }
    return after;
  }

  private adoptVerification(
    context: VerifiedCommitRunContext,
    before: VerificationTicket,
    after: VerifiedCommitFacts,
    report: VerificationReport,
    scope: VerificationCheckScope,
  ): boolean {
    const measured = verificationVerdict(context, before, after, report, this.now());
    const { editRevision } = scope;
    const state = {
      checkout: before.facts.checkout,
      runId: context.runId,
      candidate: before.facts,
      editRevision,
    };
    // Only a run that passed on an unchanged candidate answers a red result.
    if (measured.passed) {
      this.openFailures.recordPassed(report, scope, state);
      const tree = before.facts.stagedTreeDigest;
      this.covered.pass(context.runId, tree, report, scope.packageDir);
    }
    const { rejection, passed, failed, unproven } = measured;
    const history = this.historyOf(context.runId);
    this.proof = { ...before, editRevision, report, passed, failed, unproven };
    const standing = this.standing(this.proof);
    const open = standing.open.length;
    const reason = rejection ?? (open > 0 ? "verification-failed" : undefined);
    this.log(context, "verification", {
      passed: standing.passed,
      ...(reason === undefined ? {} : { reason }),
      ...blockingCounts(after),
      verificationEvidenceId: standing.evidenceId,
      checkCount: history.records.length,
      failedCheckCount: failedVerificationCheckCount(report),
      openFailedCheckCount: open,
    });
    return standing.passed;
  }

  private openOn(state: CheckState): readonly VerificationKind[] {
    return [...new Set(this.openFailures.open(state))];
  }

  private standing(proof: VerificationProof): StandingVerification {
    const { context, facts: candidate, editRevision } = proof;
    const open = this.openOn({
      checkout: candidate.checkout,
      runId: context.runId,
      candidate,
      editRevision,
    });
    const history = this.historyOf(context.runId);
    const evidenceId = this.storeEvidence(verificationEvidence(proof, open, history));
    return {
      proof,
      open,
      packages: this.openFailures.openPackages({
        checkout: candidate.checkout,
        runId: context.runId,
        candidate,
        editRevision,
      }),
      passed: proof.passed && open.length === 0,
      evidenceId,
      namedTargets: this.openFailures.openTargets({
        checkout: candidate.checkout,
        runId: context.runId,
        candidate,
        editRevision,
      }),
    };
  }

  /** Holds what ran red in a check whose caller lost its authority: nothing is proven by it. */
  public recordRefusedRun(
    ticket: object | undefined,
    report: VerificationReport,
    scope: VerificationCheckScope = {},
  ): void {
    const release = ticket === undefined ? undefined : this.checkReleases.get(ticket);
    if (ticket !== undefined) this.checkReleases.delete(ticket);
    try {
      this.retainRefusal(ticket, report, scope);
    } finally {
      release?.();
    }
  }

  private retainRefusal(
    ticket: object | undefined,
    report: VerificationReport,
    scope: VerificationCheckScope = {},
  ): void {
    const identity = ticket === undefined ? undefined : this.ticketIdentities.get(ticket);
    if (ticket !== undefined) {
      this.tickets.delete(ticket);
      this.ticketIdentities.delete(ticket);
    }
    const observed = identity ?? this.options.context();
    if (observed === undefined) return;
    const state = {
      checkout:
        "facts" in observed
          ? observed.facts.checkout
          : verificationCheckout(observed.workspace.root),
      runId: observed.runId,
      candidate: identity?.facts,
      editRevision: scope.editRevision,
    };
    if (this.arrive(report, scope, state, identity?.facts.stagedTreeDigest))
      this.logObserved(observed, report, state);
  }

  // The history is what the pull request's check list reads, and a red result holds a later commit:
  // each addition outside the proof path leaves a line (review on PR #3452).
  private logObserved(
    run: Pick<VerifiedCommitRunContext, "runId" | "correlationId">,
    report: VerificationReport,
    state: CheckState,
  ): void {
    const history = this.historyOf(run.runId);
    this.log(run, "verification-observed", {
      checkCount: history.records.length,
      failedCheckCount: failedVerificationCheckCount(report),
      omittedCount: history.omitted,
      openFailedCheckCount: this.openOn(state).length,
    });
  }

  private recordDiscardedTicket(identity: IssuedTicketIdentity, state: CheckState): void {
    this.log(identity, "verification-discarded", this.discardedFields(identity, state));
  }

  private discardedFields(
    identity: IssuedTicketIdentity,
    state: CheckState,
  ): VerifiedCommitActivityFields {
    return {
      openFailedCheckCount: this.openOn(state).length,
      reason: "verification-stale",
      verificationGeneration: identity.verificationGeneration,
      currentGeneration: this.generation,
    };
  }

  public observeVerification(report: VerificationReport, scope: VerificationCheckScope = {}): void {
    // The run's identity alone is needed to hold a red result; a paused run still owes it.
    const run = this.options.context();
    if (run === undefined) return;
    const state = {
      checkout: verificationCheckout(run.workspace.root),
      runId: run.runId,
      candidate: undefined,
      editRevision: scope.editRevision,
    };
    const red = this.arrive(report, scope, state);
    const live = this.context() !== undefined;
    if (live && report.overallStatus === "passed")
      this.openFailures.recordPassed(report, scope, state);
    if (live || red) this.logObserved(run, report, state);
  }

  private historyOf(runId: string): VerificationCheckHistory {
    return this.checks?.runId === runId ? this.checks.history : EMPTY_VERIFICATION_CHECK_HISTORY;
  }

  private recordCheck(
    runId: string,
    report: VerificationReport,
    stagedTreeDigest?: string,
    packageDir?: string,
  ): void {
    const history = appendVerificationCheck(
      this.historyOf(runId),
      verificationCheckRecord(report, stagedTreeDigest, packageDir),
    );
    this.checks = { runId, history };
  }

  private storeEvidence(evidence: Readonly<Record<string, unknown>>): string {
    const evidenceId = `verification-${sha256Hex(canonicalise(evidence)).slice(0, 40)}`;
    this.options.mutationDeps.evidenceStore.put(evidenceId, JSON.stringify(evidence));
    return evidenceId;
  }

  public async propose(
    message: string,
    signal?: AbortSignal,
  ): Promise<VerifiedCommitResult | undefined> {
    const context = this.context();
    if (context === undefined) return undefined;
    const facts = await this.facts(context);
    const standing = this.proof === undefined ? undefined : this.standing(this.proof);
    const binding = this.binding(context, facts, message, standing?.evidenceId);
    // Two different facts, two words (#3390): no verification of this workspace at all, or a
    // latest verification that did not pass (it failed, or executed nothing). Rehearsal run-16's
    // model read "verification-missing" after a verification it had just watched succeed and gave
    // the delivery up; the proof it lacked was a PASSING latest verification.
    if (standing === undefined) return this.recordMissingProof(context, binding, facts);
    if (!standing.passed && !this.admitsFailedVerification(standing))
      return this.recordRefusedProof(context, binding, standing);
    const verification = standing.proof;
    const proofAgeMs = this.now() - verification.startedAtMs;
    const driftReason = this.proofDriftReason(context, verification, facts);
    if (driftReason !== undefined)
      return this.record(context, binding, "drift", driftReason, { proofAgeMs });
    const messagePolicy = await this.options.messageAllowed(
      message,
      context.workspace,
      context.correlationId,
    );
    if (!messagePolicyAllowed(messagePolicy))
      return this.record(context, binding, "blocked", "message-policy", {
        details: messagePolicyViolationDetails(messagePolicy),
        activity: messagePolicyActivity(messagePolicy),
      });
    if (hasIssueClosingDirective(message))
      return this.record(context, binding, "blocked", "issue-directive");
    return this.prepareProposal(context, facts, binding, message, standing, signal);
  }

  // A candidate held by an earlier red check names that check: "the verification did not pass"
  // said nothing to a person who had just watched a check pass.
  private recordRefusedProof(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    { proof, open, packages }: StandingVerification,
  ): VerifiedCommitResult {
    if (!proof.passed || open.length === 0)
      return this.record(context, binding, "verification-failed", "verification-failed");
    return this.recordHeld(context, binding, open, packages);
  }

  private recordHeld(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    failedChecks: readonly VerificationKind[],
    packages: readonly VerifiedCommitCheckPackage[],
  ): VerifiedCommitResult {
    // Only what the receipt can carry beside these checks: it must never cost the refusal itself.
    // And only whole: a kind with one folder that cannot be named is named without folders.
    const unnamed = new Set(
      packages
        .filter(({ packageDir }) => !isVerifiedCommitCheckFolder(packageDir))
        .map(({ kind }) => kind),
    );
    const named = packages.filter(({ kind }) => failedChecks.includes(kind) && !unnamed.has(kind));
    return this.record(context, binding, "verification-failed", "earlier-check-failed", {
      details: {
        failedChecks,
        ...(named.length === 0 ? {} : { failedCheckPackages: named }),
      },
    });
  }

  // Why a passing proof no longer describes this candidate, or undefined while it still does: the
  // run context moved, the staged candidate moved, or the proof outlived its backstop.
  private proofDriftReason(
    context: VerifiedCommitRunContext,
    verification: VerificationProof,
    facts: VerifiedCommitFacts,
  ): "verification-stale" | "candidate-drift" | undefined {
    if (!contextMatches(context, verification.context)) return "verification-stale";
    if (!this.candidateCurrent(context, verification.facts, facts)) return "candidate-drift";
    if (proofAgeExpired(verification.startedAtMs, this.now())) return "verification-stale";
    return undefined;
  }

  // Full access commits what the human asked for even when the candidate's checks ran red (owner
  // decision 2026-10-30, #3907): the failing evidence stays bound to the commit and its log lines,
  // never presented as a pass. Every other mode keeps a passing verification as the gate.
  private admitsFailedVerification({ proof, open }: StandingVerification): boolean {
    return (
      (proof.failed || proof.unproven || (proof.passed && open.length > 0)) && this.fullAccess()
    );
  }

  private fullAccess(): boolean {
    return this.options.policyAllowsWithoutApproval?.("commit") === true;
  }

  private admitsUntracked(context: VerifiedCommitRunContext, facts: VerifiedCommitFacts): boolean {
    return this.fullAccess() && untrackedOutsideCandidate(context, facts);
  }

  // The verified staged candidate, unchanged. Full access also admits untracked files beside it,
  // whether they lay there while the verification ran (unproven) or a test run left them after it
  // passed (T19's pytest cache): the commit holds the staged tree alone (#3907).
  private candidateCurrent(
    context: VerifiedCommitRunContext,
    verified: VerifiedCommitFacts,
    facts: VerifiedCommitFacts,
  ): boolean {
    if (sameVerifiedCommitFacts(verified, facts)) return true;
    return (
      sameCommitCandidate(verified, facts) &&
      (verified.clean || untrackedOutsideCandidate(context, verified)) &&
      (facts.clean || this.admitsUntracked(context, facts))
    );
  }

  /** Whether the latest passing verification proves nothing because an earlier check is red. */
  public heldByEarlierFailure(): boolean {
    const proof = this.proof;
    if (proof?.passed !== true) return false;
    const { context, facts: candidate, editRevision } = proof;
    return (
      this.openOn({ checkout: candidate.checkout, runId: context.runId, candidate, editRevision })
        .length > 0
    );
  }

  /** The untracked paths a Full-access commit leaves outside, once its verification ran (#3907). */
  public unprovenAdmission(): VerifiedCommitBlockingPaths | undefined {
    const verification = this.proof;
    if (verification?.unproven !== true || !this.fullAccess()) return undefined;
    return verification.facts.blocking;
  }

  private async prepareProposal(
    context: VerifiedCommitRunContext,
    facts: VerifiedCommitFacts,
    binding: VerifiedCommitBinding,
    message: string,
    { proof, passed, namedTargets }: StandingVerification,
    signal: AbortSignal | undefined,
  ): Promise<VerifiedCommitResult | undefined> {
    const awaiting = this.result(binding, "approval-required", "approval-required");
    const read = await readVerifiedCommitReview(
      context,
      awaiting,
      message,
      this.options.execution ?? {},
    );
    if ("incomplete" in read) return this.reviewIncomplete(context, binding, read.incomplete);
    const review = read.review;
    const afterReview = await this.facts(context);
    if (!this.candidateCurrent(context, facts, afterReview))
      return this.record(context, binding, "drift", "candidate-drift");
    if (signal?.aborted === true) return undefined;
    const proposal: VerifiedCommitProposal = {
      binding,
      review,
      // The proposal outlives this call; the call's Git read scope must not.
      context: { ...context, readSession: undefined },
      expiresAtMs: this.now() + GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS,
      checked: {
        checkout: proof.facts.checkout,
        runId: proof.context.runId,
        candidate: proof.facts,
        editRevision: proof.editRevision,
      },
      namedTargets,
      ...(passed ? {} : { verificationFailed: true as const }),
      ...(proof.passed ? {} : { ownRunFailed: true as const }),
      command: commitCommand(context, facts, message),
    };
    this.withdrawProposals();
    this.proposals.set(binding.proposalId, proposal);
    return this.recordProposal(proposal, read.renameCount, signal);
  }

  private recordProposal(
    proposal: VerifiedCommitProposal,
    renameCount: number,
    signal: AbortSignal | undefined,
  ): VerifiedCommitResult | undefined {
    const { context, binding, review } = proposal;
    const covered = this.coveredEvidence(binding);
    const recorded = this.record(context, binding, "approval-required", "approval-required", {
      activity: { ...reviewActivity(review, renameCount), ...covered.activity },
      details: covered.details,
    });
    if (signal?.aborted !== true) return recorded;
    this.proposals.delete(binding.proposalId);
    return undefined;
  }

  private reviewIncomplete(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    cause: VerifiedCommitReviewIncompleteCause,
  ): VerifiedCommitResult {
    const activity = { reviewIncompleteCause: cause };
    return this.record(context, binding, "blocked", "review-incomplete", { activity });
  }

  private binding(
    context: VerifiedCommitRunContext,
    facts: VerifiedCommitFacts,
    message: string,
    evidenceId: string | undefined,
  ): VerifiedCommitBinding {
    return {
      proposalId: mintProposalId("commit"),
      runId: context.runId,
      envelopeDigest: context.envelopeDigest,
      runtimeAuthorityDigest: context.runtimeAuthorityDigest,
      workspaceDigest: context.workspaceDigest,
      repositoryDigest: facts.repositoryDigest,
      baseSha: verifiedBaseObjectId(facts),
      parentSha: verifiedHeadObjectId(facts),
      stagedTreeDigest: facts.stagedTreeDigest,
      verificationEvidenceId: evidenceId ?? "verification-unavailable",
      messageDigest: verifiedCommitMessageDigest(message),
      ...(context.issueBindingDigest === undefined
        ? {}
        : { issueBindingDigest: context.issueBindingDigest }),
    };
  }

  public review(proposalId: string): VerifiedCommitProposal | undefined {
    const proposal = this.proposals.get(proposalId);
    const context = this.context();
    return proposal !== undefined &&
      context !== undefined &&
      approvalRequestIsLive(proposal.binding, proposal.expiresAtMs, this.now()) &&
      contextMatches(context, proposal.context)
      ? proposal
      : undefined;
  }

  public async approve(proposalId: string): Promise<GitDeliveryApprovalClaim | undefined> {
    const proposal = this.review(proposalId);
    if (proposal === undefined || !(await this.current(proposal))) return undefined;
    return this.issueApproval(proposalId)?.approval;
  }

  public issueApproval(proposalId: string): GitDeliveryIssuedApproval | undefined {
    const proposal = this.review(proposalId);
    if (proposal === undefined) return undefined;
    const store = this.options.execution?.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
    const issued = issueApprovalOnce(proposal.binding, () =>
      store.issue({
        binding: approvalBinding(proposal),
        approvedByUserId: GIT_DELIVERY_LOCAL_OPERATOR_ID,
        nowMs: this.now(),
        ttlMs: proposal.expiresAtMs - this.now(),
      }),
    );
    if (issued === undefined) return undefined;
    this.log(proposal.context, "approval", { proposalId, state: "issued" });
    return issued;
  }

  public matchesApproval(proposalId: string, approval?: GitDeliveryApprovalClaim): boolean {
    const proposal = this.review(proposalId);
    if (proposal === undefined) return false;
    const store = this.options.execution?.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
    return approval === undefined
      ? store.matchesCommitBinding(approvalBinding(proposal), this.now())
      : store.matches({ approval, binding: approvalBinding(proposal), nowMs: this.now() });
  }

  public consumeApproval(
    proposalId: string,
    approval?: GitDeliveryApprovalClaim,
  ): object | undefined {
    const proposal = this.review(proposalId);
    if (proposal === undefined) return undefined;
    const checkout = gateKey(proposal.context.workspace.root);
    if (this.checkoutBlock(checkout) !== undefined) return undefined;
    return this.redeemApproval(proposal, approval);
  }

  private redeemApproval(
    proposal: VerifiedCommitProposal,
    approval: GitDeliveryApprovalClaim | undefined,
  ): object | undefined {
    const { proposalId } = proposal.binding;
    const store = this.options.execution?.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
    const claim =
      approval === undefined
        ? store.consumeCommitBinding(approvalBinding(proposal), this.now())
        : store.consume({ approval, binding: approvalBinding(proposal), nowMs: this.now() });
    if (claim?.required !== true) return undefined;
    const lease = {};
    this.executionLeases.set(lease, { proposalId, claim });
    this.log(proposal.context, "approval", { proposalId, state: "consumed" });
    return lease;
  }

  public async executeApproved(
    proposalId: string,
    lease: object,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
  ): Promise<VerifiedCommitResult | undefined> {
    const consumed = this.executionLeases.get(lease);
    const proposal = this.review(proposalId);
    if (consumed?.proposalId !== proposalId || proposal === undefined) {
      this.executionLeases.delete(lease);
      return undefined;
    }
    if (this.executing) return undefined;
    this.executing = true;
    const governed = guardedProposal(proposal, guard);
    try {
      return await this.withCheckout(governed, (checkout) => {
        this.executionLeases.delete(lease);
        return this.executeConsumed(governed, consumed.claim, checkout);
      });
    } catch (error) {
      return this.admissionFailure(governed, error);
    } finally {
      this.executing = false;
    }
  }

  private async current(
    proposal: VerifiedCommitProposal,
    context = proposal.context,
  ): Promise<boolean> {
    const facts = await this.facts(context);
    return (
      (facts.clean || this.admitsUntracked(proposal.context, facts)) &&
      verifiedHeadObjectId(facts) === proposal.binding.parentSha &&
      verifiedBaseObjectId(facts) === proposal.binding.baseSha &&
      facts.stagedTreeDigest === proposal.binding.stagedTreeDigest &&
      facts.repositoryDigest === proposal.binding.repositoryDigest
    );
  }

  public async execute(
    proposalId: string,
    approval: GitDeliveryApprovalClaim | undefined,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
  ): Promise<VerifiedCommitResult | undefined> {
    const proposal = this.review(proposalId);
    if (proposal === undefined || this.executing) return undefined;
    this.executing = true;
    const governed = guardedProposal(proposal, guard);
    try {
      return await this.executeOne(governed, approval);
    } catch (error) {
      return this.admissionFailure(governed, error);
    } finally {
      this.executing = false;
    }
  }

  private admissionFailure(proposal: VerifiedCommitProposal, error: unknown): VerifiedCommitResult {
    this.log(
      proposal.context,
      "execute",
      { state: "failed", ...verifiedCommitErrorFields(error) },
      true,
    );
    return this.contextIsCurrent(proposal.context)
      ? this.record(proposal.context, proposal.binding, "failed", "execution-failed")
      : this.record(proposal.context, proposal.binding, "blocked", "authority-denied");
  }

  // #3384 audit batch 5 item 4 / security review (head 02785dbd): every pre-commit validation that
  // can legitimately BLOCK the commit (staged-tree digest match/drift, unresolved conflict
  // markers) must run before the one-use commit approval is spent — mirrors commitRoutes.ts's own
  // HTTP execute route (message policy, then `conflictMarkerBlockResult`, only THEN
  // `resolveGitDeliveryApprovalRequirement` consumes). A block found here leaves the approval, and
  // the proposal, untouched so the SAME approval can still redeem the SAME proposal once the
  // legitimate blocker clears — no forced re-propose/re-approve round trip for a false block.
  private async preflightBlock(
    proposal: VerifiedCommitProposal,
    context = proposal.context,
  ): Promise<VerifiedCommitResult | undefined> {
    const { binding } = proposal;
    if (!(await this.current(proposal, context)))
      return this.record(context, binding, "drift", "candidate-drift");
    const seams = this.options.execution ?? {};
    const markers = await readStagedConflictMarkerFileCountFor(
      context.workspace,
      seams,
      () => this.now(),
      context.correlationId,
    );
    return markers > 0 ? this.record(context, binding, "blocked", "conflict-markers") : undefined;
  }

  private async executeOne(
    proposal: VerifiedCommitProposal,
    approval: GitDeliveryApprovalClaim | undefined,
  ): Promise<VerifiedCommitResult> {
    const blocked = await this.preflightBlock(proposal);
    if (blocked !== undefined) return blocked;
    return this.withCheckout(proposal, (checkout) =>
      this.consumeAndExecute(proposal, approval, checkout),
    );
  }

  private withCheckout(
    proposal: VerifiedCommitProposal,
    execute: (
      checkout: VerifiedCommitCheckout,
    ) => Promise<VerifiedCommitResult> | VerifiedCommitResult,
  ): Promise<VerifiedCommitResult> {
    const { context, binding } = proposal;
    const reserve = this.options.reserveCheckoutMutation;
    return withReservedCodingCheckout(context.workspace.root, reserve, async (admitted, root) => {
      const key = gateKey(root);
      const block = admitted ? this.checkoutBlock(key) : "checkout-busy";
      const release = block === undefined ? this.openFailures.admitCommit(key) : undefined;
      if (release === undefined)
        return this.record(context, binding, "blocked", block ?? "checkout-busy");
      try {
        return await execute({
          context: { ...context, workspace: { ...context.workspace, root } },
          claimHeld: reserve !== undefined,
        });
      } finally {
        release();
      }
    });
  }

  private consumeAndExecute(
    proposal: VerifiedCommitProposal,
    approval: GitDeliveryApprovalClaim | undefined,
    checkout: VerifiedCommitCheckout,
  ): Promise<VerifiedCommitResult> | VerifiedCommitResult {
    const { context, binding } = proposal;
    if (!this.contextIsCurrent(context))
      return this.record(context, binding, "blocked", "authority-denied");
    if (this.options.policyAllowsWithoutApproval?.("commit") === true) {
      this.log(context, "approval", {
        proposalId: binding.proposalId,
        state: "policy-authorized",
        ...(proposal.verificationFailed === true
          ? { passed: false, verificationEvidenceId: binding.verificationEvidenceId }
          : {}),
      });
      return this.executeConsumed(proposal, { required: false }, checkout);
    }
    const lease = this.redeemApproval(proposal, approval);
    const claim = lease === undefined ? undefined : this.executionLeases.get(lease)?.claim;
    if (lease !== undefined) this.executionLeases.delete(lease);
    if (claim === undefined) return this.record(context, binding, "blocked", "approval-invalid");
    return this.executeConsumed(proposal, claim, checkout);
  }

  private async executeConsumed(
    proposal: VerifiedCommitProposal,
    claim: GitDeliveryApprovalRequirement,
    checkout: VerifiedCommitCheckout,
  ): Promise<VerifiedCommitResult> {
    const { context, binding } = proposal;
    // Re-checked here (not only in executeOne) because executeApproved's already-consumed lease
    // reaches this method directly — this is that path's only preflight, and a race between the
    // caller's own checks and this call still gets one last live look at the reserved checkout.
    const blocked = await this.preflightBlock(proposal, checkout.context);
    if (blocked !== undefined) return blocked;
    if (!this.proposalIsCurrent(proposal))
      return this.record(context, binding, "blocked", "authority-denied");
    const refused = this.refusedAtExecution(proposal, claim);
    if (refused !== undefined) return refused;
    this.proposals.delete(binding.proposalId);
    this.proof = undefined;
    // Review finding (comment 3941793530, #3384 audit): the write-ahead recovery-required marker
    // is a hard PRECONDITION of the Git mutation, not a best-effort log line. Previously this
    // called `record()` and discarded its result, so a persistence failure here still fell through
    // to `mutate()` — the commit could land with no durable recovery-required receipt for
    // `reconcile()` to find after a crash. Now a failed write-ahead persist stops before the
    // effect and returns the closed result directly; the approval stays spent, same as any other
    // post-preflight block (no restore/re-issue — it is already a one-use claim).
    const notRecorded = this.recordWriteAhead(context, binding);
    if (notRecorded !== undefined) return notRecorded;
    return await this.mutate(proposal, claim, checkout);
  }

  // The gates before the write-ahead. Only Full access admits a failed or held verification, so a
  // mode lowered after the proposal turns the red checks back into the gate, whatever approval
  // reached this point.
  private refusedAtExecution(
    proposal: VerifiedCommitProposal,
    claim: GitDeliveryApprovalRequirement,
  ): VerifiedCommitResult | undefined {
    const { context, binding, verificationFailed, ownRunFailed } = proposal;
    const fullAccess = this.fullAccess();
    if (!fullAccess && !claim.required)
      return this.record(context, binding, "blocked", "approval-invalid");
    // A proposal whose own run failed keeps that word; the open checks name a passing one's hold.
    const held = !fullAccess && ownRunFailed === true ? undefined : this.refusedForRed(proposal);
    if (held !== undefined || fullAccess) return held;
    return verificationFailed === true
      ? this.record(context, binding, "verification-failed", "verification-failed")
      : undefined;
  }

  // The red checks that stop this commit now. Full access goes on only while the bound evidence
  // names every one of them; a new one needs a new proposal.
  private stoppingChecks({
    checked,
    namedTargets,
  }: VerifiedCommitProposal): StoppingChecks | undefined {
    const checks = this.openOn(checked);
    if (checks.length === 0) return undefined;
    const targets = this.openFailures.openTargets(checked);
    if (this.fullAccess() && targets.every((target) => namedTargets.includes(target)))
      return undefined;
    return { checks, packages: this.openFailures.openPackages(checked) };
  }

  private refusedForRed(proposal: VerifiedCommitProposal): VerifiedCommitResult | undefined {
    const stopped = this.stoppingChecks(proposal);
    if (stopped === undefined) return undefined;
    return this.recordHeld(proposal.context, proposal.binding, stopped.checks, stopped.packages);
  }

  private proposalIsCurrent({ context, binding }: VerifiedCommitProposal): boolean {
    return this.contextIsCurrent(context) && this.review(binding.proposalId) !== undefined;
  }

  private recordWriteAhead(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
  ): VerifiedCommitResult | undefined {
    const result = this.result(binding, "recovery-required", "execution-uncertain");
    if (
      !this.persist(
        context,
        binding,
        "recovery-required",
        "execution-uncertain",
        result,
        "pre-effect",
      )
    )
      return result;
    // The marker is the write-ahead, not an outcome: logged as a "result" it showed every
    // successful commit as recovery-required first (coding runs 26 and 27, F80). The terminal result
    // follows from `record()`; reconcile() reads the persisted marker, never this line.
    this.log(context, "write-ahead", {
      state: "recovery-required",
      reason: "execution-uncertain",
      proposalId: binding.proposalId,
      stagedTreeDigest: binding.stagedTreeDigest,
    });
    return undefined;
  }

  private async mutate(
    proposal: VerifiedCommitProposal,
    claim: GitDeliveryApprovalRequirement,
    checkout: VerifiedCommitCheckout,
  ): Promise<VerifiedCommitResult> {
    const { context, binding } = proposal;
    // A red result can arrive while Git prepares the commit: read again at the ref update itself.
    // Checks and folders of that one instant: later results must not rewrite why it stopped.
    let stopped: StoppingChecks | undefined;
    try {
      const result = await executeGovernedMutation(
        proposal.command,
        claim,
        checkout.context.workspace,
        this.options.mutationDeps,
        {
          ...this.options.execution,
          checkoutClaimHeld: checkout.claimHeld ? true : undefined,
          signal: context.signal,
          ...(context.readSession === undefined ? {} : { readSession: context.readSession }),
          beforeCommitRefUpdate: () => {
            stopped = this.stoppingChecks(proposal);
            return (
              stopped === undefined &&
              this.contextIsCurrent(context) &&
              approvalRequestIsLive(binding, proposal.expiresAtMs, this.now())
            );
          },
          snapshotReader: () =>
            readGitRawWorktreeSnapshotAtHead(
              runtimeGitReadDeps(checkout.context, this.options.execution ?? {}),
            ),
        },
        context.correlationId,
      );
      if (stopped !== undefined && result.outcome.status !== "succeeded")
        return this.recordHeld(context, binding, stopped.checks, stopped.packages);
      return this.recordKernelResult(context, binding, result);
    } catch (error) {
      this.log(context, "execute", { state: "failed", ...verifiedCommitErrorFields(error) }, true);
      return this.record(context, binding, "recovery-required", "execution-uncertain");
    }
  }

  private recordKernelResult(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    result: GitMutationLifecycleResult,
  ): VerifiedCommitResult {
    const headSha =
      result.outcome.status === "succeeded" ? result.outcome.executionResult.externalId : undefined;
    if (result.outcome.status === "succeeded" && headSha === undefined)
      return this.record(context, binding, "recovery-required", "execution-uncertain");
    const covered = headSha === undefined ? undefined : this.coveredEvidence(binding);
    return this.record(context, binding, kernelStatus(result), kernelReason(result), {
      headSha,
      details: covered?.details ?? kernelDetails(result),
      activity: { ...signingActivity(result), ...covered?.activity },
    });
  }

  // The proposal and the receipt of the commit both carry the checks (FU-1221-37.1). A receipt is
  // stored in a column of bounded size, so a list too long for it is left out whole: a cut list
  // would claim less than passed, and an unstored receipt would report a made commit as uncertain.
  // The Activity Log counts what was left out.
  private coveredEvidence(binding: VerifiedCommitBinding): {
    readonly details: Pick<VerifiedCommitResult, "coveredChecks">;
    readonly activity: Pick<VerifiedCommitActivityFields, "coveredChecksOmittedCount">;
  } {
    const covered = this.covered.list(binding.runId, binding.stagedTreeDigest);
    if (covered.length === 0) return { details: {}, activity: {} };
    return JSON.stringify(covered).length <= MAX_COVERED_CHECKS_LENGTH
      ? { details: { coveredChecks: covered }, activity: {} }
      : { details: {}, activity: { coveredChecksOmittedCount: covered.length } };
  }

  private contextIsCurrent(context: VerifiedCommitRunContext): boolean {
    const current = this.context();
    return current !== undefined && contextMatches(current, context);
  }

  // No proof at all has three causes that need different next steps (#3610): an unstaged or
  // untracked part of the change, which no verification can prove until it is staged; unsaved editor
  // buffers, which staging cannot resolve (review on #3611); and a clean staged candidate nobody
  // verified yet. Naming the first as "verification-missing" sent the model back to a verification
  // that answered candidate-not-staged, round and round. The cause comes from the same read's
  // blocking paths, never from the combined clean flag. Full access admits untracked files beside a
  // staged candidate, so there they leave only the verification missing (#3907, lab T17).
  private recordMissingProof(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    facts: VerifiedCommitFacts,
  ): VerifiedCommitResult {
    const blocking = facts.blocking;
    if (this.admitsUntracked(context, facts))
      return this.record(context, binding, "verification-failed", "verification-missing");
    if (blocking !== undefined && blocking.unstagedCount + blocking.untrackedCount > 0)
      return this.record(context, binding, "verification-failed", "candidate-not-staged");
    if (!context.buffersClean()) return this.record(context, binding, "blocked", "buffers-dirty");
    return this.record(context, binding, "verification-failed", "verification-missing");
  }

  private record(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    status: VerifiedCommitStatus,
    reason: VerifiedCommitReason,
    { headSha, details = {}, activity = {}, proofAgeMs }: VerifiedCommitRecordExtras = {},
  ): VerifiedCommitResult {
    const result = this.result(binding, status, reason, headSha, details);
    if (!this.persist(context, binding, status, reason, result))
      return this.result(binding, "recovery-required", "execution-uncertain");
    this.log(context, "result", {
      ...activity,
      state: status,
      reason,
      proposalId: binding.proposalId,
      stagedTreeDigest: binding.stagedTreeDigest,
      ...(proofAgeMs === undefined ? {} : { proofAgeMs }),
      ...(result.violations === undefined
        ? {}
        : { violations: result.violations, violationCount: result.violations.length }),
    });
    return result;
  }

  // #3384 audit batch 5 item 5 / security review (head 02785dbd): a `VerifiedCommitBinding` is
  // frozen at propose time (runtime-authority/workspace digests captured once); today nothing
  // mutates those columns post-insert, so a stale-proposal persistence failure is latent, but a
  // throw from `snapshots.recordVerifiedCommit` must never escape `record()` uncaught — every
  // caller (including the recovery path inside `mutate`'s catch block and `admissionFailure`)
  // relies on `record()` never throwing. Fails closed to a recovery-required result instead of an
  // unhandled rejection out of execute()/executeApproved(), with a body-free diagnostic line
  // (existing catalogued `op`, closed `errorKind`, the run's correlationId) an operator can read
  // from the activity log per AGENTS.md §8.
  //
  // `effectPhase` (review finding, comment 3941793530) distinguishes, in that same log line,
  // whether the failed write was `recordWriteAhead`'s pre-effect marker — where the caller must
  // treat `false` as a hard stop, since the Git mutation has not run yet and never will for this
  // attempt — from every other, post-effect call (a terminal result after the mutation ran, a
  // pre-mutation block/drift, or a `reconcile()` receipt): those already fail closed to
  // recovery-required and the mutation, if any, has already happened.
  private persist(
    context: VerifiedCommitRunContext,
    binding: VerifiedCommitBinding,
    status: VerifiedCommitStatus,
    reason: VerifiedCommitReason,
    result: VerifiedCommitResult,
    effectPhase: "pre-effect" | "post-effect" = "post-effect",
  ): boolean {
    try {
      this.options.snapshots.recordVerifiedCommit(result);
      return true;
    } catch (error) {
      this.log(
        context,
        "persist-failed",
        {
          proposalId: binding.proposalId,
          attemptedStatus: status,
          attemptedReason: reason,
          effectPhase,
          ...verifiedCommitErrorFields(error),
        },
        true,
      );
      return false;
    }
  }

  private result(
    binding: VerifiedCommitBinding,
    status: VerifiedCommitStatus,
    reason: VerifiedCommitReason,
    headSha?: string,
    details: VerifiedCommitRecordExtras["details"] = {},
  ): VerifiedCommitResult {
    // reconcile() makes the receipt of a made commit from an uncertain one, so every uncertain
    // receipt carries the checks.
    const held = status === "recovery-required" ? this.coveredEvidence(binding).details : {};
    return {
      schemaVersion: "1",
      ...binding,
      ...held,
      ...details,
      status,
      reason,
      recordedAt: new Date(this.now()).toISOString(),
      ...(headSha === undefined ? {} : { headSha, committedTreeDigest: binding.stagedTreeDigest }),
    };
  }

  private log(
    context: VerifiedCommitLogContext,
    phase: VerifiedCommitActivityPhase,
    extra: VerifiedCommitActivityFields,
    failed = false,
  ): void {
    logVerifiedCommit(this.options.execution?.activityLog, context, phase, extra, failed);
  }

  private withdrawProposals(): void {
    for (const proposal of this.proposals.values()) withdrawApprovalRequest(proposal.binding);
    this.proposals.clear();
  }

  public invalidate(): void {
    this.generation += 1;
    this.executionLeases = new WeakMap();
    this.tickets = new WeakMap();
    this.proof = undefined;
    this.withdrawProposals();
  }

  public async reconcile(): Promise<VerifiedCommitResult | undefined> {
    const context = this.context();
    if (context === undefined) return undefined;
    const receipt = this.options.snapshots.get(context.runId)?.verifiedCommitResult;
    if (receipt?.status !== "recovery-required") return receipt;
    const recovered = await reconcileVerifiedCommit(receipt, context, this.options.execution ?? {});
    // Same fail-closed persistence guard as `record()` (#3384 audit batch 5 item 5): a frozen
    // binding whose reconciled outcome can no longer be persisted must not throw out of a public
    // API — it degrades to the same closed recovery-required result instead.
    if (!this.persist(context, recovered, recovered.status, recovered.reason, recovered))
      return this.result(recovered, "recovery-required", "execution-uncertain");
    this.log(context, "reconcile", { state: recovered.status, proposalId: recovered.proposalId });
    return recovered;
  }
}

const NO_BLOCKING_PATHS: VerifiedCommitBlockingPaths = Object.freeze({
  unstagedCount: 0,
  untrackedCount: 0,
  unstaged: [],
  untracked: [],
});

export function createVerifiedCommitService(
  options: VerifiedCommitServiceOptions,
): VerifiedCommitService {
  return new VerifiedCommitController(options);
}
