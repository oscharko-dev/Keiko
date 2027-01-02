// Governed remote publish routes: read-only preview + governed execute (Issue #476, Epic #470).
//
//   * POST /api/git-delivery/push/preview  — READ-ONLY. Builds the pre-publish risk context: the remote
//       target, the risk class, would-create-remote-branch / force-blocked flags, the preflight findings
//       (incl. non-fast-forward and missing-upstream), and the policy decision. Never mutates, never
//       records evidence. Reports the freshly-read local head as `headCommitSha` (#3394 review) so the
//       caller can capture it and resubmit it as `verifiedCommitSha` at approve/execute time — preview
//       itself never requires the field, since there is nothing to pin or drift against on a single,
//       self-contained read.
//   * POST /api/git-delivery/push/approve  — Mints the server-issued approval claim an issue-bound push
//       requires before execute may proceed (#3387, ADR-0138 D2/D4, epic #3384 correction 5: a delivery
//       effect is approval-required in every mode, including Full access — never mode-denied merely
//       because the mode is lower). Mirrors createHandleCommitApprove/createHandleMergeApprove exactly:
//       rebuilds the EXACT typed GitPushCommand the execute route would build from the identical request
//       body (the shared `validate()` below) and binds the mint to it plus the admitted run's
//       runId/envelopeDigest, so the claim this returns is redeemable by execute for that exact push
//       only — a claim minted for a different command, run, or operation never matches. A person's own
//       push (`userInitiated`, personPush.ts) binds to the digest of the review they confirmed instead.
//   * POST /api/git-delivery/push/execute  — Governed. Drives the #476 publish gateway end-to-end through
//       executeGovernedPublish (preflight + policy + approval + the dedicated push-only adapter) and
//       appends content-free evidence for the allowed AND blocked outcome alike. Returns the typed
//       publish-rejection reason + reused recovery hint so a rejected push can be recovered without
//       guessing. An accepted run's push now requires an actually consumed, server-issued claim — a
//       request that supplies no claim (or an unredeemed `{ required: false }`) is refused with
//       `approval-required`, mirroring the commit route's unapproved-mutation closure (#3386).
//
// Content-free throughout: counts, flags, typed codes, branch/remote NAMES only — never command output,
// diff content, secrets, or credentials. CSRF + JSON content type are enforced centrally by server.ts.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GitPushCommand, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { errorBody } from "../route-error.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  resolveGitDeliveryApprovalRequirement,
  type GitDeliveryApprovalBinding,
  type ParsedGitDeliveryApprovalRequest,
} from "./approvalStore.js";
import { approvedDeliveryResult } from "./approvalResult.js";
import { logGitDeliveryApprovalEvent, parseVerifiedCommitSha } from "./approvalEvents.js";
import {
  logGitDeliveryMutationFailure,
  isSnapshotReadFailure,
  gitDeliveryTerminationHandler,
  readWorktreeSnapshotFor,
} from "./execution.js";
import { defaultMintableRepoPack } from "./policyPackMintability.js";
import {
  buildGitDeliveryPushPreview,
  executeGovernedPublish,
  gitDeliveryPublishExecuteResponse,
  KEIKO_DEFAULT_PUBLISH_POLICY_PACK,
  type GitDeliveryPublishSeams,
} from "./pushExecution.js";
import { isSafeGitRef } from "./requestGuards.js";
import {
  createGitDeliveryMutationValidator,
  createGitDeliveryPreviewValidator,
  createGitDeliveryWorktreeRequestErrors,
  gitDeliveryAuthorityContinuityGuard,
  gitDeliveryAuthorityGate,
  prepareGitDeliveryRequest,
  type GitDeliveryAuthorityContinuityDenialCapture,
  type GitDeliveryAuthorityIdentity,
  type GitDeliveryWorktreeErrorCode,
  busyRefusal,
} from "./requestPreparation.js";
import {
  createTrustedGitDeliveryBranchProtectionReader,
  signatureRequirementOf,
  type GitDeliverySignatureRequirement,
} from "./branchProtectionPreflight.js";
import { personPush, type PersonPushRequest } from "./personPush.js";
import { personSendStanding } from "./personSend.js";
import {
  approvePersonSend,
  PersonSendDispatchError,
  reviewPersonSend,
  sendPersonSend,
} from "./personSendFlow.js";
import { withGitSendingSwitch } from "./sendingSwitch.js";

// ─── Error envelope ───────────────────────────────────────────────────────────────────────────

export type GitDeliveryPushErrorCode = GitDeliveryWorktreeErrorCode<"PUSH">;

const PUSH_REQUEST_ERRORS = createGitDeliveryWorktreeRequestErrors("PUSH");

// ─── Options ────────────────────────────────────────────────────────────────────────────────

export interface GitDeliveryPushRouteOptions {
  readonly execution?: GitDeliveryPublishSeams;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "projectId",
  "remoteAlias",
  "remoteBranchName",
  "sourceBranchName",
  "forcePush",
  "setUpstreamTracking",
  "verifiedCommitSha",
  "approval",
  "userInitiated",
  "reviewDigest",
]);

function optionalBool(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

// #3394 review, finding 1: `pushApprovalBinding` (below) hashes the WHOLE typed command, so a
// client that states which commit it previewed/approved binds the approval to that content, not
// merely to branch names + flags -- an approval minted for one `verifiedCommitSha` no longer
// matches a request that later names a different one, however the local branch has moved in
// between. Mandatory for approve/execute (a caller that omits it, or sends a malformed value, is
// refused as `GIT_DELIVERY_PUSH_BAD_REQUEST` — fail closed, never a silent unpinned push): every
// governed push now dispatches through the SHA-pinned path (`git-publish-gateway.ts`'s
// `verifiedPushArgv`), which publishes exactly that commit regardless of what the branch currently
// points to -- the same mechanism `draftDeliveryService.ts` already trusts for the autonomous
// delivery path. Parsing itself is shared with `prRoutes.ts` via `approvalEvents.ts`'s
// `parseVerifiedCommitSha` (#3394 review: was duplicated byte-for-byte between the two routes).
//
// PREVIEW is the one exception: `buildPartialPushCommand`/`validatePreview` below build every OTHER
// operand identically but never require this field — a read-only preview mints nothing and executes
// nothing, so there is no approval binding for an omitted/stale value to corrupt. The preview
// handler resolves the field itself from the freshly-read local snapshot before evaluating preflight
// (see `resolvePreviewPushCommand`), and reports that same value back as `headCommitSha` for the
// caller to capture and resubmit.

// The operands every push command needs regardless of route strictness.
interface PartialPushCommand {
  readonly sourceBranchName: string;
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  readonly forcePush: boolean;
  readonly setUpstreamTracking: boolean;
}

// Builds the shared operands from validated ref + boolean fields, or undefined when any is malformed.
// `verifiedCommitSha` is deliberately NOT part of this shape — see the file-header comment above.
function buildPartialPushCommand(parsed: Record<string, unknown>): PartialPushCommand | undefined {
  if (
    !isSafeGitRef(parsed.remoteAlias) ||
    !isSafeGitRef(parsed.remoteBranchName) ||
    !isSafeGitRef(parsed.sourceBranchName)
  ) {
    return undefined;
  }
  const forcePush = optionalBool(parsed.forcePush);
  const setUpstreamTracking = optionalBool(parsed.setUpstreamTracking);
  if (forcePush === undefined || setUpstreamTracking === undefined) {
    return undefined;
  }
  return {
    sourceBranchName: parsed.sourceBranchName,
    remoteAlias: parsed.remoteAlias,
    remoteBranchName: parsed.remoteBranchName,
    forcePush,
    setUpstreamTracking,
  };
}

// Builds the typed push command APPROVE/EXECUTE require: the shared operands plus a mandatory,
// well-formed `verifiedCommitSha` (fail-closed: undefined on absence or a malformed value).
function buildPushCommand(parsed: Record<string, unknown>): GitPushCommand | undefined {
  const partial = buildPartialPushCommand(parsed);
  if (partial === undefined) return undefined;
  const verifiedCommitSha = parseVerifiedCommitSha(parsed.verifiedCommitSha);
  if (!verifiedCommitSha.ok || verifiedCommitSha.value === undefined) return undefined;
  return { kind: "push", ...partial, verifiedCommitSha: verifiedCommitSha.value };
}

const pushValidation = { allowedKeys: ALLOWED_KEYS, errors: PUSH_REQUEST_ERRORS };
const validate = createGitDeliveryMutationValidator({
  ...pushValidation,
  buildCommand: buildPushCommand,
});
const validatePreview = createGitDeliveryPreviewValidator({
  ...pushValidation,
  buildCommand: buildPartialPushCommand,
});

// A push cannot legitimately target an unborn HEAD (there is nothing to push), so this all-zero
// object id is never a real commit — used only so a preview against an unborn HEAD still produces a
// well-formed command; the resulting `verified-commit-drifted` finding is the correct, fail-closed
// outcome (there is no live head to pin to).
const UNBORN_HEAD_PLACEHOLDER_SHA = "0".repeat(40);

// Resolves the preview-only push command from the freshly-read snapshot: `verifiedCommitSha` is
// ALWAYS the server's own live local head, never a client-supplied value (preview has no approval to
// bind, so there is nothing for a stale client value to corrupt) — this makes preview's own
// `verified-commit-drifted` preflight comparison a tautology (by construction, it can never fire for
// a single, self-contained read) and is exactly the value reported back as `headCommitSha`.
function resolvePreviewPushCommand(
  partial: PartialPushCommand,
  snapshot: GitWorktreeSnapshot,
): GitPushCommand {
  return {
    kind: "push",
    ...partial,
    verifiedCommitSha: snapshot.headSha ?? UNBORN_HEAD_PLACEHOLDER_SHA,
  };
}

async function pushSignatureRequirement(
  workspace: WorkspaceInfo,
  command: GitPushCommand,
  deps: UiHandlerDeps,
  seams: GitDeliveryPublishSeams,
  correlationId: string,
): Promise<GitDeliverySignatureRequirement> {
  const reader =
    seams.branchProtectionReader ??
    createTrustedGitDeliveryBranchProtectionReader(
      gitDeliveryTerminationHandler(seams, correlationId),
      { deps, correlationId },
    );
  try {
    return signatureRequirementOf(
      await reader(workspace, command.remoteAlias, command.remoteBranchName),
    );
  } catch {
    return "unavailable";
  }
}

/** A repository that is there and could not be read is not "not a Git repository". */
const REPOSITORY_READ_FAILED: RouteResult = {
  status: 409,
  body: errorBody(
    "GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED",
    "Keiko could not read the repository. Nothing was sent. Try again.",
  ),
};

function isInsideRepository(folder: string): boolean {
  if (existsSync(join(folder, ".git"))) return true;
  const parent = dirname(folder);
  return parent !== folder && isInsideRepository(parent);
}

/** What the person or run is told; only a failed read may say that nothing was sent. */
function failedPushResult(workspace: WorkspaceInfo, error: unknown): RouteResult {
  const busy = busyRefusal(error);
  if (busy !== undefined) return busy;
  return isSnapshotReadFailure(error) && isInsideRepository(workspace.root)
    ? REPOSITORY_READ_FAILED
    : PUSH_REQUEST_ERRORS.worktreeUnavailable;
}

/** A push stopped by a throw: the cause goes to the Activity Log unless the dispatch wrote it. */
function unreadableWorktree(
  seams: GitDeliveryPublishSeams,
  workspace: WorkspaceInfo,
  correlationId: string,
  error: unknown,
): RouteResult {
  if (error instanceof PersonSendDispatchError) return failedPushResult(workspace, error.cause);
  logGitDeliveryMutationFailure(
    seams.activityLog ?? processServerLogSink(),
    "push",
    "snapshot",
    error,
    correlationId,
  );
  return failedPushResult(workspace, error);
}

type ConfirmedPush = Extract<ReturnType<typeof validate>, { readonly kind: "ok" }>["value"];

/** The person's own way for approve and send, or undefined for an accepted run's request. */
function personPushOf(
  route: Pick<PersonPushRequest, "ctx" | "deps" | "seams" | "workspace" | "correlationId">,
  value: ConfirmedPush,
  run: (request: PersonPushRequest) => Promise<RouteResult>,
): Promise<RouteResult> | undefined {
  const { person, projectId, command } = value;
  if (person === undefined) return undefined;
  const standing = personSendStanding(route.ctx, route.deps, route.workspace);
  const request = { ...route, projectId, command, standing, reviewDigest: person.reviewDigest };
  return run(request).catch((error: unknown) =>
    unreadableWorktree(route.seams, route.workspace, route.correlationId, error),
  );
}

// ─── Preview handler (read-only) ────────────────────────────────────────────────────────────────

export const createHandlePushPreview = (
  options: GitDeliveryPushRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  const now = (): number => (seams.now ?? Date.now)();
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepareGitDeliveryRequest(
      ctx,
      deps,
      PUSH_REQUEST_ERRORS,
      validatePreview,
    );
    if (!prepared.ok) return prepared.result;
    const { workspace } = prepared;
    const { command: partial, person, projectId } = prepared.value;
    const packs = withGitSendingSwitch(
      deps,
      seams.policyPacks ?? defaultMintableRepoPack(KEIKO_DEFAULT_PUBLISH_POLICY_PACK),
    );
    try {
      const snapshot = await readWorktreeSnapshotFor(workspace, seams, now, correlationId);
      const command = resolvePreviewPushCommand(partial, snapshot);
      const signatureRequirement = await pushSignatureRequirement(
        workspace,
        command,
        deps,
        seams,
        correlationId,
      );
      const preview = buildGitDeliveryPushPreview(command, snapshot, packs, signatureRequirement);
      const standing = personSendStanding(ctx, deps, workspace);
      const request = { ctx, deps, seams, workspace, projectId, correlationId, command, standing };
      const review =
        person === undefined
          ? {}
          : { review: (await reviewPersonSend(personPush, request, snapshot)).review };
      return { status: 200, body: deps.redactor({ ...preview, ...review }) };
    } catch (error) {
      return unreadableWorktree(seams, workspace, correlationId, error);
    }
  };
};

// ─── Execute handler (governed) ───────────────────────────────────────────────────────────────

// #3394 review: `command` is embedded and hashed WHOLE (gitDeliveryApprovalBindingHash ->
// canonicalise), so once `buildPushCommand` carries a caller-supplied `verifiedCommitSha`, this
// binding is automatically content-sensitive to it -- an approval minted for one commit no longer
// `matches()`/`consume()`s against an execute request naming a different one, closing the gap where
// a binding built only from branch names/flags stayed valid however far the branch had since moved.
function pushApprovalBinding(
  projectId: string,
  command: GitPushCommand,
  authority: GitDeliveryAuthorityIdentity,
): GitDeliveryApprovalBinding {
  return {
    projectId,
    operation: "push",
    command,
    runId: authority.runId,
    envelopeDigest: authority.envelopeDigest,
  };
}

interface PushMutationInput {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly seams: GitDeliveryPublishSeams;
  readonly projectId: string;
  readonly workspace: WorkspaceInfo;
  readonly command: GitPushCommand;
  readonly approval: ParsedGitDeliveryApprovalRequest;
  readonly authority: GitDeliveryAuthorityIdentity;
  readonly target: { readonly headBranchName: string; readonly remoteBranchName: string };
  readonly correlationId: string;
}

// #3387 (ADR-0138 D2): mirrors commitApprovalRequiredBlock (commitRoutes.ts) exactly — an accepted
// run's push requires an actually consumed, server-issued claim regardless of what the repo/org
// policy pack decides; a pack that never names "approval-gated" for push must not silently
// substitute for the human approval this closes. Reuses the kernel's own shared outcome vocabulary
// (GitPublishOutcome["status"] already carries "approval-required" for the pack-driven
// approval-gated path — see gitDeliveryPublishExecuteResponse in pushExecution.ts) rather than
// inventing a second, parallel status for the identical governance outcome.
function pushApprovalRequiredBlock(deps: Pick<UiHandlerDeps, "redactor">): RouteResult {
  return {
    status: 200,
    body: deps.redactor({
      schemaVersion: "1",
      status: "approval-required",
      actionKind: "push",
    }),
  };
}

function pushContinuitySeams(input: PushMutationInput): GitDeliveryPublishSeams & {
  readonly authorityDenialCapture: GitDeliveryAuthorityContinuityDenialCapture;
} {
  const { ctx, deps, projectId, workspace, target, authority, seams } = input;
  const authorityDenialCapture: GitDeliveryAuthorityContinuityDenialCapture = {};
  const continuity = {
    ctx,
    deps,
    projectId,
    workspace,
    operation: "push" as const,
    target,
    admitted: authority,
    audit: { logSink: seams.activityLog, deliveryApprovalDeferred: true },
  };
  return {
    ...seams,
    authoritySource: "accepted-run",
    authorityDenialCapture,
    beforeRemoteDispatch: gitDeliveryAuthorityContinuityGuard({
      ...continuity,
      next: seams.beforeRemoteDispatch,
      denialCapture: authorityDenialCapture,
    }),
    // A refusal of local tracking is logged separately from the already confirmed push outcome.
    beforeUpstreamTracking: gitDeliveryAuthorityContinuityGuard({
      ...continuity,
      next: seams.beforeUpstreamTracking,
    }),
  };
}

// Resolves the approval requirement, arms the continuity guard, drives the publish gateway, and
// projects the content-free response. Extracted from createHandlePushExecute's returned handler
// purely to stay under the function-length budget (AGENTS.md §6) — no behavioral seam of its own.
async function runPushMutation(input: PushMutationInput): Promise<RouteResult> {
  const { deps, seams, projectId, workspace, command, approval, authority } = input;
  const verifiedApproval = resolveGitDeliveryApprovalRequirement(approval, {
    store: seams.approvalStore,
    binding: pushApprovalBinding(projectId, command, authority),
    nowMs: (seams.now ?? Date.now)(),
  });
  if (verifiedApproval === undefined) return PUSH_REQUEST_ERRORS.badRequest;
  if (!verifiedApproval.required) {
    logGitDeliveryApprovalEvent(
      seams.activityLog ?? processServerLogSink(),
      "git.delivery.push.approval.required",
      "push",
      input.correlationId,
      authority.runId,
    );
    return pushApprovalRequiredBlock(deps);
  }
  const guarded = pushContinuitySeams(input);
  try {
    const result = await executeGovernedPublish(
      command,
      verifiedApproval,
      workspace,
      deps,
      guarded,
      input.correlationId,
    );
    if (guarded.authorityDenialCapture.result !== undefined)
      return guarded.authorityDenialCapture.result;
    return { status: 200, body: deps.redactor(gitDeliveryPublishExecuteResponse(result)) };
  } catch (error) {
    // A failed snapshot read wrote its own line; anything else is logged here.
    if (!isSnapshotReadFailure(error))
      logGitDeliveryMutationFailure(
        seams.activityLog ?? processServerLogSink(),
        "push",
        "dispatch",
        error,
        input.correlationId,
      );
    return failedPushResult(workspace, error);
  }
}

export const createHandlePushExecute = (
  options: GitDeliveryPushRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepareGitDeliveryRequest(ctx, deps, PUSH_REQUEST_ERRORS, validate);
    if (!prepared.ok) return prepared.result;
    const { workspace } = prepared;
    const { projectId, command, approval } = prepared.value;
    const route = { ctx, deps, seams, workspace, correlationId };
    const byPerson = personPushOf(route, prepared.value, (request) =>
      sendPersonSend(personPush, request, approval),
    );
    if (byPerson !== undefined) return byPerson;
    const target = {
      headBranchName: command.sourceBranchName,
      remoteBranchName: command.remoteBranchName,
    };
    const authority = gitDeliveryAuthorityGate(ctx, deps, projectId, workspace, "push", target, {
      logSink: seams.activityLog,
      // Final-audit F2/#3390 (ADR-0138 D2, #3387): push's own execute path already enforces a
      // mandatory, mode-independent consumed approval below (`pushApprovalRequiredBlock`), so this
      // coarse admission layer defers to it instead of demanding a second claim.
      deliveryApprovalDeferred: true,
    });
    if (!authority.allowed) return authority.result;
    return runPushMutation({
      ctx,
      deps,
      seams,
      projectId,
      workspace,
      command,
      approval,
      authority,
      target,
      correlationId,
    });
  };
};

// ─── Approve handler (mints the server-issued approval claim execute consumes) ────────────────────

export const createHandlePushApprove = (
  options: GitDeliveryPushRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    // Reuses the same validator as execute, so the GitPushCommand this
    // mints against is byte-for-byte the same typed value execute will rebuild from the same request
    // body — the binding-hash consume() already enforces then matches by construction.
    const prepared = await prepareGitDeliveryRequest(ctx, deps, PUSH_REQUEST_ERRORS, validate);
    if (!prepared.ok) return prepared.result;
    const { workspace } = prepared;
    const { projectId, command } = prepared.value;
    const route = { ctx, deps, seams, workspace, correlationId };
    const byPerson = personPushOf(route, prepared.value, (request) =>
      approvePersonSend(personPush, request),
    );
    if (byPerson !== undefined) return byPerson;
    const target = {
      headBranchName: command.sourceBranchName,
      remoteBranchName: command.remoteBranchName,
    };
    const authority = gitDeliveryAuthorityGate(ctx, deps, projectId, workspace, "push", target, {
      logSink: seams.activityLog,
      // Final-audit F2/#3390 (ADR-0138 D2, #3387): push's own execute path already enforces a
      // mandatory, mode-independent consumed approval below (`pushApprovalRequiredBlock`), so this
      // coarse admission layer defers to it instead of demanding a second claim.
      deliveryApprovalDeferred: true,
    });
    if (!authority.allowed) return authority.result;
    return approvedDeliveryResult(deps, seams, correlationId, {
      op: "git.delivery.push.approval.minted",
      operation: "push",
      binding: pushApprovalBinding(projectId, command, authority),
      origin: authority.runId,
    });
  };
};

// ─── Route group ───────────────────────────────────────────────────────────────────────────────

export const createGitDeliveryPushRouteGroup = (
  options: GitDeliveryPushRouteOptions = {},
): readonly HumanRouteTableEntry[] => [
  {
    method: "POST",
    pattern: "/api/git-delivery/push/preview",
    handler: createHandlePushPreview(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/push/approve",
    handler: createHandlePushApprove(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/push/execute",
    handler: createHandlePushExecute(options),
  },
];

export const GIT_DELIVERY_PUSH_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryPushRouteGroup();
