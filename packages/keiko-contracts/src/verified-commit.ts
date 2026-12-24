import { isGitDeliveryBlockReason, type GitDeliveryBlockReason } from "./git-delivery.js";
import type { VerificationKind } from "./verification.js";
import { isGitPreflightFindingCode, type GitPreflightFinding } from "./git-preflight.js";
import {
  GIT_COMMIT_MESSAGE_VIOLATION_CODES,
  isGitCommitMessageViolationCode,
  type GitCommitMessageViolationCode,
} from "./git-commit-policy.js";

/** Body-free receipt for one exact verified Code-task commit. No approval token is serializable. */
export const VERIFIED_COMMIT_SCHEMA_VERSION = "1" as const;

export const VERIFIED_COMMIT_STATUSES = [
  "succeeded",
  "approval-required",
  "blocked",
  "failed",
  "recovery-required",
  "verification-failed",
  "drift",
] as const;
export type VerifiedCommitStatus = (typeof VERIFIED_COMMIT_STATUSES)[number];

export const VERIFIED_COMMIT_REASONS = [
  "approval-required",
  "approval-invalid",
  "authority-denied",
  "checkout-busy",
  "verification-missing",
  // #3610: part of the change is still unstaged, so no verification can prove the commit yet; the
  // model must stage it and verify the staged change — never re-verify the unstaged working tree.
  "candidate-not-staged",
  // A check is still red on exactly this change and only another one passed since. `failedChecks`
  // names it; running it again until it passes lifts the refusal.
  "earlier-check-failed",
  // #3610 review: open editor files hold unsaved changes. Staging cannot resolve that, so it is not
  // candidate-not-staged: the files have to be saved before a verification can prove the commit.
  "buffers-dirty",
  "verification-failed",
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
  // #4546 (lab T17): Git could not sign the commit, so it refused it before HEAD moved. Only the
  // person can repair the signing setup; repeating the commit cannot.
  "signing-failed",
  "execution-uncertain",
  "restart-reconciliation",
  "completed",
] as const;
export type VerifiedCommitReason = (typeof VERIFIED_COMMIT_REASONS)[number];

export interface VerifiedCommitBinding {
  readonly proposalId: string;
  readonly runId: string;
  readonly envelopeDigest: string;
  readonly runtimeAuthorityDigest: string;
  readonly workspaceDigest: string;
  readonly repositoryDigest: string;
  readonly baseSha: string;
  readonly parentSha: string;
  readonly stagedTreeDigest: string;
  readonly verificationEvidenceId: string;
  readonly messageDigest: string;
  readonly issueBindingDigest?: string;
}

export interface VerifiedCommitResult extends VerifiedCommitBinding {
  readonly schemaVersion: typeof VERIFIED_COMMIT_SCHEMA_VERSION;
  readonly status: VerifiedCommitStatus;
  readonly reason: VerifiedCommitReason;
  readonly recordedAt: string;
  readonly headSha?: string;
  readonly committedTreeDigest?: string;
  readonly blockReason?: GitDeliveryBlockReason;
  readonly preflightFindings?: readonly GitPreflightFinding[];
  // Present only when reason === "message-policy": the closed, content-free violation codes the
  // pure git-commit-policy validator computed for the rejected draft (never the message itself).
  readonly violations?: readonly GitCommitMessageViolationCode[];
  // Present only when reason === "earlier-check-failed": the closed kinds of the checks still red.
  readonly failedChecks?: readonly VerificationKind[];
  // Beside `failedChecks`: the package folders the red checks ran in, "." for the project root.
  readonly failedCheckPackages?: readonly VerifiedCommitCheckPackage[];
  // On a proposal: the checks that passed on this staged tree, each kind and folder once.
  readonly coveredChecks?: readonly VerifiedCommitCoveredCheck[];
}

export interface VerifiedCommitCoveredCheck {
  readonly kind: VerificationKind;
  /** The package folder, "." for the project root; absent when it cannot be named. */
  readonly packageDir?: string;
}

export interface VerifiedCommitCheckPackage {
  readonly kind: VerificationKind;
  readonly packageDir: string;
}

const DIGEST = /^[a-f0-9]{64}$/u;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const KEYS = new Set([
  "schemaVersion",
  "status",
  "reason",
  "recordedAt",
  "proposalId",
  "runId",
  "envelopeDigest",
  "runtimeAuthorityDigest",
  "workspaceDigest",
  "repositoryDigest",
  "baseSha",
  "parentSha",
  "stagedTreeDigest",
  "verificationEvidenceId",
  "messageDigest",
  "issueBindingDigest",
  "headSha",
  "committedTreeDigest",
  "blockReason",
  "preflightFindings",
  "violations",
  "failedChecks",
  "failedCheckPackages",
  "coveredChecks",
]);
const STATUSES = new Set<string>(VERIFIED_COMMIT_STATUSES);
const REASONS = new Set<string>(VERIFIED_COMMIT_REASONS);
const STATUS_REASONS: Readonly<Record<VerifiedCommitStatus, readonly VerifiedCommitReason[]>> = {
  succeeded: ["completed"],
  "approval-required": ["approval-required"],
  blocked: [
    "approval-invalid",
    "authority-denied",
    "checkout-busy",
    "message-policy",
    "review-incomplete",
    "issue-directive",
    "conflict-markers",
    "policy-block",
    "preflight-block",
    "buffers-dirty",
  ],
  failed: ["execution-failed", "signing-failed"],
  "recovery-required": ["execution-uncertain", "restart-reconciliation"],
  "verification-failed": [
    "verification-missing",
    "candidate-not-staged",
    "verification-failed",
    "earlier-check-failed",
  ],
  drift: ["verification-stale", "candidate-drift", "repository-drift"],
};
function validStatusReason(value: Record<string, unknown>): boolean {
  if (typeof value.status !== "string" || !STATUSES.has(value.status)) return false;
  return (
    typeof value.reason === "string" &&
    REASONS.has(value.reason) &&
    STATUS_REASONS[value.status as VerifiedCommitStatus].includes(
      value.reason as VerifiedCommitReason,
    )
  );
}
function validRecordedAt(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value))
    return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function matches(
  record: Record<string, unknown>,
  keys: readonly string[],
  pattern: RegExp,
): boolean {
  return keys.every((key) => typeof record[key] === "string" && pattern.test(record[key]));
}

function optionalDigest(record: Record<string, unknown>, key: string, pattern: RegExp): boolean {
  return (
    record[key] === undefined || (typeof record[key] === "string" && pattern.test(record[key]))
  );
}

function validResultState(value: Record<string, unknown>): boolean {
  if (value.status === "succeeded") {
    return (
      value.reason === "completed" &&
      typeof value.headSha === "string" &&
      OBJECT_ID.test(value.headSha) &&
      value.committedTreeDigest === value.stagedTreeDigest
    );
  }
  return (
    value.headSha === undefined &&
    value.committedTreeDigest === undefined &&
    value.reason !== "completed"
  );
}

function validFinding(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const finding = value as Record<string, unknown>;
  return [
    Object.keys(finding).length === 4,
    isGitPreflightFindingCode(finding.code),
    finding.phase === "preflight",
    finding.severity === "blocking" || finding.severity === "advisory",
    finding.remediation === "user-actionable" || finding.remediation === "internal",
  ].every(Boolean);
}
function validMessagePolicyViolations(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= GIT_COMMIT_MESSAGE_VIOLATION_CODES.length &&
    value.every(isGitCommitMessageViolationCode)
  );
}

function validPolicyBlock(value: Record<string, unknown>): boolean {
  return (
    isGitDeliveryBlockReason(value.blockReason) &&
    value.preflightFindings === undefined &&
    value.violations === undefined
  );
}

function validPreflightBlock(value: Record<string, unknown>): boolean {
  return (
    value.blockReason === undefined &&
    Array.isArray(value.preflightFindings) &&
    value.preflightFindings.length > 0 &&
    value.preflightFindings.length <= 32 &&
    value.preflightFindings.every(validFinding) &&
    value.violations === undefined
  );
}

function validMessagePolicyBlock(value: Record<string, unknown>): boolean {
  return (
    value.blockReason === undefined &&
    value.preflightFindings === undefined &&
    // Optional, not required: a caller may still resolve `messageAllowed` to a plain boolean
    // (#3390 keeps that wiring compiling), in which case no violation codes are available yet.
    // When present, the codes must be the closed, non-empty, content-free vocabulary.
    (value.violations === undefined || validMessagePolicyViolations(value.violations))
  );
}

function validOtherBlock(value: Record<string, unknown>): boolean {
  return (
    value.blockReason === undefined &&
    value.preflightFindings === undefined &&
    value.violations === undefined
  );
}

function validBlockedDetails(value: Record<string, unknown>): boolean {
  if (value.reason === "policy-block") return validPolicyBlock(value);
  if (value.reason === "preflight-block") return validPreflightBlock(value);
  if (value.reason === "message-policy") return validMessagePolicyBlock(value);
  return validOtherBlock(value);
}

const CHECK_KINDS: ReadonlySet<unknown> = new Set<VerificationKind>([
  "test",
  "targeted-test",
  "typecheck",
  "lint",
  "build",
]);

/** A folder name a receipt can carry: bounded, and without control or line characters. */
export function isVerifiedCommitCheckFolder(value: unknown): value is string {
  return typeof value === "string" && /^[^\p{C}\p{Zl}\p{Zp}]{1,120}$/u.test(value);
}

function validCheckPackage(value: unknown, checks: readonly unknown[]): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { kind, packageDir } = value as Partial<Record<"kind" | "packageDir", unknown>>;
  return (
    Object.keys(value).length === 2 &&
    checks.includes(kind) &&
    isVerifiedCommitCheckFolder(packageDir)
  );
}

function validFailedCheckPackages(value: Record<string, unknown>): boolean {
  const { failedChecks, failedCheckPackages } = value;
  if (failedCheckPackages === undefined) return true;
  return (
    Array.isArray(failedChecks) &&
    Array.isArray(failedCheckPackages) &&
    failedCheckPackages.length > 0 &&
    failedCheckPackages.every((entry) => validCheckPackage(entry, failedChecks))
  );
}

function validCoveredCheck(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { kind, packageDir, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    CHECK_KINDS.has(kind) &&
    (packageDir === undefined || isVerifiedCommitCheckFolder(packageDir))
  );
}

function validCoveredChecks(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length > 0 && value.every(validCoveredCheck))
  );
}

// Named exactly for the one reason that holds a commit on them: closed kinds, each once.
function validFailedChecks(value: Record<string, unknown>): boolean {
  const checks = value.failedChecks;
  if (value.reason !== "earlier-check-failed") return checks === undefined;
  return (
    Array.isArray(checks) &&
    checks.length > 0 &&
    new Set(checks).size === checks.length &&
    checks.every((kind) => CHECK_KINDS.has(kind))
  );
}

/** Strict persisted/wire validator: unknown fields (including live claims) fail closed. */
export function isVerifiedCommitResult(value: unknown): value is VerifiedCommitResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const conditions = [
    Object.keys(record).every((key) => KEYS.has(key)),
    record.schemaVersion === "1",
    typeof record.status === "string" && STATUSES.has(record.status),
    typeof record.reason === "string" && REASONS.has(record.reason),
    validRecordedAt(record.recordedAt),
    validStatusReason(record),
    matches(record, ["proposalId", "runId", "verificationEvidenceId"], ID),
    matches(
      record,
      [
        "envelopeDigest",
        "runtimeAuthorityDigest",
        "workspaceDigest",
        "repositoryDigest",
        "stagedTreeDigest",
        "messageDigest",
      ],
      DIGEST,
    ),
    matches(record, ["baseSha", "parentSha"], OBJECT_ID),
    optionalDigest(record, "issueBindingDigest", DIGEST),
    validResultState(record),
    validBlockedDetails(record),
    validFailedChecks(record),
    validFailedCheckPackages(record),
    validCoveredChecks(record.coveredChecks),
  ];
  return conditions.every(Boolean);
}
