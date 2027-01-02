// Public type contracts for the governed Git delivery surface (Issue #471, Epic #470).
// Ownership: git-delivery domain. Disjoint from workflow-handoff.ts (one-shot agent invocation)
// and editor-agent.ts (editor bridge). Leaf-package rules (ADR-0019): pure types and frozen
// const tables only. No IO, no clock, no crypto, no randomness. Opaque hex hashes are produced
// by callers (sha256Hex in stableId.ts or equivalent). Relative imports end in ".js".
//
// This is the CORE atom module for the git-delivery surface. It imports NOTHING from its two
// siblings (git-delivery-policy.ts / git-delivery-provider.ts). The siblings import FROM here, so
// the dependency graph is a one-directional DAG with no cycles (verified by arch:check). The only
// internal helpers come from workflow-handoff (approval shape) and git-repository (Git identity);
// both are legal intra-package relative imports.

import { isApprovalTokenShape } from "./workflow-handoff.js";
import { isGitObjectId } from "./git-repository.js";

export const GIT_DELIVERY_SCHEMA_VERSION = "1" as const;

// ─── Action kinds ─────────────────────────────────────────────────────────────

export type GitDeliveryActionKind =
  | "branch-create"
  | "branch-switch"
  | "stage"
  | "unstage"
  | "commit"
  | "push"
  | "pr-create"
  | "pr-update"
  | "pr-description-apply"
  | "pr-mark-ready"
  | "merge"
  | "abort"
  | "recovery";

export const GIT_DELIVERY_ACTION_KINDS: readonly GitDeliveryActionKind[] = [
  "branch-create",
  "branch-switch",
  "stage",
  "unstage",
  "commit",
  "push",
  "pr-create",
  "pr-update",
  "pr-description-apply",
  "pr-mark-ready",
  "merge",
  "abort",
  "recovery",
] as const;

// ─── Risk taxonomy ────────────────────────────────────────────────────────────
// AC2: severity is DATA, never inferred from kind names or shell arguments.
// Read GIT_DELIVERY_RISK_CLASS_SEVERITY[riskClass] to compare severity numerically.

export type GitDeliveryRiskClass =
  "local-mutation" | "publish" | "protected-or-merge" | "recovery-or-rewrite";

export const GIT_DELIVERY_RISK_CLASSES: readonly GitDeliveryRiskClass[] = [
  "local-mutation",
  "publish",
  "protected-or-merge",
  "recovery-or-rewrite",
] as const;

// Ordinal severity. Higher ordinal = higher risk. Never compare ordinals by action name string.
// Object.freeze (KEIKO-0879): the `Readonly<Record<...>>` annotation is compile-time only.
export const GIT_DELIVERY_RISK_CLASS_SEVERITY: Readonly<Record<GitDeliveryRiskClass, number>> =
  Object.freeze({
    "local-mutation": 1,
    publish: 2,
    "protected-or-merge": 3,
    "recovery-or-rewrite": 4,
  } as const);

// Default risk class per action kind. Keys are ordered to match GIT_DELIVERY_ACTION_KINDS exactly.
// Unknown kinds (post-deserialization) default to the highest class via gitDeliveryDefaultRiskClass
// — this table covers all known kinds exactly.
// Object.freeze (KEIKO-0879): the `Readonly<Record<...>>` annotation is compile-time only.
export const GIT_DELIVERY_ACTION_RISK_DEFAULTS: Readonly<
  Record<GitDeliveryActionKind, GitDeliveryRiskClass>
> = Object.freeze({
  "branch-create": "local-mutation",
  "branch-switch": "local-mutation",
  stage: "local-mutation",
  unstage: "local-mutation",
  commit: "local-mutation",
  push: "publish",
  "pr-create": "protected-or-merge",
  "pr-update": "protected-or-merge",
  "pr-description-apply": "protected-or-merge",
  "pr-mark-ready": "protected-or-merge",
  merge: "protected-or-merge",
  abort: "local-mutation",
  recovery: "recovery-or-rewrite",
} as const);

// ─── Per-kind resolved inputs (discriminated union) ─────────────────────────────
// Each member is a separate readonly interface. Only fields semantically required for that kind
// appear — no kind leaks another kind's fields.

export interface GitDeliveryBranchCreateInputs {
  readonly kind: "branch-create";
  readonly branchName: string;
  readonly baseBranchName: string;
  readonly startPointRefHash: string; // opaque commit SHA
  /**
   * `revision` when the new branch starts at a commit, a remote-tracking branch or a detached HEAD
   * rather than at a local branch: `baseBranchName` then only labels the start point for display.
   */
  readonly startPointKind?: "revision" | undefined;
}

// A local checkout of an EXISTING branch (no new ref is created — that is branch-create). Carries the
// target branch name in the clear, consistent with the snapshot's branch-name policy.
export interface GitDeliveryBranchSwitchInputs {
  readonly kind: "branch-switch";
  readonly branchName: string;
}

export interface GitDeliveryStageInputs {
  readonly kind: "stage";
  readonly pathCount: number; // count only — no raw paths in the contract layer
  readonly includesUntracked: boolean;
}

export interface GitDeliveryUnstageInputs {
  readonly kind: "unstage";
  readonly pathCount: number;
}

export interface GitDeliveryCommitInputs {
  readonly kind: "commit";
  readonly messageByteLength: number; // length, not content
  readonly stagedPathCount: number;
  readonly allowEmptyCommit: boolean;
}

export interface GitDeliveryPushInputs {
  readonly kind: "push";
  // The head commit a caller previewed/approved before this push was dispatched. Mandatory (#3394
  // review, finding 1): the interactive route used to accept a branch-name-only push with no pinned
  // commit at all; every push now carries the exact object id the approval was minted against, so an
  // approval can never be silently redeemed against a branch that has since moved.
  readonly verifiedCommitSha: string;
  readonly sourceBranchName: string;
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  readonly forcePush: boolean;
  readonly setUpstreamTracking: boolean;
}

export interface GitDeliveryPrCreateInputs {
  readonly kind: "pr-create";
  // PR analogue of GitDeliveryPushInputs.verifiedCommitSha above (#3394 review, finding 2): the head
  // commit a caller previewed/approved. Mandatory for the same reason and for evidence/risk
  // projection parity with push.
  readonly verifiedCommitSha: string;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly titleByteLength: number;
  readonly bodyByteLength: number;
  readonly isDraft: boolean;
}

export interface GitDeliveryPrUpdateInputs {
  readonly kind: "pr-update";
  readonly verifiedCommitSha: string;
  readonly prExternalId: string; // opaque provider-assigned ID
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly titleByteLength: number;
  readonly bodyByteLength: number;
  readonly convertToDraft: boolean;
  readonly convertFromDraft: boolean;
}

// #3399 (epic #3384 correction 4): a body-only managed-description apply, deliberately a separate
// action kind from "pr-update" so the policy-pack layer can hold a distinct decision for it — title,
// base, and draft-state are never part of this kind's inputs, matching the body-only command the
// gateway dispatches.
export interface GitDeliveryPrDescriptionApplyInputs {
  readonly kind: "pr-description-apply";
  readonly prExternalId: string; // opaque provider-assigned ID
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly finalBodyByteLength: number;
}

// #3389 (epic #3384 correction 7): the draft->ready transition, deliberately a separate action kind
// from "pr-update" so the transition is approval-gated to a dedicated `pr-mark-ready` claim and never
// widened to a title/body/base mutation. The bound facts are exactly the ones re-checked immediately
// before the transition executes: the exact commit SHAs the approval was minted against (a mismatch
// against the live PR is drift), a digest over the readiness snapshot that justified the proposal, the
// invariant that the PR was observed as a draft at mint time, and a digest over the transition payload
// itself so a claim minted for one PR revision can never be redeemed against a different one.
export interface GitDeliveryPrMarkReadyInputs {
  readonly kind: "pr-mark-ready";
  readonly prExternalId: string; // opaque provider-assigned ID
  readonly headSha: string; // opaque commit SHA, re-verified immediately before execution
  readonly baseSha: string; // opaque commit SHA, re-verified immediately before execution
  readonly readinessDigest: string;
  readonly currentDraftState: boolean; // must be true (still draft) for the transition to apply
  readonly transitionPayloadDigest: string;
}

export type GitDeliveryMergeStrategyHint =
  "squash" | "rebase" | "merge-commit" | "provider-default";

export const GIT_DELIVERY_MERGE_STRATEGY_HINTS: readonly GitDeliveryMergeStrategyHint[] = [
  "squash",
  "rebase",
  "merge-commit",
  "provider-default",
] as const;

export interface GitDeliveryMergeInputs {
  readonly kind: "merge";
  readonly prExternalId: string;
  readonly mergeStrategyHint: GitDeliveryMergeStrategyHint;
  readonly deleteBranchAfterMerge: boolean;
}

export type GitDeliveryAbortableOperation =
  "merge" | "rebase" | "cherry-pick" | "revert" | "bisect";

export const GIT_DELIVERY_ABORTABLE_OPERATIONS: readonly GitDeliveryAbortableOperation[] = [
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "bisect",
] as const;

export interface GitDeliveryAbortInputs {
  readonly kind: "abort";
  readonly operationToAbort: GitDeliveryAbortableOperation;
  readonly preserveIndexChanges: boolean;
}

export type GitDeliveryRecoveryStrategyHint =
  "soft-reset" | "mixed-reset" | "stash-and-reset" | "restore-index";

export const GIT_DELIVERY_RECOVERY_STRATEGY_HINTS: readonly GitDeliveryRecoveryStrategyHint[] = [
  "soft-reset",
  "mixed-reset",
  "stash-and-reset",
  "restore-index",
] as const;

// Recovery's elevated-approval requirement is expressed by policyDecision / approvalRequirement on
// the envelope, NOT by an operator-approval token in the inputs.
export interface GitDeliveryRecoveryInputs {
  readonly kind: "recovery";
  readonly recoveryStrategyHint: GitDeliveryRecoveryStrategyHint;
  readonly targetRefHash: string; // opaque commit SHA
  readonly affectedPathCount: number;
}

// The discriminated union. Exhaustive on kind.
export type GitDeliveryResolvedInputs =
  | GitDeliveryBranchCreateInputs
  | GitDeliveryBranchSwitchInputs
  | GitDeliveryStageInputs
  | GitDeliveryUnstageInputs
  | GitDeliveryCommitInputs
  | GitDeliveryPushInputs
  | GitDeliveryPrCreateInputs
  | GitDeliveryPrUpdateInputs
  | GitDeliveryPrDescriptionApplyInputs
  | GitDeliveryPrMarkReadyInputs
  | GitDeliveryMergeInputs
  | GitDeliveryAbortInputs
  | GitDeliveryRecoveryInputs;

// ─── Approval-intent model ──────────────────────────────────────────────────────
// Discriminated on `required`. Reuses isApprovalTokenShape (workflow-handoff.ts).

export interface GitDeliveryApprovalNotRequired {
  readonly required: false;
}

export interface GitDeliveryApprovalGranted {
  readonly required: true;
  // Hash of the approval token, not the token itself. Validated by isApprovalTokenShape (64-hex).
  readonly approvalTokenHash: string;
  readonly approvedByUserId: string;
  readonly approvedAtMs: number;
  readonly expiresAtMs?: number | undefined;
}

export type GitDeliveryApprovalRequirement =
  GitDeliveryApprovalNotRequired | GitDeliveryApprovalGranted;

export interface GitDeliveryApprovalClaim {
  readonly schemaVersion: typeof GIT_DELIVERY_SCHEMA_VERSION;
  readonly approvalId: string;
  readonly approvalToken: string;
}

export type GitDeliveryApprovalRequest = GitDeliveryApprovalNotRequired | GitDeliveryApprovalClaim;

// ─── Provider capability (owned here per ADR-0019 cycle-break) ───────────────────
// Owned by the core atom so both policy.ts (constraint) and provider.ts (descriptor) can import it
// without a cycle.

export type GitDeliveryProviderCapability =
  "branch-protection" | "draft-pr" | "required-checks" | "merge-queue" | "protected-branch-delete";

export const GIT_DELIVERY_PROVIDER_CAPABILITIES: readonly GitDeliveryProviderCapability[] = [
  "branch-protection",
  "draft-pr",
  "required-checks",
  "merge-queue",
  "protected-branch-delete",
] as const;

// ─── Typed branch patterns (AC3 — structured data, not parsed strings) ───────────
// Closed match set: exact, prefix. Glob is intentionally EXCLUDED to keep the leaf parse-free
// (documented in ADR-0058).

export type GitDeliveryBranchMatchKind = "exact" | "prefix";

export const GIT_DELIVERY_BRANCH_MATCH_KINDS: readonly GitDeliveryBranchMatchKind[] = [
  "exact",
  "prefix",
] as const;

export interface GitDeliveryBranchPattern {
  readonly matchKind: GitDeliveryBranchMatchKind;
  readonly value: string;
}

export interface GitDeliveryBranchPatternConstraint {
  readonly kind: "branch-pattern";
  readonly patterns: readonly GitDeliveryBranchPattern[];
}

// The DENY mirror of `branch-pattern`: the action is blocked when the policy target MATCHES any
// pattern, and permitted otherwise. `branch-pattern` can only express "these namespaces and nothing
// else", which forces a pack that wants to protect the shared integration branches to enumerate every
// branch namespace the user is allowed to touch — an allow-list of the pack author's own naming
// convention, imposed on repositories that never adopted it. This constraint states the protection
// directly, so the shared branches stay denied (blockReason `protected-branch`) while an ordinary
// branch is unaffected. Both kinds reuse GitDeliveryBranchPattern and gitDeliveryBranchNameMatchesAny,
// so there is exactly ONE branch-matching implementation. An UNKNOWN target fails closed (blocked):
// a target that cannot be read cannot be proven unprotected.
export interface GitDeliveryProtectedBranchConstraint {
  readonly kind: "protected-branch";
  readonly patterns: readonly GitDeliveryBranchPattern[];
}

export interface GitDeliveryProviderCapabilityConstraint {
  readonly kind: "provider-capability";
  readonly capability: GitDeliveryProviderCapability;
}

// A genuine ceiling: actions whose default risk class severity EXCEEDS maxRiskClass are out of
// bounds. (Replaces the misnamed/circular "min-risk-class" constraint.)
export interface GitDeliveryRiskClassCeilingConstraint {
  readonly kind: "risk-class-ceiling";
  readonly maxRiskClass: GitDeliveryRiskClass;
}

export type GitDeliveryConstraint =
  | GitDeliveryBranchPatternConstraint
  | GitDeliveryProtectedBranchConstraint
  | GitDeliveryProviderCapabilityConstraint
  | GitDeliveryRiskClassCeilingConstraint;

export type GitDeliveryNonEmptyConstraints = readonly [
  GitDeliveryConstraint,
  ...GitDeliveryConstraint[],
];

// ─── Policy decision ────────────────────────────────────────────────────────────

export type GitDeliveryBlockReason =
  | "policy-pack-blocked"
  // The server-owned accepted-run Authority Envelope denied an operation after the governed
  // lifecycle had already started (for example, continuity changed immediately before dispatch).
  // This is distinct from a repository policy-pack denial: both are policy-forbidden retrospective
  // outcomes, but only this code proves that no remote process was permitted to start.
  | "authority-denied"
  | "checkout-busy"
  | "protected-branch"
  | "provider-capability-absent"
  | "approval-expired"
  // KEIKO-0147: the approval is valid and unexpired but the user who granted it is not in the
  // decision's requiredApprovers set. Distinct from "approval-expired" so operators can tell a
  // stale approval apart from an unauthorized approver.
  | "approver-not-authorized"
  | "risk-class-ceiling"
  // KEIKO-0154: the merge command carried an expectedHeadRefHash and the readiness re-read of the
  // provider PR head disagreed (or the command omitted the guard entirely — fail-closed). Distinct
  // from the generic providerError so the head-raced case surfaces its own operator message.
  | "head-hash-mismatch"
  | "no-applicable-rule"; // fail-closed when neither level has a rule or defaultRule

export const GIT_DELIVERY_BLOCK_REASONS: readonly GitDeliveryBlockReason[] = [
  "policy-pack-blocked",
  "authority-denied",
  "checkout-busy",
  "protected-branch",
  "provider-capability-absent",
  "approval-expired",
  "approver-not-authorized",
  "risk-class-ceiling",
  "head-hash-mismatch",
  "no-applicable-rule",
] as const;

export type GitDeliveryMergeBlockReason =
  | "checks-failing"
  | "approvals-missing"
  | "conflicts"
  | "branch-protection"
  | "merge-queue-position"
  | "provider-policy";

export const GIT_DELIVERY_MERGE_BLOCK_REASONS: readonly GitDeliveryMergeBlockReason[] = [
  "checks-failing",
  "approvals-missing",
  "conflicts",
  "branch-protection",
  "merge-queue-position",
  "provider-policy",
] as const;

export type GitDeliveryPolicyDecision =
  | { readonly outcome: "allowed" }
  | { readonly outcome: "blocked"; readonly reason: GitDeliveryBlockReason }
  | {
      readonly outcome: "approval-gated";
      readonly requiredApprovers: readonly string[];
      readonly constraints?: GitDeliveryNonEmptyConstraints | undefined;
    }
  | { readonly outcome: "constrained"; readonly constraints: GitDeliveryNonEmptyConstraints };

// ─── Preview and result (content-free) ──────────────────────────────────────────
// Content-free preview descriptor: counts, flags, affected branch name only. Never carries diff
// content, file paths, secrets, or command strings.

export interface GitDeliveryActionPreview {
  readonly schemaVersion: typeof GIT_DELIVERY_SCHEMA_VERSION;
  readonly affectedBranchName?: string | undefined;
  readonly estimatedFileCount?: number | undefined;
  readonly estimatedBytesDelta?: number | undefined;
  readonly wouldCreateRemoteBranch: boolean;
  readonly wouldTriggerChecks: boolean;
}

export type GitDeliveryExecutionOutcome = "succeeded" | "failed" | "aborted" | "partial";

export const GIT_DELIVERY_EXECUTION_OUTCOMES: readonly GitDeliveryExecutionOutcome[] = [
  "succeeded",
  "failed",
  "aborted",
  "partial",
] as const;

export type GitDeliveryExecutionErrorCode =
  | "provider-rejected"
  | "network-failure"
  | "conflict"
  | "precondition-failed"
  | "switch-overwrite"
  | "signature-failed"
  | "timeout"
  | "internal-error";

export const GIT_DELIVERY_EXECUTION_ERROR_CODES: readonly GitDeliveryExecutionErrorCode[] = [
  "provider-rejected",
  "network-failure",
  "conflict",
  "precondition-failed",
  "switch-overwrite",
  "signature-failed",
  "timeout",
  "internal-error",
] as const;

export interface GitDeliveryPartialDetail {
  readonly attemptedUnitCount: number;
  readonly succeededUnitCount: number;
}

// How a governed commit decided about signing (ADR-0006), one source for the type, the guard and the
// log vocabularies. `configured` signs because Git's effective `commit.gpgsign` is true;
// `required-by-branch-protection` signs because the trusted branch-protection read says the target
// branch requires signatures although `commit.gpgsign` is not true; `not-configured` commits as Git
// itself would, unsigned; `not-configured-protection-unavailable` is the same unsigned commit made
// while the branch-protection read could not answer (unknown is never "required", but the log says
// the verdict was missing); `unknown-fail-closed` could not read a trustworthy value and therefore
// attempts to sign.
export const GIT_COMMIT_SIGNING_DECISIONS = [
  "configured",
  "required-by-branch-protection",
  "not-configured",
  "not-configured-protection-unavailable",
  "unknown-fail-closed",
] as const;
export type GitCommitSigningDecision = (typeof GIT_COMMIT_SIGNING_DECISIONS)[number];

// Why the `commit.gpgsign` read yielded no usable answer (closed, body-free).
export const GIT_COMMIT_SIGNING_READ_FAILURES = [
  "timeout",
  "cancelled",
  "denied",
  "spawn",
  "truncated",
  "exit",
  "malformed",
] as const;
export type GitCommitSigningReadFailure = (typeof GIT_COMMIT_SIGNING_READ_FAILURES)[number];

/**
 * A closed note on a success the person should still see: `recorded-despite-late-error` means the
 * commit is on the branch although Git reported a late error after writing the ref.
 */
export const GIT_DELIVERY_EXECUTION_NOTES = ["recorded-despite-late-error"] as const;
export type GitDeliveryExecutionNote = (typeof GIT_DELIVERY_EXECUTION_NOTES)[number];

export interface GitDeliveryExecutionResult {
  readonly schemaVersion: typeof GIT_DELIVERY_SCHEMA_VERSION;
  readonly outcome: GitDeliveryExecutionOutcome;
  readonly durationMs: number;
  // Opaque provider-assigned external ID (e.g. PR number, commit SHA) — never raw output.
  readonly externalId?: string | undefined;
  readonly errorCode?: GitDeliveryExecutionErrorCode | undefined;
  readonly partialDetail?: GitDeliveryPartialDetail | undefined;
  // Set by a commit execution only: which signing branch it took. Closed value, never config text.
  readonly signing?: GitCommitSigningDecision | undefined;
  // Set with `signing: "unknown-fail-closed"`: the closed class of the failed configuration read.
  readonly signingReadFailure?: GitCommitSigningReadFailure | undefined;
  // Set by an unstage only: how many staged renames it took back, each with its old name.
  readonly renameSourceCount?: number | undefined;
  // Set on a success only: a closed fact the person is told about (never text).
  readonly completionNote?: GitDeliveryExecutionNote | undefined;
}

// Content-free evidence reference. Never raw diffs, command output, or secrets. Field naming aligns
// with evidence.ts (EvidenceGovernedWorkflowHandoff): sourceGroundedRunId + manifest stable-id hash.
export interface GitDeliveryEvidenceRef {
  readonly sourceGroundedRunId: string;
  readonly evidenceManifestStableIdHash: string; // SHA-256 hex
}

// ─── Lifecycle envelope (AC1) ───────────────────────────────────────────────────
// Sound discriminated union: kind === resolvedInputs.kind holds by construction. Each member is
// parameterised by its per-kind resolved-input type; GitDeliveryActionEnvelope is the union over
// all thirteen GitDeliveryActionKind members.

export interface GitDeliveryActionEnvelopeFor<I extends GitDeliveryResolvedInputs> {
  readonly schemaVersion: typeof GIT_DELIVERY_SCHEMA_VERSION;
  readonly actionId: string;
  readonly kind: I["kind"];
  readonly resolvedInputs: I;
  readonly policyDecision: GitDeliveryPolicyDecision;
  readonly approvalRequirement: GitDeliveryApprovalRequirement;
  readonly preview?: GitDeliveryActionPreview | undefined;
  readonly executionResult?: GitDeliveryExecutionResult | undefined;
  readonly evidenceRef?: GitDeliveryEvidenceRef | undefined;
}

export type GitDeliveryActionEnvelope =
  | GitDeliveryActionEnvelopeFor<GitDeliveryBranchCreateInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryBranchSwitchInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryStageInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryUnstageInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryCommitInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryPushInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryPrCreateInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryPrUpdateInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryPrDescriptionApplyInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryPrMarkReadyInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryMergeInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryAbortInputs>
  | GitDeliveryActionEnvelopeFor<GitDeliveryRecoveryInputs>;

// ─── Shared parse-result discriminated union ─────────────────────────────────────
// Defined ONCE here; policy/provider parsers reuse it.

export type GitDeliveryParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

// ─── Private predicate helpers ───────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString);
}

export function isGitDeliveryNonEmptyConstraints(
  value: unknown,
): value is GitDeliveryNonEmptyConstraints {
  return Array.isArray(value) && value.length > 0 && value.every(isGitDeliveryConstraint);
}

function isUndefinedOr<T>(check: (v: unknown) => v is T): (v: unknown) => v is T | undefined {
  return (v: unknown): v is T | undefined => v === undefined || check(v);
}

// ─── Exported guards ─────────────────────────────────────────────────────────────

export function isGitDeliveryActionKind(value: unknown): value is GitDeliveryActionKind {
  return isString(value) && (GIT_DELIVERY_ACTION_KINDS as readonly string[]).includes(value);
}

export function isGitDeliveryRiskClass(value: unknown): value is GitDeliveryRiskClass {
  return isString(value) && (GIT_DELIVERY_RISK_CLASSES as readonly string[]).includes(value);
}

export function isGitDeliveryProviderCapability(
  value: unknown,
): value is GitDeliveryProviderCapability {
  return (
    isString(value) && (GIT_DELIVERY_PROVIDER_CAPABILITIES as readonly string[]).includes(value)
  );
}

export function isGitDeliveryBranchMatchKind(value: unknown): value is GitDeliveryBranchMatchKind {
  return isString(value) && (GIT_DELIVERY_BRANCH_MATCH_KINDS as readonly string[]).includes(value);
}

export function isGitDeliveryBlockReason(value: unknown): value is GitDeliveryBlockReason {
  return isString(value) && (GIT_DELIVERY_BLOCK_REASONS as readonly string[]).includes(value);
}

export function isGitDeliveryMergeBlockReason(
  value: unknown,
): value is GitDeliveryMergeBlockReason {
  return isString(value) && (GIT_DELIVERY_MERGE_BLOCK_REASONS as readonly string[]).includes(value);
}

export function isGitDeliveryMergeStrategyHint(
  value: unknown,
): value is GitDeliveryMergeStrategyHint {
  return (
    isString(value) && (GIT_DELIVERY_MERGE_STRATEGY_HINTS as readonly string[]).includes(value)
  );
}

export function isGitDeliveryAbortableOperation(
  value: unknown,
): value is GitDeliveryAbortableOperation {
  return (
    isString(value) && (GIT_DELIVERY_ABORTABLE_OPERATIONS as readonly string[]).includes(value)
  );
}

export function isGitDeliveryRecoveryStrategyHint(
  value: unknown,
): value is GitDeliveryRecoveryStrategyHint {
  return (
    isString(value) && (GIT_DELIVERY_RECOVERY_STRATEGY_HINTS as readonly string[]).includes(value)
  );
}

export function isGitDeliveryExecutionOutcome(
  value: unknown,
): value is GitDeliveryExecutionOutcome {
  return isString(value) && (GIT_DELIVERY_EXECUTION_OUTCOMES as readonly string[]).includes(value);
}

export function isGitDeliveryExecutionErrorCode(
  value: unknown,
): value is GitDeliveryExecutionErrorCode {
  return (
    isString(value) && (GIT_DELIVERY_EXECUTION_ERROR_CODES as readonly string[]).includes(value)
  );
}

export function isGitDeliveryBranchPattern(value: unknown): value is GitDeliveryBranchPattern {
  return (
    isRecord(value) &&
    isGitDeliveryBranchMatchKind(value.matchKind) &&
    isNonEmptyString(value.value)
  );
}

export function isGitDeliveryConstraint(value: unknown): value is GitDeliveryConstraint {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === "branch-pattern" || value.kind === "protected-branch") {
    return Array.isArray(value.patterns) && value.patterns.every(isGitDeliveryBranchPattern);
  }
  if (value.kind === "provider-capability") {
    return isGitDeliveryProviderCapability(value.capability);
  }
  if (value.kind === "risk-class-ceiling") {
    return isGitDeliveryRiskClass(value.maxRiskClass);
  }
  return false;
}

function isApprovalGranted(value: Record<string, unknown>): boolean {
  return (
    value.required === true &&
    isString(value.approvalTokenHash) &&
    isApprovalTokenShape(value.approvalTokenHash) &&
    isNonEmptyString(value.approvedByUserId) &&
    isNonNegativeInteger(value.approvedAtMs) &&
    isUndefinedOr(isNonNegativeInteger)(value.expiresAtMs)
  );
}

export function isGitDeliveryApprovalRequirement(
  value: unknown,
): value is GitDeliveryApprovalRequirement {
  if (!isRecord(value)) {
    return false;
  }
  if (value.required === false) {
    return true;
  }
  return isApprovalGranted(value);
}

function isOpaqueApprovalClaimPart(value: unknown): value is string {
  return isNonEmptyString(value) && value.length <= 256 && /^[A-Za-z0-9._~-]+$/.test(value);
}

export function isGitDeliveryApprovalClaim(value: unknown): value is GitDeliveryApprovalClaim {
  return (
    isRecord(value) &&
    value.schemaVersion === GIT_DELIVERY_SCHEMA_VERSION &&
    isOpaqueApprovalClaimPart(value.approvalId) &&
    isOpaqueApprovalClaimPart(value.approvalToken)
  );
}

export function isGitDeliveryPolicyDecision(value: unknown): value is GitDeliveryPolicyDecision {
  if (!isRecord(value)) {
    return false;
  }
  if (value.outcome === "allowed") {
    return true;
  }
  if (value.outcome === "blocked") {
    return isGitDeliveryBlockReason(value.reason);
  }
  if (value.outcome === "approval-gated") {
    return (
      isStringArray(value.requiredApprovers) &&
      (value.constraints === undefined || isGitDeliveryNonEmptyConstraints(value.constraints))
    );
  }
  if (value.outcome === "constrained") {
    return isGitDeliveryNonEmptyConstraints(value.constraints);
  }
  return false;
}

export function isGitDeliveryEvidenceRef(value: unknown): value is GitDeliveryEvidenceRef {
  return (
    isRecord(value) &&
    isNonEmptyString(value.sourceGroundedRunId) &&
    isNonEmptyString(value.evidenceManifestStableIdHash)
  );
}

function isPartialDetail(value: unknown): value is GitDeliveryPartialDetail {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.attemptedUnitCount) &&
    isNonNegativeInteger(value.succeededUnitCount)
  );
}

export function isGitDeliveryExecutionResult(value: unknown): value is GitDeliveryExecutionResult {
  return (
    isRecord(value) &&
    value.schemaVersion === GIT_DELIVERY_SCHEMA_VERSION &&
    isGitDeliveryExecutionOutcome(value.outcome) &&
    isNonNegativeInteger(value.durationMs) &&
    isUndefinedOr(isNonEmptyString)(value.externalId) &&
    isUndefinedOr(isGitDeliveryExecutionErrorCode)(value.errorCode) &&
    isUndefinedOr(isPartialDetail)(value.partialDetail) &&
    hasExecutionFacts(value)
  );
}

// The optional closed facts one kind of action adds to its result.
function hasExecutionFacts(value: Record<string, unknown>): boolean {
  return (
    isUndefinedOr(isCommitSigningDecision)(value.signing) &&
    isUndefinedOr(isCommitSigningReadFailure)(value.signingReadFailure) &&
    isUndefinedOr(isNonNegativeInteger)(value.renameSourceCount) &&
    isUndefinedOr(isExecutionNote)(value.completionNote)
  );
}

function isExecutionNote(value: unknown): value is GitDeliveryExecutionNote {
  return (GIT_DELIVERY_EXECUTION_NOTES as readonly unknown[]).includes(value);
}

function isCommitSigningDecision(value: unknown): value is GitCommitSigningDecision {
  return (GIT_COMMIT_SIGNING_DECISIONS as readonly unknown[]).includes(value);
}

function isCommitSigningReadFailure(value: unknown): value is GitCommitSigningReadFailure {
  return (GIT_COMMIT_SIGNING_READ_FAILURES as readonly unknown[]).includes(value);
}

function isActionPreview(value: unknown): value is GitDeliveryActionPreview {
  return (
    isRecord(value) &&
    value.schemaVersion === GIT_DELIVERY_SCHEMA_VERSION &&
    isUndefinedOr(isNonEmptyString)(value.affectedBranchName) &&
    isUndefinedOr(isNonNegativeInteger)(value.estimatedFileCount) &&
    isUndefinedOr(isNonNegativeInteger)(value.estimatedBytesDelta) &&
    isBoolean(value.wouldCreateRemoteBranch) &&
    isBoolean(value.wouldTriggerChecks)
  );
}

// ─── Per-kind resolved-input guards (one per kind for the dispatch lookup) ────────

function isBranchCreateInputs(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.branchName) &&
    isNonEmptyString(value.baseBranchName) &&
    isNonEmptyString(value.startPointRefHash) &&
    (value.startPointKind === undefined || value.startPointKind === "revision")
  );
}

function isBranchSwitchInputs(value: Record<string, unknown>): boolean {
  return isNonEmptyString(value.branchName);
}

function isStageInputs(value: Record<string, unknown>): boolean {
  return isNonNegativeInteger(value.pathCount) && isBoolean(value.includesUntracked);
}

function isUnstageInputs(value: Record<string, unknown>): boolean {
  return isNonNegativeInteger(value.pathCount);
}

function isCommitInputs(value: Record<string, unknown>): boolean {
  return (
    isNonNegativeInteger(value.messageByteLength) &&
    isNonNegativeInteger(value.stagedPathCount) &&
    isBoolean(value.allowEmptyCommit)
  );
}

function isPushInputs(value: Record<string, unknown>): boolean {
  return (
    isGitObjectId(value.verifiedCommitSha) &&
    isNonEmptyString(value.sourceBranchName) &&
    isNonEmptyString(value.remoteAlias) &&
    isNonEmptyString(value.remoteBranchName) &&
    isBoolean(value.forcePush) &&
    isBoolean(value.setUpstreamTracking)
  );
}

function isPrCreateInputs(value: Record<string, unknown>): boolean {
  return (
    isGitObjectId(value.verifiedCommitSha) &&
    isNonEmptyString(value.headBranchName) &&
    isNonEmptyString(value.baseBranchName) &&
    isNonNegativeInteger(value.titleByteLength) &&
    isNonNegativeInteger(value.bodyByteLength) &&
    isBoolean(value.isDraft)
  );
}

function isPrUpdateInputs(value: Record<string, unknown>): boolean {
  return (
    isGitObjectId(value.verifiedCommitSha) &&
    isNonEmptyString(value.prExternalId) &&
    isNonEmptyString(value.headBranchName) &&
    isNonEmptyString(value.baseBranchName) &&
    isNonNegativeInteger(value.titleByteLength) &&
    isNonNegativeInteger(value.bodyByteLength) &&
    isBoolean(value.convertToDraft) &&
    isBoolean(value.convertFromDraft) &&
    // KEIKO-0805: convertToDraft and convertFromDraft are mutually exclusive — a single pr-update
    // action cannot simultaneously ask to convert a PR to a draft and out of one. Both operands are
    // already boolean-narrowed by the two isBoolean() guards above.
    !(value.convertToDraft && value.convertFromDraft)
  );
}

function isPrDescriptionApplyInputs(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.prExternalId) &&
    isNonEmptyString(value.headBranchName) &&
    isNonEmptyString(value.baseBranchName) &&
    isNonNegativeInteger(value.finalBodyByteLength)
  );
}

function isPrMarkReadyInputs(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.prExternalId) &&
    isGitObjectId(value.headSha) &&
    isGitObjectId(value.baseSha) &&
    isNonEmptyString(value.readinessDigest) &&
    isBoolean(value.currentDraftState) &&
    isNonEmptyString(value.transitionPayloadDigest)
  );
}

function isMergeInputs(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.prExternalId) &&
    isGitDeliveryMergeStrategyHint(value.mergeStrategyHint) &&
    isBoolean(value.deleteBranchAfterMerge)
  );
}

function isAbortInputs(value: Record<string, unknown>): boolean {
  return (
    isGitDeliveryAbortableOperation(value.operationToAbort) && isBoolean(value.preserveIndexChanges)
  );
}

function isRecoveryInputs(value: Record<string, unknown>): boolean {
  return (
    isGitDeliveryRecoveryStrategyHint(value.recoveryStrategyHint) &&
    isNonEmptyString(value.targetRefHash) &&
    isNonNegativeInteger(value.affectedPathCount)
  );
}

const RESOLVED_INPUT_GUARDS: Readonly<
  Record<GitDeliveryActionKind, (value: Record<string, unknown>) => boolean>
> = {
  "branch-create": isBranchCreateInputs,
  "branch-switch": isBranchSwitchInputs,
  stage: isStageInputs,
  unstage: isUnstageInputs,
  commit: isCommitInputs,
  push: isPushInputs,
  "pr-create": isPrCreateInputs,
  "pr-update": isPrUpdateInputs,
  "pr-description-apply": isPrDescriptionApplyInputs,
  "pr-mark-ready": isPrMarkReadyInputs,
  merge: isMergeInputs,
  abort: isAbortInputs,
  recovery: isRecoveryInputs,
} as const;

// ─── Parsers ─────────────────────────────────────────────────────────────────────

export function parseGitDeliveryResolvedInputs(
  value: unknown,
): GitDeliveryParseResult<GitDeliveryResolvedInputs> {
  if (!isRecord(value)) {
    return { ok: false, errors: ["resolvedInputs must be an object"] };
  }
  if (!isGitDeliveryActionKind(value.kind)) {
    return { ok: false, errors: ["resolvedInputs.kind must be a known GitDeliveryActionKind"] };
  }
  const guard = RESOLVED_INPUT_GUARDS[value.kind];
  if (!guard(value)) {
    return { ok: false, errors: [`resolvedInputs for kind "${value.kind}" has invalid fields`] };
  }
  return { ok: true, value: value as unknown as GitDeliveryResolvedInputs };
}

function envelopeFieldErrors(value: Record<string, unknown>): readonly string[] {
  const errors: string[] = [];
  if (value.schemaVersion !== GIT_DELIVERY_SCHEMA_VERSION) {
    errors.push("envelope.schemaVersion must equal the GIT_DELIVERY_SCHEMA_VERSION literal");
  }
  if (!isNonEmptyString(value.actionId)) {
    errors.push("envelope.actionId must be a non-empty string");
  }
  if (!isGitDeliveryPolicyDecision(value.policyDecision)) {
    errors.push("envelope.policyDecision is not a valid GitDeliveryPolicyDecision");
  }
  if (!isGitDeliveryApprovalRequirement(value.approvalRequirement)) {
    errors.push("envelope.approvalRequirement is not a valid GitDeliveryApprovalRequirement");
  }
  if (!isUndefinedOr(isActionPreview)(value.preview)) {
    errors.push("envelope.preview is not a valid GitDeliveryActionPreview");
  }
  if (!isUndefinedOr(isGitDeliveryExecutionResult)(value.executionResult)) {
    errors.push("envelope.executionResult is not a valid GitDeliveryExecutionResult");
  }
  if (!isUndefinedOr(isGitDeliveryEvidenceRef)(value.evidenceRef)) {
    errors.push("envelope.evidenceRef is not a valid GitDeliveryEvidenceRef");
  }
  return errors;
}

export function parseGitDeliveryActionEnvelope(
  value: unknown,
): GitDeliveryParseResult<GitDeliveryActionEnvelope> {
  if (!isRecord(value)) {
    return { ok: false, errors: ["envelope must be an object"] };
  }
  const inputs = parseGitDeliveryResolvedInputs(value.resolvedInputs);
  if (!inputs.ok) {
    return { ok: false, errors: inputs.errors };
  }
  if (value.kind !== inputs.value.kind) {
    return { ok: false, errors: ["envelope.kind must equal envelope.resolvedInputs.kind"] };
  }
  const fieldErrors = envelopeFieldErrors(value);
  if (fieldErrors.length > 0) {
    return { ok: false, errors: fieldErrors };
  }
  return { ok: true, value: value as unknown as GitDeliveryActionEnvelope };
}

// ─── Risk-class lookups ──────────────────────────────────────────────────────────

// Fail-closed risk lookup: unknown kinds → "recovery-or-rewrite" (ordinal 4).
export function gitDeliveryDefaultRiskClass(kind: string): GitDeliveryRiskClass {
  if (isGitDeliveryActionKind(kind)) {
    return GIT_DELIVERY_ACTION_RISK_DEFAULTS[kind];
  }
  return "recovery-or-rewrite";
}

// Inputs-aware classifier: a force-push escalates beyond the default "publish" class so it is never
// under-classified relative to its true blast radius.
export function gitDeliveryRiskClassForInputs(
  inputs: GitDeliveryResolvedInputs,
): GitDeliveryRiskClass {
  if (inputs.kind === "push" && inputs.forcePush) {
    return "recovery-or-rewrite";
  }
  return gitDeliveryDefaultRiskClass(inputs.kind);
}

// KEIKO-0925: the ceiling comparison itself (severity <= GIT_DELIVERY_RISK_CLASS_SEVERITY[ceiling])
// has exactly one implementation, in git-delivery-policy.ts's risk-class-ceiling constraint
// evaluator, which reads GIT_DELIVERY_RISK_CLASS_SEVERITY directly. A same-shaped
// gitDeliveryRiskClassWithinCeiling(actionKind, ceiling) export used to duplicate that comparison
// here but was never called from it or from anywhere else outside its own test — removed rather
// than kept as a second, unused way to ask the same question.

// ─── Branch matchers ─────────────────────────────────────────────────────────────

// `foldCase` compares without regard to letter case. A DENY decision must fold on every platform:
// on a case-insensitive filesystem (macOS, Windows) `Main` and `main` are the same ref file, so a
// case-sensitive denial is bypassed by a name that differs only in case. An ALLOW stays exact.
export function gitDeliveryBranchNameMatchesPattern(
  branchName: string,
  pattern: GitDeliveryBranchPattern,
  foldCase = false,
): boolean {
  const name = foldCase ? branchName.toLowerCase() : branchName;
  const value = foldCase ? pattern.value.toLowerCase() : pattern.value;
  if (pattern.matchKind === "exact") {
    return name === value;
  }
  return name.startsWith(value);
}

export function gitDeliveryBranchNameMatchesAny(
  branchName: string,
  patterns: readonly GitDeliveryBranchPattern[],
  foldCase = false,
): boolean {
  return patterns.some((pattern) =>
    gitDeliveryBranchNameMatchesPattern(branchName, pattern, foldCase),
  );
}

// Evaluates a `protected-branch` DENY constraint for one policy target. Every gateway calls this
// instead of re-deriving the deny semantics, so the fail-closed treatment of an unknown target
// (a target that cannot be read cannot be proven unprotected) exists in exactly one place.
export function gitDeliveryTargetIsProtectedBranch(
  targetBranchName: string | undefined,
  patterns: readonly GitDeliveryBranchPattern[],
): boolean {
  return (
    targetBranchName === undefined ||
    gitDeliveryBranchNameMatchesAny(targetBranchName, patterns, true)
  );
}
