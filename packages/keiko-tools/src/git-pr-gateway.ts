// The governed GitHub pull request gateway (Issue #477, Epic #470, ADR-0064) — AC1–AC5.
//
// This is the PR-orchestration authority the #472 kernel deferred to the remote slices: a PARALLEL
// execution authority to the #476 publish gateway. The narrow pull-request adapter invokes typed
// connector operations for reads, creation, updates and draft transitions. Its own GitHub-error
// classifier preserves the separate delivery outcomes for pull requests.
//
// Like the kernel and the publish gateway, it is deterministic given its injected dependencies
// (snapshot, clock, id generator, PR adapter). The injected GitPullRequestAdapter owns the effect,
// so the orchestrator is unit-testable with a fake adapter. It reuses the kernel's pure preflight,
// lifecycle result and failure taxonomy. A pull request has no local precondition or changeset.
//
// The actual PR title/body strings flow command → adapter → GitHub; the content-free contract inputs
// carry only their byte lengths, so evidence never persists raw content.

import type {
  GitDeliveryActionEnvelope,
  GitDeliveryActionPreview,
  GitDeliveryApprovalRequirement,
  GitDeliveryBlockReason,
  GitDeliveryConstraint,
  GitDeliveryExecutionResult,
  GitDeliveryOrgPolicyPack,
  GitDeliveryPolicyContext,
  GitDeliveryPolicyDecision,
  GitDeliveryPrCreateInputs,
  GitDeliveryPrUpdateInputs,
  GitDeliveryProviderCapability,
  GitDeliveryRecoveryActionHint,
  GitDeliveryRecoveryDisposition,
  GitDeliveryRepoPolicyPack,
  GitPullRequestRejectionReason,
} from "@oscharko-dev/keiko-contracts";
import {
  evaluateGitPolicy,
  gitDeliveryConstraintBlockReason,
  gitDeliveryPolicyTargetBranchName,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import {
  GIT_DELIVERY_SCHEMA_VERSION,
  gitDeliveryDefaultRiskClass,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { gitPrRejectionToDisposition } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { isGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { gitDeliveryRefArgumentError } from "./git-delivery-ref.js";
import { validGitPrBodyText } from "./git-pr-body.js";
import type { GitWorktreeSnapshot } from "./git-mutation-preflight.js";
import { evaluateGitPreflight } from "./git-mutation-preflight.js";
import type {
  GitMutationLifecycleResult,
  GitMutationOutcome,
} from "./git-mutation-orchestrator.js";
import type { GitMutationFailureCategory } from "./git-mutation-taxonomy.js";
import { gitMutationCategoryForExecutionResult } from "./git-mutation-taxonomy.js";
import { resolveGitDeliveryApprovalGate } from "./git-approval-gate.js";

import type { GitPrIdentityIssue } from "./git-pr-identity.js";

const UTF8 = new TextEncoder();

// ─── PR commands + narrow adapter port (no generic exec) ───────────────────────────────────────────
// The commands carry the concrete title/body strings the content-free contract inputs deliberately
// omit. The narrow GitPullRequestAdapter has exactly two typed methods: there is intentionally no
// run(args) escape hatch and no merge/delete method, mirroring the publish gateway's AC3 guarantee.

export interface GitPrCreateCommand {
  readonly kind: "pr-create";
  readonly ownerAndRepo: string; // "owner/repo", validated by assertPrCreateRequest
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  /** Issue-bound delivery pins the provider host and retains complete reconciliation facts. */
  readonly canonicalGitHubIdentity?: true;
  /**
   * The head commit a caller previewed/approved (PR analogue of the #3394 review finding against
   * `GitPushCommand.verifiedCommitSha`). Mandatory (#3394 review, finding 2): it becomes part of
   * prRoutes.ts's approval-binding hash (the binding hashes the whole command), so an approval
   * minted for one commit no longer matches an execute request naming a different one, however far
   * `headBranchName` has since moved between mint and execute — and it is the exact fact
   * git-pr-node.ts's live pre/post dispatch check re-verifies against the branch's actual GitHub
   * head immediately before creating the pull request.
   */
  readonly verifiedCommitSha: string;
}

export interface GitPrUpdateCommand {
  readonly kind: "pr-update";
  readonly ownerAndRepo: string;
  readonly prExternalId: string; // provider-assigned PR number (opaque, numeric)
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly convertToDraft: boolean;
  readonly convertFromDraft: boolean;
  /** Same content-pinning purpose as GitPrCreateCommand.verifiedCommitSha above. */
  readonly verifiedCommitSha: string;
}

export type GitPullRequestCommand = GitPrCreateCommand | GitPrUpdateCommand;

export interface GitPrCreateExecRequest {
  readonly ownerAndRepo: string;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  /** Issue-bound delivery pins the provider host and retains complete reconciliation facts. */
  readonly canonicalGitHubIdentity?: true;
  /** The commit the live pre/post dispatch check (git-pr-node.ts) verifies `headBranchName` against. */
  readonly verifiedCommitSha: string;
}

export interface GitPrUpdateExecRequest {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  // #3394 review: absent before this fix (the REST PATCH endpoint this request drives never needs
  // it) — added so the live pre/post dispatch check (git-pr-node.ts) has a branch to re-read; a PR's
  // head branch cannot be changed by this PATCH, so this is read-only context for the check, never a
  // mutation operand.
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly convertToDraft: boolean;
  readonly convertFromDraft: boolean;
  /** The commit the live pre/post dispatch check (git-pr-node.ts) verifies `headBranchName` against. */
  readonly verifiedCommitSha: string;
}

// The executor's structured result: the content-free contract execution result, plus the typed
// provider-rejection reason classified from GitHub's own error envelope, plus the provider-assigned PR
// number on a successful create.
/** Why a create that did not report a provider rejection still failed. Closed, body-free (#3390):
 * the class names the failing step of the adapter itself, never command output. */
export type GitPrCreateFailureClass =
  | "argv-invalid"
  | "invocation-error"
  | "output-truncated"
  | "number-unparsable"
  | "identity-unparsable";

export interface GitPrExecResult extends GitDeliveryExecutionResult {
  readonly rejectionReason?: GitPullRequestRejectionReason | undefined;
  readonly failureClass?: GitPrCreateFailureClass | undefined;
  readonly identityIssue?: GitPrIdentityIssue | undefined;
  /** Body-free size and exit facts of the failed provider call: counts, never the bytes. */
  readonly stdoutBytes?: number | undefined;
  readonly stderrBytes?: number | undefined;
  readonly exitCode?: number | undefined;
  readonly createdPrExternalId?: string | undefined;
  readonly createdPrIdentity?: GitPullRequestIdentity | undefined;
  /**
   * #3394 review, finding 2: the live branch head observed by the pre- or post-dispatch drift check
   * (git-pr-node.ts), present only when that check actually performed a read. Populated on a
   * `precondition-failed` outcome so the caller can tell the operator what the branch's head
   * actually was, mirroring `GitPrMarkReadyExecResult.observedIdentity` sized down to just this one
   * fact.
   */
  readonly observedHeadSha?: string | undefined;
  readonly headInspection?: "unreadable";
}

/** The closed, body-free failure words and counts an adapter attached to a failed result; carried
 * on the lifecycle result so the caller's activity log can name the failing step (#3390). The
 * evidence projection (`prExecutionEvidence`) stays the closed kernel shape and never carries them. */
export type GitPrExecFailureDetail = Pick<
  GitPrExecResult,
  | "rejectionReason"
  | "failureClass"
  | "identityIssue"
  | "stdoutBytes"
  | "stderrBytes"
  | "exitCode"
  | "observedHeadSha"
  | "headInspection"
>;

export interface GitPullRequestAdapter {
  createPullRequest(req: GitPrCreateExecRequest): Promise<GitPrExecResult>;
  updatePullRequest(req: GitPrUpdateExecRequest): Promise<GitPrExecResult>;
  readPullRequest?: GitPullRequestInspectionAdapter["readPullRequest"];
  findPullRequestsByHead?: GitPullRequestInspectionAdapter["findPullRequestsByHead"];
  readBranchHead?: GitPullRequestInspectionAdapter["readBranchHead"];
}

// #3389: the draft->ready transition, deliberately isolated from `updatePullRequest` — no title/body/
// base PATCH is ever bundled with it. `expectedHeadSha`/`expectedBaseSha` are the facts the governed
// caller's one-use approval was minted against; the adapter re-reads the live PR identity immediately
// before AND after the mutation and refuses (a `precondition-failed` result, never a spawn) on any
// mismatch — a mint-time approval can never be redeemed against a PR that has since moved.
export interface GitPrMarkReadyExecRequest {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly expectedHeadSha: string;
  readonly expectedBaseSha: string;
}

export interface GitPrMarkReadyExecResult extends GitDeliveryExecutionResult {
  readonly rejectionReason?: GitPullRequestRejectionReason | undefined;
  // The identity observed by the immediately-preceding or immediately-following re-read, present on
  // every outcome that reached a read (absent only when the read itself failed outright).
  readonly observedIdentity?: GitPullRequestIdentity | undefined;
}

/** A separate, narrower port from `GitPullRequestAdapter` (AC3/AC4: no merge, no issue-close, and the
 * transition never widens to accept title/body/base — see git-pr-node.ts for the sole implementation). */
export interface GitPullRequestMarkReadyAdapter {
  markPullRequestReady(req: GitPrMarkReadyExecRequest): Promise<GitPrMarkReadyExecResult>;
}

export type GitPrInspectionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: GitPullRequestRejectionReason | "invalid-response" };

export interface GitPrReadRequest {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
}

export interface GitPrReadHeadRequest {
  readonly ownerAndRepo: string;
  readonly headBranchName: string;
}

/** Read methods share the existing provider adapter and credential boundary. */
export interface GitPullRequestInspectionAdapter extends GitPullRequestAdapter {
  readPullRequest(req: GitPrReadRequest): Promise<GitPrInspectionResult<GitPullRequestIdentity>>;
  findPullRequestsByHead(
    req: GitPrReadHeadRequest,
  ): Promise<GitPrInspectionResult<readonly GitPullRequestIdentity[]>>;
  readBranchHead(req: GitPrReadHeadRequest): Promise<GitPrInspectionResult<string>>;
}

function inspectionRepository(value: string): void {
  if (!isGitHubOwnerAndRepo(value))
    throw new GitPullRequestInputError("Invalid repository identity");
}

function inspectionBranch(value: string): void {
  if (!isSafeGitRefName(value) || value.startsWith("refs/"))
    throw new GitPullRequestInputError("Invalid branch identity");
}

export class GitPullRequestInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GitPullRequestInputError";
  }
}

// Title is a single line: reject the whole control range.
// eslint-disable-next-line no-control-regex -- intentionally matches control chars to REJECT them
const TITLE_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const PR_NUMBER_RE = /^[1-9]\d{0,9}$/;

function assertRef(value: string, label: string): void {
  const error = gitDeliveryRefArgumentError(value, label);
  if (error !== undefined) throw new GitPullRequestInputError(error);
}

function assertOwnerAndRepo(value: string): void {
  if (!isGitHubOwnerAndRepo(value)) {
    throw new GitPullRequestInputError('ownerAndRepo must match "owner/repo"');
  }
}

export function isPrNumber(value: string): boolean {
  return PR_NUMBER_RE.test(value);
}

function assertPrNumber(value: string): void {
  if (!isPrNumber(value)) {
    throw new GitPullRequestInputError("prExternalId must be a positive PR number");
  }
}

function assertTitle(value: string): void {
  if (value.length === 0) {
    throw new GitPullRequestInputError("title must not be empty");
  }
  if (TITLE_CONTROL_CHAR.test(value)) {
    throw new GitPullRequestInputError("title must not contain control characters");
  }
}

function assertBody(value: string): void {
  if (!validGitPrBodyText(value)) {
    throw new GitPullRequestInputError(
      "body must not exceed the size limit, contain disallowed control characters, or contain invalid UTF-8",
    );
  }
}

function assertCanonicalIdentitySelection(value: unknown): void {
  if (value !== undefined && value !== true)
    throw new GitPullRequestInputError("canonical GitHub identity requires a valid repository");
}

export function assertPrReadRequest(req: GitPrReadRequest): void {
  inspectionRepository(req.ownerAndRepo);
  assertPrNumber(req.prExternalId);
}

export function assertPrHeadRequest(req: GitPrReadHeadRequest): void {
  inspectionRepository(req.ownerAndRepo);
  inspectionBranch(req.headBranchName);
}

export function assertPrCreateRequest(req: GitPrCreateExecRequest): void {
  assertOwnerAndRepo(req.ownerAndRepo);
  assertRef(req.headBranchName, "headBranchName");
  assertRef(req.baseBranchName, "baseBranchName");
  assertTitle(req.title);
  assertBody(req.body);
  assertCanonicalIdentitySelection(req.canonicalGitHubIdentity);
}

export function assertPrUpdateRequest(req: GitPrUpdateExecRequest): void {
  assertOwnerAndRepo(req.ownerAndRepo);
  assertPrNumber(req.prExternalId);
  assertRef(req.baseBranchName, "baseBranchName");
  assertTitle(req.title);
  assertBody(req.body);
}

const GITHUB_NODE_ID_RE = /^[A-Za-z0-9_=-]+$/;

/** The single owner of the GitHub GraphQL node-id format; reused by git-pr-node.ts's own parsing of
 * the typed provider returns, so the format is tightened in exactly one place. */
export function isGithubNodeId(value: string): boolean {
  return value.length > 0 && GITHUB_NODE_ID_RE.test(value);
}

// ─── Provider-rejection classifier (GitHub-specific; neutral taxonomy lives in keiko-contracts) ─────
// Ordered phrase table over the (lower-cased, credential-filtered) connector response. GitHub surfaces failures as
// an HTTP status line plus a JSON body envelope ({message, errors:[{field,code}]}); the specific
// status/message tokens discriminate. Rate-limit (HTTP 403 with a rate-limit message) is matched
// BEFORE the generic permission denial, and already-exists (HTTP 422 with a specific message) before
// the generic validation failure.

// ⚠️ ORDERING SEMANTIC (load-bearing): rate-limited MUST precede permission-denied (a GitHub rate limit
// is surfaced as HTTP 403), and already-exists MUST precede validation-error (both are HTTP 422). The
// classifier returns on the FIRST matching row, so reordering rows silently flips the classification. Do
// not reorder or insert a row without re-checking this invariant (covered by the ambiguous-token test).
const REJECTION_PHRASES: readonly (readonly [GitPullRequestRejectionReason, readonly string[]])[] =
  [
    ["already-exists", ["a pull request already exists", "already exists for"]],
    [
      "rate-limited",
      [
        "rate limit exceeded",
        "secondary rate limit",
        "exceeded a secondary rate",
        "too quickly",
        "abuse detection",
      ],
    ],
    [
      "permission-denied",
      [
        "http 401",
        "http 403",
        "bad credentials",
        "must have admin",
        "resource not accessible",
        "forbidden",
      ],
    ],
    ["not-found", ["http 404", "not found", "could not resolve to a node"]],
    [
      "head-unpublished",
      ["head sha can't be blank", "field: head", '"field":"head"', "no ref found"],
    ],
    ["base-missing", ["field: base", '"field":"base"', "base does not exist"]],
    [
      "validation-error",
      ["http 422", "validation failed", "unprocessable", "no commits between", "invalid request"],
    ],
    [
      "provider-unavailable",
      [
        "http 502",
        "http 503",
        "http 504",
        "bad gateway",
        "service unavailable",
        "http 500",
        "internal server error",
        "something went wrong while executing your query",
        "could not resolve host",
        "connection refused",
        "timed out",
        "timeout",
      ],
    ],
  ];

// A GitHub GraphQL failure arrives as an HTTP 200 whose body carries `errors[]`; the provider reports
// it as a failed call with that JSON in its output and a summary whose wording need not match any
// REST phrase above. Each error's `type` is GitHub's closed vocabulary, so it is the
// reliable signal: read it from any JSON line of the output and map it, after the phrase rows (whose
// order stays load-bearing). #3390 flow 3 (run-53) ended as "unknown" for exactly this gap.
const GRAPHQL_ERROR_TYPE_REASONS: Readonly<Record<string, GitPullRequestRejectionReason>> = {
  NOT_FOUND: "not-found",
  FORBIDDEN: "permission-denied",
  RATE_LIMITED: "rate-limited",
  UNPROCESSABLE: "validation-error",
  SERVICE_UNAVAILABLE: "provider-unavailable",
};

function graphqlErrorType(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const type = (error as { readonly type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

function graphqlErrorTypes(output: string): readonly string[] {
  const types: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const errors = (parsed as { readonly errors?: unknown } | null)?.errors;
    if (!Array.isArray(errors)) continue;
    for (const error of errors) {
      const type = graphqlErrorType(error);
      if (type !== undefined) types.push(type);
    }
  }
  return types;
}

export function classifyGitPullRequestRejection(output: string): GitPullRequestRejectionReason {
  const haystack = output.toLowerCase();
  for (const [reason, phrases] of REJECTION_PHRASES) {
    if (phrases.some((phrase) => haystack.includes(phrase))) {
      return reason;
    }
  }
  for (const type of graphqlErrorTypes(output)) {
    const reason = GRAPHQL_ERROR_TYPE_REASONS[type];
    if (reason !== undefined) return reason;
  }
  return "unknown";
}

// Action hint only where the #473 vocabulary fits cleanly; the precise rejectionReason is the primary
// user-facing signal, so most reasons intentionally carry NO hint rather than a misleading one.
const REJECTION_ACTION_HINT: Readonly<
  Record<GitPullRequestRejectionReason, GitDeliveryRecoveryActionHint | undefined>
> = {
  "already-exists": undefined,
  "base-missing": undefined,
  "head-unpublished": "configure-upstream",
  "validation-error": undefined,
  "permission-denied": undefined,
  "not-found": undefined,
  "rate-limited": "wait-for-provider",
  "provider-unavailable": "wait-for-provider",
  unknown: undefined,
} as const;

export interface GitPullRequestRejection {
  readonly reason: GitPullRequestRejectionReason;
  readonly disposition: GitDeliveryRecoveryDisposition;
  readonly actionHint?: GitDeliveryRecoveryActionHint | undefined;
}

export function gitPullRequestRejectionFor(
  reason: GitPullRequestRejectionReason,
): GitPullRequestRejection {
  const actionHint = REJECTION_ACTION_HINT[reason];
  return {
    reason,
    disposition: gitPrRejectionToDisposition(reason),
    ...(actionHint !== undefined ? { actionHint } : {}),
  };
}

// ─── Effective policy (preview-predicts-execute) ─────────────────────────────────────────────────────

export interface GitPullRequestEffectivePolicy {
  readonly outcome: "allowed" | "blocked" | "approval-gated";
  readonly blockReason?: GitDeliveryBlockReason | undefined;
}

// Delegates to the contract-owned resolver so this gate and every preview surface resolve a
// `constrained` decision identically.
function constraintBlock(
  constraint: GitDeliveryConstraint,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  actionKind: "pr-create" | "pr-update",
): GitDeliveryBlockReason | undefined {
  return gitDeliveryConstraintBlockReason(constraint, {
    riskClass: gitDeliveryDefaultRiskClass(actionKind),
    targetBranchName: target,
    activeProviderCapabilities: capabilities,
  });
}

// The EFFECTIVE policy outcome for a specific PR base target: a `constrained` decision is resolved
// against the base branch (a protected/unlisted base reads as blocked). Approval state is not
// considered here (the preview has no approval), so an approval-gated decision reads as approval-gated.
export function evaluateGitPullRequestEffectivePolicy(
  decision: GitDeliveryPolicyDecision,
  baseTarget: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  actionKind: "pr-create" | "pr-update",
): GitPullRequestEffectivePolicy {
  if (decision.outcome === "allowed") {
    return { outcome: "allowed" };
  }
  if (decision.outcome === "blocked") {
    return { outcome: "blocked", blockReason: decision.reason };
  }
  const constraints =
    decision.outcome === "approval-gated" ? (decision.constraints ?? []) : decision.constraints;
  for (const constraint of constraints) {
    const reason = constraintBlock(constraint, baseTarget, capabilities, actionKind);
    if (reason !== undefined) {
      return { outcome: "blocked", blockReason: reason };
    }
  }
  return decision.outcome === "constrained"
    ? { outcome: "allowed" }
    : { outcome: "approval-gated" };
}

// ─── Lifecycle orchestration ─────────────────────────────────────────────────────────────────────────

export interface GitPullRequestRequest {
  readonly command: GitPullRequestCommand;
  readonly approval: GitDeliveryApprovalRequirement;
}

export interface GitPullRequestOrchestratorDeps {
  readonly adapter: GitPullRequestAdapter;
  readonly snapshot: GitWorktreeSnapshot;
  readonly orgPolicyPack?: GitDeliveryOrgPolicyPack | undefined;
  readonly repoPolicyPack?: GitDeliveryRepoPolicyPack | undefined;
  readonly activeProviderCapabilities?: readonly GitDeliveryProviderCapability[] | undefined;
  readonly now: () => number;
  readonly newActionId: () => string;
}

export interface GitPullRequestLifecycleResult {
  readonly lifecycle: GitMutationLifecycleResult;
  readonly rejection?: GitPullRequestRejection | undefined;
  readonly failure?: GitPrExecFailureDetail | undefined;
  readonly createdPrExternalId?: string | undefined;
  readonly createdPrIdentity?: GitPullRequestIdentity | undefined;
}

function prResolvedInputs(
  command: GitPullRequestCommand,
): GitDeliveryPrCreateInputs | GitDeliveryPrUpdateInputs {
  if (command.kind === "pr-create") {
    return {
      kind: "pr-create",
      verifiedCommitSha: command.verifiedCommitSha,
      headBranchName: command.headBranchName,
      baseBranchName: command.baseBranchName,
      titleByteLength: UTF8.encode(command.title).length,
      bodyByteLength: UTF8.encode(command.body).length,
      isDraft: command.isDraft,
    };
  }
  return {
    kind: "pr-update",
    verifiedCommitSha: command.verifiedCommitSha,
    prExternalId: command.prExternalId,
    headBranchName: command.headBranchName,
    baseBranchName: command.baseBranchName,
    titleByteLength: UTF8.encode(command.title).length,
    bodyByteLength: UTF8.encode(command.body).length,
    convertToDraft: command.convertToDraft,
    convertFromDraft: command.convertFromDraft,
  };
}

function buildPrPreview(command: GitPullRequestCommand): GitDeliveryActionPreview {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    affectedBranchName: command.headBranchName,
    wouldCreateRemoteBranch: false,
    wouldTriggerChecks: true,
  };
}

function assembleEnvelope(
  actionId: string,
  inputs: GitDeliveryPrCreateInputs | GitDeliveryPrUpdateInputs,
  policyDecision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  preview: GitDeliveryActionPreview,
  executionResult: GitDeliveryExecutionResult | undefined,
): GitDeliveryActionEnvelope {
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

type PrGate =
  | { readonly proceed: true }
  | {
      readonly proceed: false;
      readonly status: "approval-required";
      readonly approvers: readonly string[];
    }
  | {
      readonly proceed: false;
      readonly status: "policy-block";
      readonly reason: GitDeliveryBlockReason;
    };

function resolvePrGate(
  decision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  actionKind: "pr-create" | "pr-update",
  now: number,
): PrGate {
  if (decision.outcome === "allowed") {
    return { proceed: true };
  }
  if (decision.outcome === "blocked") {
    return { proceed: false, status: "policy-block", reason: decision.reason };
  }
  const constraints =
    decision.outcome === "approval-gated" ? (decision.constraints ?? []) : decision.constraints;
  for (const constraint of constraints) {
    const reason = constraintBlock(constraint, target, capabilities, actionKind);
    if (reason !== undefined) {
      return { proceed: false, status: "policy-block", reason };
    }
  }
  if (decision.outcome === "constrained") return { proceed: true };
  return resolvePrApprovalGate(decision, approval, now);
}

// Split out of resolvePrGate to keep that function under the repository complexity cap.
// KEIKO-0535: delegates to the one shared approval-gate resolver (git-approval-gate.ts) instead of
// re-deriving valid/expired/absent + KEIKO-0147's identity check locally, then maps the canonical
// result onto this file's own PrGate shape — the same shape every existing caller already
// consumes, so behavior is unchanged.
function resolvePrApprovalGate(
  decision: GitDeliveryPolicyDecision & { outcome: "approval-gated" },
  approval: GitDeliveryApprovalRequirement,
  now: number,
): PrGate {
  const gate = resolveGitDeliveryApprovalGate(decision, approval, now);
  if (gate.proceed) {
    return { proceed: true };
  }
  if (gate.status === "approval-required") {
    return { proceed: false, status: "approval-required", approvers: gate.approvers };
  }
  return { proceed: false, status: "policy-block", reason: gate.blockReason };
}

function prOutcomeFor(result: GitDeliveryExecutionResult): GitMutationOutcome {
  if (result.outcome === "succeeded") {
    return { status: "succeeded", executionResult: result };
  }
  const category: GitMutationFailureCategory =
    gitMutationCategoryForExecutionResult(result) ?? "execution-failure";
  if (category === "recovery-required") {
    return { status: "recovery-required", category, executionResult: result };
  }
  if (category === "provider-failure") {
    return { status: "failed", category, executionResult: result };
  }
  return { status: "failed", category: "execution-failure", executionResult: result };
}

interface PrPrep {
  readonly inputs: GitDeliveryPrCreateInputs | GitDeliveryPrUpdateInputs;
  readonly preflight: ReturnType<typeof evaluateGitPreflight>;
  readonly preview: GitDeliveryActionPreview;
  readonly policyDecision: GitDeliveryPolicyDecision;
  readonly actionId: string;
}

function preparePr(request: GitPullRequestRequest, deps: GitPullRequestOrchestratorDeps): PrPrep {
  const inputs = prResolvedInputs(request.command);
  const capabilities = deps.activeProviderCapabilities ?? [];
  const context: GitDeliveryPolicyContext = {
    actionKind: request.command.kind,
    // ONE derivation, shared with every preview surface (contracts): a PR targets its BASE branch.
    targetBranchName: gitDeliveryPolicyTargetBranchName(inputs),
    activeProviderCapabilities: capabilities,
  };
  return {
    inputs,
    preflight: evaluateGitPreflight(inputs, deps.snapshot),
    preview: buildPrPreview(request.command),
    policyDecision: evaluateGitPolicy(deps.orgPolicyPack, deps.repoPolicyPack, context),
    actionId: deps.newActionId(),
  };
}

function lifecycleFor(
  prep: PrPrep,
  approval: GitDeliveryApprovalRequirement,
  outcome: GitMutationOutcome,
  phaseReached: GitMutationLifecycleResult["phaseReached"],
  executionResult: GitDeliveryExecutionResult | undefined,
): GitMutationLifecycleResult {
  return {
    envelope: assembleEnvelope(
      prep.actionId,
      prep.inputs,
      prep.policyDecision,
      approval,
      prep.preview,
      executionResult,
    ),
    outcome,
    phaseReached,
    preflight: prep.preflight,
  };
}

async function runPrAdapter(
  command: GitPullRequestCommand,
  adapter: GitPullRequestAdapter,
): Promise<GitPrExecResult> {
  try {
    if (command.kind === "pr-create") {
      return await adapter.createPullRequest({
        ownerAndRepo: command.ownerAndRepo,
        headBranchName: command.headBranchName,
        baseBranchName: command.baseBranchName,
        title: command.title,
        body: command.body,
        isDraft: command.isDraft,
        verifiedCommitSha: command.verifiedCommitSha,
        ...(command.canonicalGitHubIdentity === undefined
          ? {}
          : { canonicalGitHubIdentity: command.canonicalGitHubIdentity }),
      });
    }
    return await adapter.updatePullRequest({
      ownerAndRepo: command.ownerAndRepo,
      prExternalId: command.prExternalId,
      headBranchName: command.headBranchName,
      baseBranchName: command.baseBranchName,
      title: command.title,
      body: command.body,
      convertToDraft: command.convertToDraft,
      convertFromDraft: command.convertFromDraft,
      verifiedCommitSha: command.verifiedCommitSha,
    });
  } catch {
    return {
      schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
      outcome: "failed",
      durationMs: 0,
      errorCode: "internal-error",
    };
  }
}

function prExecutionEvidence(result: GitPrExecResult): GitDeliveryExecutionResult {
  const { schemaVersion, outcome, durationMs, externalId, errorCode, partialDetail } = result;
  return {
    schemaVersion,
    outcome,
    durationMs,
    ...(externalId === undefined ? {} : { externalId }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(partialDetail === undefined
      ? {}
      : {
          partialDetail: {
            attemptedUnitCount: partialDetail.attemptedUnitCount,
            succeededUnitCount: partialDetail.succeededUnitCount,
          },
        }),
  };
}

function prFailureDetail(result: GitPrExecResult): Pick<GitPullRequestLifecycleResult, "failure"> {
  const projected = {
    rejectionReason: result.rejectionReason,
    failureClass: result.failureClass,
    identityIssue: result.identityIssue,
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    exitCode: result.exitCode,
    observedHeadSha: result.observedHeadSha,
    headInspection: result.headInspection === "unreadable" ? result.headInspection : undefined,
  } satisfies { [Key in keyof Required<GitPrExecFailureDetail>]: GitPrExecFailureDetail[Key] };
  const entries = Object.entries(projected).filter(([, value]) => value !== undefined);
  return entries.length === 0 ? {} : { failure: Object.fromEntries(entries) };
}

function createdIdentityResult(
  result: GitPrExecResult,
): Pick<GitPullRequestLifecycleResult, "createdPrIdentity"> {
  return result.outcome === "succeeded" && result.createdPrIdentity !== undefined
    ? { createdPrIdentity: result.createdPrIdentity }
    : {};
}

/**
 * Runs ONE governed pull request operation end-to-end: derive PR inputs → preflight (no local
 * precondition) → preview → policy → (only when policy permits and any approval is satisfied) execute
 * through the narrow PR adapter. Returns a kernel-shaped lifecycle result (so the #474 evidence builder
 * records it unchanged) plus the live provider-rejection descriptor when the provider rejected the
 * operation, and the provider-assigned PR number on a successful create.
 */
export async function runGitPullRequest(
  request: GitPullRequestRequest,
  deps: GitPullRequestOrchestratorDeps,
): Promise<GitPullRequestLifecycleResult> {
  const prep = preparePr(request, deps);

  if (!prep.preflight.ok) {
    const outcome: GitMutationOutcome = {
      status: "blocked",
      category: "preflight-block",
      findings: prep.preflight.blocking,
    };
    return { lifecycle: lifecycleFor(prep, request.approval, outcome, "preflight", undefined) };
  }

  const gate = resolvePrGate(
    prep.policyDecision,
    request.approval,
    request.command.baseBranchName,
    deps.activeProviderCapabilities ?? [],
    request.command.kind,
    deps.now(),
  );
  if (!gate.proceed) {
    const outcome: GitMutationOutcome =
      gate.status === "approval-required"
        ? { status: "approval-required", requiredApprovers: gate.approvers }
        : { status: "blocked", category: "policy-block", blockReason: gate.reason };
    return { lifecycle: lifecycleFor(prep, request.approval, outcome, "policy", undefined) };
  }

  const result = await runPrAdapter(request.command, deps.adapter);
  const executionEvidence = prExecutionEvidence(result);
  const outcome = prOutcomeFor(executionEvidence);
  const lifecycle = lifecycleFor(prep, request.approval, outcome, "result", executionEvidence);
  const { createdPrExternalId } = result;
  if (result.outcome !== "succeeded" && result.outcome !== "aborted") {
    const reason = result.rejectionReason ?? "unknown";
    return {
      lifecycle,
      rejection: gitPullRequestRejectionFor(reason),
      ...prFailureDetail(result),
      ...(createdPrExternalId !== undefined ? { createdPrExternalId } : {}),
    };
  }
  return {
    lifecycle,
    ...(createdPrExternalId !== undefined ? { createdPrExternalId } : {}),
    ...createdIdentityResult(result),
  };
}

// Re-export the contract bridges so the server/UI consume the error-code mapping from this gateway,
// keeping the publish/PR gateway surfaces symmetric.
export { gitPrRejectionToErrorCode } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";

export * from "./git-pr-body.js";
