// Governed GitHub pull request routes (Issue #477, Epic #470, ADR-0086).
//
//   * POST /api/git-delivery/pr/preview  — READ-ONLY. Builds the pre-create context: the synthesized,
//       user-editable metadata draft (title/body/risk narrative), the readiness summary (objectExists vs
//       reviewReady) with structured blockers, the draft-vs-ready recommendation, the reviewer/label/
//       linkage suggestions, and the effective policy decision. Never mutates, never records evidence.
//   * POST /api/git-delivery/pr/approve  — Mints the server-issued approval claim an issue-bound draft
//       PR requires before execute may proceed (#3387, ADR-0138 D2/D4, epic #3384 correction 5: a
//       delivery effect is approval-required in every mode, including Full access — never mode-denied
//       merely because the mode is lower). Mirrors createHandleCommitApprove/createHandleMergeApprove
//       exactly: rebuilds the EXACT typed GitPullRequestCommand the execute route would build from the
//       identical request body (the shared `validate()` below) and binds the mint to it plus the
//       admitted run's runId/envelopeDigest, so the claim this returns is redeemable by execute for
//       that exact create/update proposal only — a claim minted for a different command, run, or
//       operation never matches. A person's own new pull request (`userInitiated`,
//       personPullRequest.ts) binds to the digest of the review they confirmed instead.
//   * POST /api/git-delivery/pr/execute  — Governed. Drives the #477 PR gateway end-to-end through
//       executeGovernedPullRequest (preflight + policy + approval + the GitHub pull-request provider) and
//       appends content-free evidence for the allowed AND blocked outcome alike. Returns the typed
//       provider-rejection reason + reused recovery hint so a rejected operation recovers without
//       guessing, and the provider-assigned PR number on a successful create. An accepted run's PR
//       create/update now requires an actually consumed, server-issued claim — a request that supplies
//       no claim (or an unredeemed `{ required: false }`) is refused with `approval-required`,
//       mirroring the commit route's unapproved-mutation closure (#3386).
//
// Content-free in evidence: title/body strings flow to the provider but only their byte lengths enter
// the ledger. CSRF + JSON content type are enforced centrally by server.ts.

import type { GitDeliveryApprovalRequirement } from "@oscharko-dev/keiko-contracts";
import type { GitPullRequestCommand, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import {
  resolveGitDeliveryApprovalRequirement,
  type GitDeliveryApprovalBinding,
} from "./approvalStore.js";
import { approvedDeliveryResult } from "./approvalResult.js";
import { logGitDeliveryApprovalEvent, parseVerifiedCommitSha } from "./approvalEvents.js";
import { logGitDeliveryPreconditionFailure, readWorktreeSnapshotFor } from "./execution.js";
import { personPullRequest, type PersonPullRequestRequest } from "./personPullRequest.js";
import { personSendStanding } from "./personSend.js";
import {
  approvePersonSend,
  PersonSendDispatchError,
  reviewPersonSend,
  sendPersonSend,
} from "./personSendFlow.js";
import { defaultMintableRepoPack } from "./policyPackMintability.js";
import {
  buildGitDeliveryPrPreview,
  executeGovernedPullRequest,
  gitDeliveryPrExecuteResponse,
  KEIKO_DEFAULT_PR_POLICY_PACK,
  type GitDeliveryPullRequestSeams,
} from "./prExecution.js";
import {
  createGitDeliveryPrMarkReadyRouteGroup,
  type GitDeliveryPrMarkReadyRouteOptions,
} from "./prMarkReadyExecution.js";
import {
  isNonEmptyString,
  isOwnerAndRepo,
  isPrNumberString,
  isSafeGitRef,
} from "./requestGuards.js";
import { githubOriginDigest, type GitHubRepositoryOrigin } from "../github/repositoryOrigin.js";
import {
  approvedRepositoryDigest,
  bindGitHubOrigin,
  createGitDeliveryMutationValidator,
  createGitDeliveryPreviewValidator,
  createGitDeliveryWorktreeRequestErrors,
  gitDeliveryAuthorityContinuityGuard,
  gitDeliveryAuthorityGate,
  prepareGitDeliveryRequest,
  type GitDeliveryAuthorityContinuityDenialCapture,
  type GitDeliveryAuthorityGate,
  type GitDeliveryAuthorityIdentity,
  type GitDeliveryWorktreeErrorCode,
  type PreparedGitDeliveryRequest,
  busyRefusal,
} from "./requestPreparation.js";
import { withGitSendingSwitch } from "./sendingSwitch.js";

// ─── Error envelope ───────────────────────────────────────────────────────────────────────────

export type GitDeliveryPrErrorCode = GitDeliveryWorktreeErrorCode<"PR">;

const PR_REQUEST_ERRORS = createGitDeliveryWorktreeRequestErrors("PR");

// #3384 B5-8: the ONE place this route group names its request's GitHub mutation target for
// `prepareGitHubDeliveryRequest`'s repository-binding check — both `pr-create` and `pr-update`
// commands carry `ownerAndRepo` at the same position.
function prOwnerAndRepoOf(value: { readonly command: { readonly ownerAndRepo: string } }): string {
  return value.command.ownerAndRepo;
}

// ─── Options ────────────────────────────────────────────────────────────────────────────────

export interface GitDeliveryPrRouteOptions {
  readonly execution?: GitDeliveryPullRequestSeams;
  // #3389: the mark-ready mint/execute routes are mounted alongside create/update/preview on this
  // same route group (routes.ts imports the GIT_DELIVERY_PR_ROUTE_GROUP const, never a second group)
  // — this seam lets tests inject a fake mark-ready adapter/approval-store independently of the
  // generic PR execution seams above.
  readonly markReady?: GitDeliveryPrMarkReadyRouteOptions;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "projectId",
  "kind",
  "ownerAndRepo",
  "headBranchName",
  "baseBranchName",
  "title",
  "body",
  "isDraft",
  "prExternalId",
  "convertToDraft",
  "convertFromDraft",
  "verifiedCommitSha",
  "approval",
  "userInitiated",
  "reviewDigest",
]);

function optionalBool(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

function isBodyString(value: unknown): value is string {
  // A PR body may be empty; it must still be a string.
  return typeof value === "string";
}

// PR analogue of the #3394 review finding against pushRoutes.ts's `pushApprovalBinding`:
// `prApprovalBinding` (below) hashes the WHOLE typed command, so a client that states which head
// commit it previewed/approved binds the approval to that content, not merely to branch names/
// title/body -- an approval minted for one `verifiedCommitSha` no longer matches a request that
// later names a different one, however far `headBranchName` has since moved in between. Mandatory
// for approve/execute (fail closed on absence or a malformed value — `GIT_DELIVERY_PR_BAD_REQUEST`);
// PREVIEW is the one exception, exactly mirroring pushRoutes.ts (see `buildPartialPrCommand` /
// `validatePreview` below and that file's header comment for the full reasoning). Parsing itself is
// shared with pushRoutes.ts via `approvalEvents.ts`'s `parseVerifiedCommitSha` (#3394 review: was
// duplicated byte-for-byte between the two routes).

type PartialCreateCommand = Omit<
  Extract<GitPullRequestCommand, { kind: "pr-create" }>,
  "verifiedCommitSha"
>;
type PartialUpdateCommand = Omit<
  Extract<GitPullRequestCommand, { kind: "pr-update" }>,
  "verifiedCommitSha"
>;
type PartialPrCommand = PartialCreateCommand | PartialUpdateCommand;

function buildPartialCreateCommand(
  parsed: Record<string, unknown>,
): PartialCreateCommand | undefined {
  if (
    !isOwnerAndRepo(parsed.ownerAndRepo) ||
    !isSafeGitRef(parsed.headBranchName) ||
    !isSafeGitRef(parsed.baseBranchName) ||
    !isNonEmptyString(parsed.title) ||
    !isBodyString(parsed.body)
  ) {
    return undefined;
  }
  const isDraft = optionalBool(parsed.isDraft);
  if (isDraft === undefined) return undefined;
  return {
    kind: "pr-create",
    ownerAndRepo: parsed.ownerAndRepo,
    headBranchName: parsed.headBranchName,
    baseBranchName: parsed.baseBranchName,
    title: parsed.title,
    body: parsed.body,
    isDraft,
  };
}

function buildCreateCommand(parsed: Record<string, unknown>): GitPullRequestCommand | undefined {
  const partial = buildPartialCreateCommand(parsed);
  if (partial === undefined) return undefined;
  const verifiedCommitSha = parseVerifiedCommitSha(parsed.verifiedCommitSha);
  if (!verifiedCommitSha.ok || verifiedCommitSha.value === undefined) return undefined;
  return { ...partial, verifiedCommitSha: verifiedCommitSha.value };
}

// Narrowing guard: when true, the shared string operands are all valid strings on `parsed`.
interface ValidUpdateFields {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
}

function hasValidUpdateFields(
  parsed: Record<string, unknown>,
): parsed is Record<string, unknown> & ValidUpdateFields {
  return (
    isOwnerAndRepo(parsed.ownerAndRepo) &&
    isPrNumberString(parsed.prExternalId) &&
    isSafeGitRef(parsed.headBranchName) &&
    isSafeGitRef(parsed.baseBranchName) &&
    isNonEmptyString(parsed.title) &&
    isBodyString(parsed.body)
  );
}

// Exactly one of convert-to-draft / convert-from-draft may be set; both default to false.
//
// #3389 (epic #3384 correction 1): `convertFromDraft` (draft->ready) is REJECTED here unconditionally
// — it is never a valid field on the generic `pr-update` command. Before this change the transition
// executed under the run-bound authority gate alone, with no one-use approval bound to the exact
// PR/head/base facts (the approval-less path AC3 requires closed). The transition is reachable ONLY
// through the dedicated `pr-mark-ready` intent (prMarkReadyExecution.ts), whose approval binds
// exactly those facts and re-verifies them immediately before and after the mutation. `convertToDraft`
// (ready->draft) is unaffected: it is not the transition this correction closes.
function parseConvertFlags(
  parsed: Record<string, unknown>,
): { convertToDraft: boolean; convertFromDraft: boolean } | undefined {
  const convertToDraft = optionalBool(parsed.convertToDraft);
  const convertFromDraft = optionalBool(parsed.convertFromDraft);
  if (convertToDraft === undefined || convertFromDraft === undefined) return undefined;
  if (convertFromDraft) return undefined;
  return { convertToDraft, convertFromDraft: false };
}

function buildPartialUpdateCommand(
  parsed: Record<string, unknown>,
): PartialUpdateCommand | undefined {
  if (!hasValidUpdateFields(parsed)) return undefined;
  const converts = parseConvertFlags(parsed);
  if (converts === undefined) return undefined;
  return {
    kind: "pr-update",
    ownerAndRepo: parsed.ownerAndRepo,
    prExternalId: parsed.prExternalId,
    headBranchName: parsed.headBranchName,
    baseBranchName: parsed.baseBranchName,
    title: parsed.title,
    body: parsed.body,
    convertToDraft: converts.convertToDraft,
    convertFromDraft: converts.convertFromDraft,
  };
}

function buildUpdateCommand(parsed: Record<string, unknown>): GitPullRequestCommand | undefined {
  const partial = buildPartialUpdateCommand(parsed);
  if (partial === undefined) return undefined;
  const verifiedCommitSha = parseVerifiedCommitSha(parsed.verifiedCommitSha);
  if (!verifiedCommitSha.ok || verifiedCommitSha.value === undefined) return undefined;
  return { ...partial, verifiedCommitSha: verifiedCommitSha.value };
}

function buildPartialPrCommand(parsed: Record<string, unknown>): PartialPrCommand | undefined {
  if (parsed.kind === "pr-create") return buildPartialCreateCommand(parsed);
  if (parsed.kind === "pr-update") return buildPartialUpdateCommand(parsed);
  return undefined;
}

function buildPrCommand(parsed: Record<string, unknown>): GitPullRequestCommand | undefined {
  if (parsed.kind === "pr-create") return buildCreateCommand(parsed);
  if (parsed.kind === "pr-update") return buildUpdateCommand(parsed);
  return undefined;
}

const prValidation = { allowedKeys: ALLOWED_KEYS, errors: PR_REQUEST_ERRORS };
const validate = createGitDeliveryMutationValidator({
  ...prValidation,
  buildCommand: buildPrCommand,
});
const validatePreview = createGitDeliveryPreviewValidator({
  ...prValidation,
  buildCommand: buildPartialPrCommand,
});

// Mirrors pushRoutes.ts's own placeholder exactly: a PR cannot legitimately be proposed from an
// unborn HEAD, so this all-zero object id is never a real commit — used only so a preview against
// one still produces a well-formed command.
const UNBORN_HEAD_PLACEHOLDER_SHA = "0".repeat(40);

// Resolves the preview-only PR command from the freshly-read LOCAL snapshot (mirrors
// pushRoutes.ts's `resolvePreviewPushCommand`): `verifiedCommitSha` is always the server's own live
// local head, never a client-supplied value, since preview mints no approval for a stale value to
// corrupt.
function resolvePreviewPrCommand(
  partial: PartialPrCommand,
  snapshot: GitWorktreeSnapshot,
): GitPullRequestCommand {
  const verifiedCommitSha = snapshot.headSha ?? UNBORN_HEAD_PLACEHOLDER_SHA;
  return { ...partial, verifiedCommitSha };
}

/** The repository could not be read: the cause goes to the Activity Log, nothing was sent. */
function unreadableWorktree(
  seams: GitDeliveryPullRequestSeams,
  correlationId: string,
  kind: GitPullRequestCommand["kind"],
  error: unknown,
): RouteResult {
  if (!(error instanceof PersonSendDispatchError))
    logGitDeliveryPreconditionFailure(
      seams.activityLog ?? processServerLogSink(),
      kind,
      error,
      correlationId,
    );
  return busyRefusal(error) ?? PR_REQUEST_ERRORS.worktreeUnavailable;
}

type PrRoute = Omit<
  PersonPullRequestRequest,
  "command" | "projectId" | "reviewDigest" | "standing"
>;
type ConfirmedPr = Extract<ReturnType<typeof validate>, { readonly kind: "ok" }>["value"];

/** The person's own way for approve and send, or undefined for an accepted run's request. */
function personPullRequestOf(
  route: PrRoute,
  { person, projectId, command }: ConfirmedPr,
  run: (request: PersonPullRequestRequest) => Promise<RouteResult>,
): Promise<RouteResult> | undefined {
  if (person === undefined) return undefined;
  // Changing an existing pull request stays with the run that owns it and its description panel.
  if (command.kind !== "pr-create") return Promise.resolve(PR_REQUEST_ERRORS.badRequest);
  const standing = personSendStanding(route.ctx, route.deps, route.workspace);
  return run({
    ...route,
    projectId,
    command,
    standing,
    reviewDigest: person.reviewDigest,
  }).catch((error: unknown) =>
    unreadableWorktree(route.seams, route.correlationId, command.kind, error),
  );
}

// ─── Preview handler (read-only) ────────────────────────────────────────────────────────────────

type PreparedPrPreview = Extract<
  PreparedGitDeliveryRequest<
    Extract<ReturnType<typeof validatePreview>, { readonly kind: "ok" }>["value"]
  >,
  { readonly ok: true }
>;

// The person's review names what is wrong with the repository instead of answering a code, and the
// preview beside it is judged by the same rules.
async function previewWithReview(
  route: PrRoute,
  { command: partial, projectId }: PreparedPrPreview["value"],
): Promise<RouteResult> {
  const { ctx, deps, seams, workspace, correlationId } = route;
  const now = seams.now ?? Date.now;
  const snapshot = await readWorktreeSnapshotFor(workspace, seams, now, correlationId);
  const command = resolvePreviewPrCommand(partial, snapshot);
  if (command.kind !== "pr-create") return PR_REQUEST_ERRORS.badRequest;
  const standing = personSendStanding(ctx, deps, workspace);
  const request = { ...route, projectId, command, standing };
  const { review, packs } = await reviewPersonSend(personPullRequest, request, snapshot);
  const preview = buildGitDeliveryPrPreview(command, snapshot, packs);
  return { status: 200, body: deps.redactor({ ...preview, review }) };
}

async function previewForRun(
  { ctx, deps, seams, correlationId }: PrRoute,
  request: PreparedPrPreview,
): Promise<RouteResult> {
  const prepared = await bindGitHubOrigin(ctx, deps, PR_REQUEST_ERRORS, request, prOwnerAndRepoOf);
  if (!prepared.ok) return prepared.result;
  const packs = withGitSendingSwitch(
    deps,
    seams.policyPacks ?? defaultMintableRepoPack(KEIKO_DEFAULT_PR_POLICY_PACK),
  );
  const now = seams.now ?? Date.now;
  const snapshot = await readWorktreeSnapshotFor(prepared.workspace, seams, now, correlationId);
  const command = resolvePreviewPrCommand(prepared.value.command, snapshot);
  return { status: 200, body: deps.redactor(buildGitDeliveryPrPreview(command, snapshot, packs)) };
}

export const createHandlePrPreview = (
  options: GitDeliveryPrRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const request = await prepareGitDeliveryRequest(ctx, deps, PR_REQUEST_ERRORS, validatePreview);
    if (!request.ok) return request.result;
    const route = { ctx, deps, seams, workspace: request.workspace, correlationId };
    try {
      return await (request.value.person === undefined
        ? previewForRun(route, request)
        : previewWithReview(route, request.value));
    } catch (error) {
      return unreadableWorktree(seams, correlationId, request.value.command.kind, error);
    }
  };
};

// ─── Execute handler (governed) ───────────────────────────────────────────────────────────────

function prAuthorityTarget(
  command: GitPullRequestCommand,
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

// #3394-class review (PR analogue): `command` is embedded and hashed WHOLE
// (gitDeliveryApprovalBindingHash -> canonicalise), so once `buildCreateCommand`/`buildUpdateCommand`
// carry a caller-supplied `verifiedCommitSha`, this binding is automatically content-sensitive to it
// -- an approval minted for one commit no longer `matches()`/`consume()`s against an execute request
// naming a different one, closing the gap where a binding built only from branch names/title/body
// stayed valid however far the head branch had since moved.
function prApprovalBinding(
  projectId: string,
  command: GitPullRequestCommand,
  authority: GitDeliveryAuthorityIdentity,
  origin: GitHubRepositoryOrigin,
): GitDeliveryApprovalBinding {
  return {
    projectId,
    operation: "pr",
    command,
    runId: authority.runId,
    envelopeDigest: authority.envelopeDigest,
    ...approvedRepositoryDigest(origin),
  };
}

type PrAuthorityTarget = ReturnType<typeof prAuthorityTarget>;

// Shared by execute and approve — both admit the SAME "pull-request" operation with the SAME
// deferral (final-audit F2/#3390: PR create/update's own execute path already enforces a
// mandatory, mode-independent consumed approval, so this coarse admission layer defers to it
// instead of demanding a second claim). Extracted purely to keep both call sites under the repo's
// max-lines-per-function bar — no behavioral seam of its own.
function prAuthorityGate(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  projectId: string,
  workspace: WorkspaceInfo,
  target: PrAuthorityTarget,
  activityLog: ServerLogSink | undefined,
): GitDeliveryAuthorityGate {
  return gitDeliveryAuthorityGate(ctx, deps, projectId, workspace, "pull-request", target, {
    logSink: activityLog,
    deliveryApprovalDeferred: true,
  });
}

// #3387 (ADR-0138 D2): mirrors commitApprovalRequiredBlock (commitRoutes.ts) exactly — an accepted
// run's PR create/update requires an actually consumed, server-issued claim regardless of what the
// repo/org policy pack decides; a pack that never names "approval-gated" for pr-create/pr-update
// must not silently substitute for the human approval this closes. Reuses the kernel's own shared
// outcome vocabulary (GitPullRequestOutcome["status"] already carries "approval-required" for the
// pack-driven approval-gated path — see gitDeliveryPrExecuteResponse in prExecution.ts) rather than
// inventing a second, parallel status for the identical governance outcome.
function prApprovalRequiredBlock(
  deps: Pick<UiHandlerDeps, "redactor">,
  command: GitPullRequestCommand,
): RouteResult {
  return {
    status: 200,
    body: deps.redactor({
      schemaVersion: "1",
      status: "approval-required",
      actionKind: command.kind,
    }),
  };
}

interface GovernedPrDispatch {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly seams: GitDeliveryPullRequestSeams;
  readonly command: GitPullRequestCommand;
  readonly verifiedApproval: GitDeliveryApprovalRequirement;
  readonly workspace: WorkspaceInfo;
  readonly projectId: string;
  readonly target: PrAuthorityTarget;
  readonly authority: GitDeliveryAuthorityIdentity;
  readonly correlationId: string;
}

// Runs the continuity-guarded dispatch: builds the guard (capturing a mid-flight denial's 403), calls
// the PR gateway, and — when the guard denied — returns that SAME 403 instead of projecting the
// gateway's synthetic no-spawn result as a misleading 200 internal failure. Split out of the handler
// purely to keep the handler under the repo's max-lines-per-function bar.
async function dispatchGovernedPr(input: GovernedPrDispatch): Promise<RouteResult> {
  const {
    ctx,
    deps,
    seams,
    command,
    verifiedApproval,
    workspace,
    projectId,
    target,
    authority,
    correlationId,
  } = input;
  const denialCapture: GitDeliveryAuthorityContinuityDenialCapture = {};
  const beforeRemoteDispatch = gitDeliveryAuthorityContinuityGuard({
    ctx,
    deps,
    projectId,
    workspace,
    operation: "pull-request",
    target,
    admitted: authority,
    next: seams.beforeRemoteDispatch,
    denialCapture,
    audit: { logSink: seams.activityLog, deliveryApprovalDeferred: true },
  });
  try {
    const result = await executeGovernedPullRequest(
      command,
      verifiedApproval,
      workspace,
      deps,
      {
        ...seams,
        authoritySource: "accepted-run",
        beforeRemoteDispatch,
        authorityDenialCapture: denialCapture,
        repositoryDigest: target.repositoryDigest,
      },
      correlationId,
    );
    // The continuity guard denied mid-flight (revoked/replaced authority): nothing was dispatched, and
    // `result` is the gateway's synthetic no-spawn stand-in. Return the SAME 403 the up-front admission
    // gate would have returned, not a 200 that projects the stand-in as a retryable internal failure.
    if (denialCapture.result !== undefined) return denialCapture.result;
    return { status: 200, body: deps.redactor(gitDeliveryPrExecuteResponse(result)) };
  } catch (error) {
    return busyRefusal(error) ?? PR_REQUEST_ERRORS.worktreeUnavailable;
  }
}

async function handlePrExecute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  seams: GitDeliveryPullRequestSeams,
): Promise<RouteResult> {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const request = await prepareGitDeliveryRequest(ctx, deps, PR_REQUEST_ERRORS, validate);
  if (!request.ok) return request.result;
  const route = { ctx, deps, seams, workspace: request.workspace, correlationId };
  const byPerson = personPullRequestOf(route, request.value, (confirmed) =>
    sendPersonSend(personPullRequest, confirmed, request.value.approval),
  );
  if (byPerson !== undefined) return byPerson;
  const prepared = await bindGitHubOrigin(ctx, deps, PR_REQUEST_ERRORS, request, prOwnerAndRepoOf);
  if (!prepared.ok) return prepared.result;
  const { workspace, origin } = prepared;
  const { projectId, command, approval } = prepared.value;
  const target = prAuthorityTarget(command, origin);
  const authority = prAuthorityGate(ctx, deps, projectId, workspace, target, seams.activityLog);
  if (!authority.allowed) return authority.result;
  const verifiedApproval = resolveGitDeliveryApprovalRequirement(approval, {
    store: seams.approvalStore,
    binding: prApprovalBinding(projectId, command, authority, origin),
    nowMs: (seams.now ?? Date.now)(),
  });
  if (verifiedApproval === undefined) return PR_REQUEST_ERRORS.badRequest;
  if (!verifiedApproval.required) {
    logGitDeliveryApprovalEvent(
      seams.activityLog ?? processServerLogSink(),
      "git.delivery.pr.approval.required",
      "pr",
      correlationId,
      authority.runId,
    );
    return prApprovalRequiredBlock(deps, command);
  }
  return dispatchGovernedPr({
    ctx,
    deps,
    seams,
    command,
    verifiedApproval,
    workspace,
    projectId,
    target,
    authority,
    correlationId,
  });
}

export const createHandlePrExecute = (
  options: GitDeliveryPrRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return (ctx, deps) => handlePrExecute(ctx, deps, seams);
};

// ─── Approve handler (mints the server-issued approval claim execute consumes) ────────────────────

export const createHandlePrApprove = (
  options: GitDeliveryPrRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    // Reuses the same validator as execute, so the
    // GitPullRequestCommand this mints against is byte-for-byte the same typed value execute will
    // rebuild from the same request body — the binding-hash consume() already enforces then matches
    // by construction.
    const request = await prepareGitDeliveryRequest(ctx, deps, PR_REQUEST_ERRORS, validate);
    if (!request.ok) return request.result;
    const byPerson = personPullRequestOf(
      { ctx, deps, seams, workspace: request.workspace, correlationId },
      request.value,
      (confirmed) => approvePersonSend(personPullRequest, confirmed),
    );
    if (byPerson !== undefined) return byPerson;
    const prepared = await bindGitHubOrigin(
      ctx,
      deps,
      PR_REQUEST_ERRORS,
      request,
      prOwnerAndRepoOf,
    );
    if (!prepared.ok) return prepared.result;
    const { workspace, origin } = prepared;
    const { projectId, command } = prepared.value;
    const target = prAuthorityTarget(command, origin);
    const authority = prAuthorityGate(ctx, deps, projectId, workspace, target, seams.activityLog);
    if (!authority.allowed) return authority.result;
    return approvedDeliveryResult(deps, seams, correlationId, {
      op: "git.delivery.pr.approval.minted",
      operation: "pr",
      binding: prApprovalBinding(projectId, command, authority, origin),
      origin: authority.runId,
    });
  };
};

// ─── Route group ───────────────────────────────────────────────────────────────────────────────

export const createGitDeliveryPrRouteGroup = (
  options: GitDeliveryPrRouteOptions = {},
): readonly HumanRouteTableEntry[] => [
  {
    method: "POST",
    pattern: "/api/git-delivery/pr/preview",
    handler: createHandlePrPreview(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr/approve",
    handler: createHandlePrApprove(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr/execute",
    handler: createHandlePrExecute(options),
  },
  // #3389: the mark-ready mint/execute route DEFINITIONS live only in prMarkReadyExecution.ts
  // (createGitDeliveryPrMarkReadyRouteGroup) — spread here rather than re-listed, so this route
  // table and that module's own route group can never drift apart.
  ...createGitDeliveryPrMarkReadyRouteGroup(options.markReady),
];

export const GIT_DELIVERY_PR_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryPrRouteGroup();
