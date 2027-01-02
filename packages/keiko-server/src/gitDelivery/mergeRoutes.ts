// Governed merge routes (Issue #478, Epic #470, ADR-0087).
//
//   * POST /api/git-delivery/merge/preview  — READ-ONLY. Reads the provider's content-free merge-readiness
//       facts and builds the pre-merge context: the readiness summary (mergeable + severity-ranked
//       blockers), the eligible merge strategies (policy ∩ provider capability — never a hard-coded UI
//       default), the recommendation, the effective policy decision, and whether final approval is
//       required. Records the observed availability without issuing a claim or mutating the repository.
//   * POST /api/git-delivery/merge/approve  — Mints the server-issued approval claim the default
//       approval-gated merge policy pack (KEIKO_DEFAULT_MERGE_POLICY_PACK) requires before execute may
//       proceed. Before this route existed, no HTTP path anywhere could produce a
//       GitDeliveryApprovalClaim: `GitDeliveryApprovalStore.issue()` was called only from unit tests,
//       so a merge gated by the default pack was unreachable from any UI surface by construction — the
//       final-approval checkbox in GovernedMergeCard confirmed nothing the server could verify. This
//       route rebuilds the EXACT typed GitMergeCommand the execute route would build from the identical
//       request body (the shared `validate()` below) and binds the mint to it, so the claim this
//       returns is redeemable by execute for that exact target only (same binding-hash rule consume()
//       already enforced). Attributed to the fixed local-operator principal: this product is
//       loopback-bound and single-user (ADR-0129/AGENTS.md §1), so there is no separate authenticated
//       end user to attribute the mint to beyond the one human at the keyboard.
//   * POST /api/git-delivery/merge/execute  — Governed. Drives the #478 merge gateway end-to-end through
//       executeGovernedMerge (preflight + policy + final-approval + the readiness gate + the dedicated
//       GitHub connector) and appends content-free evidence for the allowed AND blocked outcome
//       alike. Returns the typed provider-rejection reason + reused recovery hint and the merged /
//       branch-deleted flags.
//
// Content-free in evidence: only the merge inputs (PR number, strategy, delete flag) and outcome enter the
// ledger. CSRF + JSON content type are enforced centrally by server.ts.

import type {
  GitDeliveryApprovalClaim,
  GitDeliveryApprovalRequirement,
} from "@oscharko-dev/keiko-contracts";
import { isGitDeliveryMergeStrategyHint } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { GitMergeCommand, GitMergeProviderReadiness } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  resolveGitDeliveryApprovalRequirement,
  type ParsedGitDeliveryApprovalRequest,
} from "./approvalStore.js";
import { defaultMintableRepoPack } from "./policyPackMintability.js";
import {
  buildGitDeliveryMergePreview,
  executeGovernedMerge,
  gitDeliveryMergeExecuteResponse,
  KEIKO_DEFAULT_MERGE_POLICY_PACK,
  readMergeProviderReadiness,
  type GitDeliveryMergeSeams,
  type MergeAvailability,
} from "./mergeExecution.js";
import { isPlainObject, isOwnerAndRepo, isPrNumberString, isSafeGitRef } from "./requestGuards.js";
import {
  approvedRepositoryDigest,
  createGitDeliveryMutationValidator,
  createGitDeliveryWorktreeRequestErrors,
  gitDeliveryAuthorityContinuityGuard,
  gitDeliveryAuthorityGate,
  inspectGitDeliveryAuthority,
  logGitDeliveryRepositoryMismatch,
  prepareGitHubDeliveryRequest,
  type GitDeliveryAuthorityAuditSeams,
  type GitDeliveryAuthorityContinuityDenialCapture,
  type GitDeliveryAuthorityIdentity,
  type GitDeliveryWorktreeErrorCode,
  type GitDeliveryValidation,
  busyRefusal,
} from "./requestPreparation.js";
import { githubOriginDigest, type GitHubRepositoryOrigin } from "../github/repositoryOrigin.js";
import type { GitDeliveryDeliveredPullRequestAdmission } from "./runBoundAuthority.js";

// ─── Error envelope ───────────────────────────────────────────────────────────────────────────

export type GitDeliveryMergeErrorCode = GitDeliveryWorktreeErrorCode<"MERGE">;

const MERGE_REQUEST_ERRORS = createGitDeliveryWorktreeRequestErrors("MERGE");

// #3384 B5-8: the ONE place this route group names its request's GitHub mutation target for
// `prepareGitHubDeliveryRequest`'s repository-binding check.
function mergeOwnerAndRepoOf(value: ValidatedRequest): string {
  return value.command.ownerAndRepo;
}

// ─── Options ────────────────────────────────────────────────────────────────────────────────

export interface GitDeliveryMergeRouteOptions {
  readonly execution?: GitDeliveryMergeSeams;
}

const SHA_RE = /^[0-9a-fA-F]{7,64}$/;

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "projectId",
  "kind",
  "ownerAndRepo",
  "prExternalId",
  "baseBranchName",
  "headBranchName",
  "mergeStrategy",
  "deleteBranchAfterMerge",
  "expectedHeadRefHash",
  "expectedRepositoryDigest",
  "approval",
]);

interface ValidatedRequest {
  readonly projectId: string;
  readonly command: GitMergeCommand;
  readonly approval: ParsedGitDeliveryApprovalRequest;
  readonly expectedRepositoryDigest?: string;
}

function optionalBool(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

function parseExpectedHeadRefHash(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value === "string" && SHA_RE.test(value)) return { ok: true, value };
  return { ok: false };
}

function buildMergeCommand(parsed: Record<string, unknown>): GitMergeCommand | undefined {
  if (
    parsed.kind !== "merge" ||
    !isOwnerAndRepo(parsed.ownerAndRepo) ||
    !isPrNumberString(parsed.prExternalId) ||
    !isSafeGitRef(parsed.baseBranchName) ||
    !isSafeGitRef(parsed.headBranchName) ||
    !isGitDeliveryMergeStrategyHint(parsed.mergeStrategy)
  ) {
    return undefined;
  }
  const deleteBranchAfterMerge = optionalBool(parsed.deleteBranchAfterMerge);
  const expectedHead = parseExpectedHeadRefHash(parsed.expectedHeadRefHash);
  if (deleteBranchAfterMerge === undefined || !expectedHead.ok) {
    return undefined;
  }
  return {
    kind: "merge",
    ownerAndRepo: parsed.ownerAndRepo,
    prExternalId: parsed.prExternalId,
    baseBranchName: parsed.baseBranchName,
    headBranchName: parsed.headBranchName,
    mergeStrategy: parsed.mergeStrategy,
    deleteBranchAfterMerge,
    ...(expectedHead.value !== undefined ? { expectedHeadRefHash: expectedHead.value } : {}),
  };
}

const validateCommand = createGitDeliveryMutationValidator({
  allowedKeys: ALLOWED_KEYS,
  errors: MERGE_REQUEST_ERRORS,
  buildCommand: buildMergeCommand,
});

function validate(parsed: unknown): GitDeliveryValidation<ValidatedRequest> {
  const result = validateCommand(parsed);
  if (result.kind === "err" || !isPlainObject(parsed)) return result;
  const digest = parsed.expectedRepositoryDigest;
  if (digest === undefined) return result;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest))
    return { kind: "err", result: MERGE_REQUEST_ERRORS.badRequest } as const;
  return { kind: "ok", value: { ...result.value, expectedRepositoryDigest: digest } } as const;
}

// Shared by preview/approve/execute — the identical read/validate/resolve-workspace prologue plus
// the #3384 B5-8 repository-binding check against `mergeOwnerAndRepoOf`. Extracted purely to keep
// each call site under the repo's max-lines-per-function bar — no behavioral seam of its own.
async function prepareMergeRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): ReturnType<typeof prepareGitHubDeliveryRequest<ValidatedRequest>> {
  const prepared = await prepareGitHubDeliveryRequest<ValidatedRequest>(
    ctx,
    deps,
    MERGE_REQUEST_ERRORS,
    validate,
    mergeOwnerAndRepoOf,
  );
  if (!prepared.ok) return prepared;
  const expected = prepared.value.expectedRepositoryDigest;
  if (expected === undefined || expected === githubOriginDigest(prepared.origin)) return prepared;
  logGitDeliveryRepositoryMismatch(ctx, processServerLogSink());
  return {
    ok: false,
    result: MERGE_REQUEST_ERRORS.repositoryMismatch ?? MERGE_REQUEST_ERRORS.badRequest,
  };
}

// ─── Preview handler (read-only) ────────────────────────────────────────────────────────────────

export const createHandleMergePreview = (
  options: GitDeliveryMergeRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepareMergeRequest(ctx, deps);
    if (!prepared.ok) return prepared.result;
    const { workspace, origin } = prepared;
    const { command } = prepared.value;
    const repositoryDigest = githubOriginDigest(origin);
    const packs = seams.policyPacks ?? defaultMintableRepoPack(KEIKO_DEFAULT_MERGE_POLICY_PACK);
    const strategyPolicy = seams.strategyPolicy ?? {
      allowedStrategies: ["squash", "rebase", "merge-commit", "provider-default"],
    };
    const provider = await readMergeProviderReadiness(
      command,
      workspace,
      {
        ...seams,
        repositoryDigest,
        inspectAuthority: (observed) =>
          previewAuthority(deps, prepared.value, workspace, origin, observed),
      },
      correlationId,
      deps,
    );
    return {
      status: 200,
      body: deps.redactor({
        ...buildGitDeliveryMergePreview(command, provider, packs, strategyPolicy),
        mergeAuthority: provider.mergeAuthority,
        repositoryDigest,
        server: origin.webUrl,
      }),
    };
  };
};

// ─── Approve handler (mints the server-issued approval claim execute consumes) ────────────────────

export interface GitDeliveryMergeApproveResponseBody {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

// #3390: after the delivering run has settled, admission rests on that run's durable delivery
// record for exactly this pull request (runBoundAuthority.ts, `GitDeliveryDeliveredPullRequestAdmission`).
// The merge follows a human review that may take days, so no short-lived grant could carry it;
// the record can. The exact head is bound when the request names one (`expectedHeadRefHash`);
// the readiness preview immediately before dispatch re-checks the live head regardless. Absent
// store: nothing is admitted post-run, exactly like a missing `gitDeliveryAuthority`.
function deliveredPullRequestAdmission(
  deps: Pick<UiHandlerDeps, "codingRuntimeSnapshotStore">,
  command: GitMergeCommand,
  origin: GitHubRepositoryOrigin,
): GitDeliveryDeliveredPullRequestAdmission | undefined {
  const port = deps.codingRuntimeSnapshotStore?.deliveredPullRequests;
  if (port === undefined) return undefined;
  return {
    port,
    scope: {
      remoteDigest: githubOriginDigest(origin),
      prNumber: Number(command.prExternalId),
    },
    headSha: command.expectedHeadRefHash,
  };
}

function mergeAuthorityAudit(
  deps: Pick<UiHandlerDeps, "codingRuntimeSnapshotStore">,
  command: GitMergeCommand,
  origin: GitHubRepositoryOrigin,
  logSink: GitDeliveryMergeSeams["activityLog"],
): GitDeliveryAuthorityAuditSeams {
  return {
    logSink,
    // Approve and execute enforce the merge's mode-independent final approval on this command.
    deliveryApprovalDeferred: true,
    deliveredPullRequest: deliveredPullRequestAdmission(deps, command, origin),
  };
}

function previewAuthority(
  deps: UiHandlerDeps,
  { command, projectId }: ValidatedRequest,
  workspace: WorkspaceInfo,
  origin: GitHubRepositoryOrigin,
  provider: GitMergeProviderReadiness,
): MergeAvailability {
  if (
    provider.providerError === true ||
    provider.pullRequest === undefined ||
    provider.headRefHash === undefined
  )
    return "unavailable";
  const observed = { ...command, expectedHeadRefHash: provider.headRefHash };
  const authority = inspectGitDeliveryAuthority(
    deps,
    projectId,
    workspace,
    "merge",
    mergeAuthorityTarget(observed, origin),
    mergeAuthorityAudit(deps, observed, origin, undefined),
  );
  if (authority.allowed) return "available";
  return authority.reason === "accepted-run-unavailable" ? "no-code-task" : "unavailable";
}

export const createHandleMergeApprove = (
  options: GitDeliveryMergeRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    // Reuses the IDENTICAL `validate()` the preview/execute handlers use, so the GitMergeCommand this
    // mints against is byte-for-byte the same typed value execute will rebuild from the same request
    // body — the binding-hash consume() already enforces then matches by construction.
    const prepared = await prepareMergeRequest(ctx, deps);
    if (!prepared.ok) return prepared.result;
    const { workspace, origin } = prepared;
    const { projectId, command } = prepared.value;
    const authority = gitDeliveryAuthorityGate(
      ctx,
      deps,
      projectId,
      workspace,
      "merge",
      mergeAuthorityTarget(command, origin),
      mergeAuthorityAudit(deps, command, origin, seams.activityLog),
    );
    if (!authority.allowed) return authority.result;
    const store = seams.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
    const issued = store.issue({
      binding: {
        projectId,
        operation: "merge",
        command,
        runId: authority.runId,
        envelopeDigest: authority.envelopeDigest,
        ...approvedRepositoryDigest(origin),
      },
      approvedByUserId: GIT_DELIVERY_LOCAL_OPERATOR_ID,
      nowMs: (seams.now ?? Date.now)(),
    });
    const body: GitDeliveryMergeApproveResponseBody = {
      schemaVersion: "1",
      approval: issued.approval,
      expiresAt: new Date(issued.expiresAtMs).toISOString(),
    };
    return { status: 200, body: deps.redactor(body) };
  };
};

// ─── Execute handler (governed) ───────────────────────────────────────────────────────────────

function mergeAuthorityTarget(
  command: GitMergeCommand,
  origin: GitHubRepositoryOrigin,
): {
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly repositoryDigest: string;
} {
  return {
    headBranchName: command.headBranchName,
    baseBranchName: command.baseBranchName,
    repositoryDigest: githubOriginDigest(origin),
  };
}

type MergeAuthorityTarget = ReturnType<typeof mergeAuthorityTarget>;

interface GovernedMergeDispatch {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly seams: GitDeliveryMergeSeams;
  readonly command: GitMergeCommand;
  readonly origin: GitHubRepositoryOrigin;
  readonly verifiedApproval: GitDeliveryApprovalRequirement;
  readonly workspace: WorkspaceInfo;
  readonly projectId: string;
  readonly target: MergeAuthorityTarget;
  readonly authority: GitDeliveryAuthorityIdentity;
  readonly correlationId: string;
}

function mergeContinuityGuards({
  ctx,
  deps,
  projectId,
  workspace,
  target,
  authority,
  seams,
  command,
  origin,
}: GovernedMergeDispatch): Pick<
  GitDeliveryMergeSeams,
  "beforeRemoteDispatch" | "beforeMergeFollowUp"
> & { readonly authorityDenialCapture: GitDeliveryAuthorityContinuityDenialCapture } {
  const authorityDenialCapture: GitDeliveryAuthorityContinuityDenialCapture = {};
  const coordination = {
    ctx,
    deps,
    projectId,
    workspace,
    operation: "merge" as const,
    target,
    admitted: authority,
    next: seams.beforeRemoteDispatch,
    audit: {
      logSink: seams.activityLog,
      deliveryApprovalDeferred: true,
      deliveredPullRequest: deliveredPullRequestAdmission(deps, command, origin),
    },
  };
  return {
    authorityDenialCapture,
    beforeRemoteDispatch: gitDeliveryAuthorityContinuityGuard({
      ...coordination,
      denialCapture: authorityDenialCapture,
    }),
    // Keep checking and logging authority after GitHub accepted the write.
    beforeMergeFollowUp: gitDeliveryAuthorityContinuityGuard(coordination),
  };
}

// Runs the continuity-guarded dispatch: builds the guard (capturing a mid-flight denial's 403), calls
// the merge gateway, and — when the guard denied — returns that SAME 403 instead of projecting the
// gateway's synthetic no-spawn result as a misleading 200 internal failure. Split out of the handler
// purely to keep the handler under the repo's max-lines-per-function bar.
async function dispatchGovernedMerge(input: GovernedMergeDispatch): Promise<RouteResult> {
  const { deps, seams, command, verifiedApproval, workspace, correlationId } = input;
  const guards = mergeContinuityGuards(input);
  try {
    const result = await executeGovernedMerge(
      command,
      verifiedApproval,
      workspace,
      deps,
      { ...seams, ...guards, repositoryDigest: input.target.repositoryDigest },
      correlationId,
    );
    // The continuity guard denied mid-flight (revoked/replaced authority): nothing was dispatched, and
    // `result` is the gateway's synthetic no-spawn stand-in. Return the SAME 403 the up-front admission
    // gate would have returned, not a 200 that projects the stand-in as a retryable internal failure.
    if (guards.authorityDenialCapture.result !== undefined)
      return guards.authorityDenialCapture.result;
    return { status: 200, body: deps.redactor(gitDeliveryMergeExecuteResponse(result)) };
  } catch (error) {
    return busyRefusal(error) ?? MERGE_REQUEST_ERRORS.worktreeUnavailable;
  }
}

async function handleMergeExecute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  seams: GitDeliveryMergeSeams,
): Promise<RouteResult> {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const prepared = await prepareMergeRequest(ctx, deps);
  if (!prepared.ok) return prepared.result;
  const { workspace, origin } = prepared;
  const { projectId, command, approval } = prepared.value;
  const target = mergeAuthorityTarget(command, origin);
  const authority = gitDeliveryAuthorityGate(
    ctx,
    deps,
    projectId,
    workspace,
    "merge",
    target,
    mergeAuthorityAudit(deps, command, origin, seams.activityLog),
  );
  if (!authority.allowed) return authority.result;
  const verifiedApproval = resolveGitDeliveryApprovalRequirement(approval, {
    store: seams.approvalStore,
    binding: {
      projectId,
      operation: "merge",
      command,
      runId: authority.runId,
      envelopeDigest: authority.envelopeDigest,
      ...approvedRepositoryDigest(origin),
    },
    nowMs: (seams.now ?? Date.now)(),
  });
  if (verifiedApproval === undefined) return MERGE_REQUEST_ERRORS.badRequest;
  return dispatchGovernedMerge({
    ctx,
    deps,
    seams,
    command,
    origin,
    verifiedApproval,
    workspace,
    projectId,
    target,
    authority,
    correlationId,
  });
}

export const createHandleMergeExecute = (
  options: GitDeliveryMergeRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return (ctx, deps) => handleMergeExecute(ctx, deps, seams);
};

// ─── Route group ───────────────────────────────────────────────────────────────────────────────

export const createGitDeliveryMergeRouteGroup = (
  options: GitDeliveryMergeRouteOptions = {},
): readonly HumanRouteTableEntry[] => [
  {
    method: "POST",
    pattern: "/api/git-delivery/merge/preview",
    handler: createHandleMergePreview(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/merge/approve",
    handler: createHandleMergeApprove(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/merge/execute",
    handler: createHandleMergeExecute(options),
  },
];

export const GIT_DELIVERY_MERGE_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryMergeRouteGroup();
