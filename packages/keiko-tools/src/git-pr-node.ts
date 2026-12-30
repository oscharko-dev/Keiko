// Governed pull request adapter (ADR-0086).
//
// The workspace-bound provider owns GitHub transport. This adapter keeps the existing approval,
// live-head and native-identity checks, and converts rejected operations to closed delivery outcomes.
// The adapter can access GitHub only through the typed pull-request provider.

import type { GitDeliveryExecutionResult } from "@oscharko-dev/keiko-contracts";
import {
  gitDeliveryExecutionResult,
  gitDeliveryExitFailure,
  gitDeliveryInvocationFailure,
} from "./git-delivery-command-context.js";
import type {
  GitPullRequestIdentity,
  GitPullRequestRejectionReason,
} from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { PR_DESCRIPTION_ATTRIBUTION } from "@oscharko-dev/keiko-contracts/runtime/pr-description-region";
import {
  assertPrCreateRequest,
  assertPrHeadRequest,
  assertPrReadRequest,
  assertPrUpdateRequest,
  classifyGitPullRequestRejection,
  gitPrRejectionToErrorCode,
  isGithubNodeId,
  isPrNumber,
  type GitPrCreateExecRequest,
  type GitPrExecResult,
  type GitPrMarkReadyExecRequest,
  type GitPrMarkReadyExecResult,
  type GitPrReadHeadRequest,
  type GitPrReadRequest,
  type GitPrUpdateExecRequest,
  type GitPullRequestInspectionAdapter,
  type GitPullRequestMarkReadyAdapter,
  type GitPrInspectionResult,
} from "./git-pr-gateway.js";
import {
  explainCreatedGitPrIdentity,
  parseGitPrBranchHead,
  parseGitPrIdentity,
  parseGitPrIdentityList,
} from "./git-pr-identity.js";
import {
  assertPrBodyReadRequest,
  assertPrBodyUpdateRequest,
  parseGitPrBody,
  type GitPullRequestBodyAdapter,
  type GitPrBody,
  type GitPrBodyUpdateRequest,
} from "./git-pr-body.js";
import { CommandCancelledError } from "./errors.js";
import { gitRemoteReadWasRedacted } from "./git-remote-read-context.js";
import { redact } from "@oscharko-dev/keiko-security";
import { defaultOutputScrubSecrets } from "./exec.js";
import { GOVERNED_GIT_REMOTE_SANDBOX_POLICY, type CommandResult } from "./types.js";

export type GitPullRequestProviderCall =
  | {
      readonly kind: "pull";
      readonly request: GitPrReadRequest;
      readonly view: "identity" | "body" | "node-id";
    }
  | {
      readonly kind: "head";
      readonly request: GitPrReadHeadRequest;
      readonly view: "commit" | "open-pulls";
    }
  | { readonly kind: "create"; readonly request: GitPrCreateExecRequest }
  | { readonly kind: "update"; readonly request: GitPrUpdateExecRequest }
  | { readonly kind: "body-update"; readonly request: GitPrBodyUpdateRequest }
  | {
      readonly kind: "set-draft";
      readonly request: GitPrReadRequest;
      readonly nodeId: string;
      readonly draft: boolean;
    };

export type GitPullRequestProvider = (
  call: GitPullRequestProviderCall,
  signal: AbortSignal,
) => Promise<CommandResult>;

export interface GitPullRequestAdapterDependencies {
  readonly provider: GitPullRequestProvider;
  readonly signal?: AbortSignal | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly reportFailure?:
    ((phase: "invocation" | "validation" | "inspection", error: unknown) => void) | undefined;
}

function executionResult<
  Result extends GitPrExecResult | GitPrMarkReadyExecResult = GitPrExecResult,
>(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<Result>,
): Result {
  return { ...gitDeliveryExecutionResult(outcome, durationMs), ...extra } as Result;
}

interface RunContext {
  readonly provider: GitPullRequestProvider;
  readonly signal: AbortSignal;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly reportFailure: GitPullRequestAdapterDependencies["reportFailure"];
}

function buildRunContext(deps: GitPullRequestAdapterDependencies): RunContext {
  return {
    provider: deps.provider,
    signal: deps.signal ?? new AbortController().signal,
    processEnv: deps.processEnv ?? process.env,
    reportFailure: deps.reportFailure,
  };
}

function rejectionFromExit(result: CommandResult): GitPrExecResult {
  return gitDeliveryExitFailure(
    result,
    "provider-unavailable",
    classifyGitPullRequestRejection,
    gitPrRejectionToErrorCode,
  );
}

function pullWriteFailure(result: CommandResult): GitPrExecResult | undefined {
  if (result.timedOut) return rejectionFromExit(result);
  if (result.truncated && (result.exitCode === 0 || result.stderr.length === 0)) {
    return executionResult("failed", result.durationMs, {
      errorCode: "internal-error",
      failureClass: "output-truncated",
      ...outputFacts(result),
    });
  }
  return result.exitCode === 0 ? undefined : rejectionFromExit(result);
}

function failureFromThrow(error: unknown, durationMs: number): GitPrExecResult {
  const result = gitDeliveryInvocationFailure(error, durationMs, "provider-unavailable");
  return result.errorCode === "internal-error"
    ? { ...result, failureClass: "invocation-error" }
    : result;
}

async function runPullRequestOperation(
  ctx: RunContext,
  call: GitPullRequestProviderCall,
): Promise<CommandResult | Error> {
  const { reportFailure } = ctx;
  try {
    ctx.signal.throwIfAborted();
    return await ctx.provider(call, ctx.signal);
  } catch (error) {
    if (ctx.signal.aborted) return new CommandCancelledError("GitHub pull request cancelled");
    reportFailure?.("invocation", error);
    return error instanceof Error ? error : new Error("Pull request connector operation failed");
  }
}

// A noncanonical create returns the provider's numeric pull request ID.
function parsePrNumber(stdout: string): string | undefined {
  const number = stdout.trim();
  return isPrNumber(number) ? number : undefined;
}

function parseNodeId(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  return isGithubNodeId(trimmed) ? trimmed : undefined;
}

// #3394 review, finding 2: the shared pre/post live-head check both `createPullRequest` and
// `updatePullRequest` run — mirrors `markPullRequestReady`'s existing pre/post pattern (isPreMutationDrift
// / isPostMutationDrift above) using the already production-implemented `readBranchHead` read
// (a typed head ref read validated by `parseGitPrBranchHead`,
// independent of whether a PR exists yet — works identically for create and update). Factored into one
// helper (rather than duplicated per command kind) to stay under the repository's complexity/line
// budgets (AGENTS.md §6).
interface LiveHeadCheck {
  readonly matches: boolean;
  readonly observedHeadSha: string | undefined;
  /** Why the head could not be read, as the provider reports it: nothing is known of the branch. */
  readonly unread?: GitPullRequestRejectionReason | "invalid-response";
}

function unreadHead(observed: GitPrInspectionResult<string>): Pick<LiveHeadCheck, "unread"> {
  if (observed.ok) return {};
  return { unread: observed.reason === "unknown" ? "invalid-response" : observed.reason };
}

async function checkLiveHead(
  ctx: RunContext,
  req: GitPrReadHeadRequest,
  verifiedCommitSha: string,
): Promise<LiveHeadCheck> {
  const observed = await readBranchHeadFor(ctx, req);
  return {
    matches: observed.ok && observed.value === verifiedCommitSha,
    observedHeadSha: observed.ok ? observed.value : undefined,
    ...unreadHead(observed),
  };
}

function preconditionFailedResult(check: LiveHeadCheck): GitPrExecResult {
  const { unread, observedHeadSha } = check;
  const invalidResponse = unread === "invalid-response";
  const rejectionReason = invalidResponse ? undefined : unread;
  return executionResult("failed", 0, {
    errorCode: "precondition-failed",
    ...(invalidResponse ? { headInspection: "unreadable" } : {}),
    ...(rejectionReason === undefined ? {} : { rejectionReason }),
    ...(observedHeadSha === undefined ? {} : { observedHeadSha }),
  });
}

// The PR now exists (or was already updated); the operator must be able to find it, so the
// create-specific `createdPrExternalId`/`createdPrIdentity` fields are preserved even though the
// outcome is downgraded to "failed" — never return the plain success once a post-dispatch drift is
// observed (a caught drift silently reported as "succeeded" is exactly the gap finding 2 closes).
function draftedButDriftedResult(
  dispatched: GitPrExecResult,
  check: LiveHeadCheck,
): GitPrExecResult {
  return {
    ...dispatched,
    outcome: "failed",
    errorCode: "precondition-failed",
    ...(check.observedHeadSha === undefined ? {} : { observedHeadSha: check.observedHeadSha }),
  };
}

type PullRequestWrite = Extract<GitPullRequestProviderCall, { kind: "create" | "update" }>;

async function writePullRequest(ctx: RunContext, call: PullRequestWrite): Promise<GitPrExecResult> {
  const req = call.request;
  const headReq = { ownerAndRepo: req.ownerAndRepo, headBranchName: req.headBranchName };
  const pre = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  if (!pre.matches) {
    return preconditionFailedResult(pre);
  }
  const dispatched = await dispatchPullRequestWrite(ctx, call);
  if (dispatched.outcome !== "succeeded") {
    return dispatched;
  }
  const post = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  return post.matches ? dispatched : draftedButDriftedResult(dispatched, post);
}

async function dispatchPullRequestWrite(
  ctx: RunContext,
  call: PullRequestWrite,
): Promise<GitPrExecResult> {
  const { reportFailure } = ctx;
  try {
    if (call.kind === "create") assertPrCreateRequest(call.request);
    else assertPrUpdateRequest(call.request);
  } catch (error) {
    reportFailure?.("validation", error);
    return executionResult("failed", 0, {
      errorCode: "internal-error",
      ...(call.kind === "create" ? { failureClass: "argv-invalid" as const } : {}),
    });
  }
  const result = await runPullRequestOperation(ctx, call);
  if (result instanceof Error) return failureFromThrow(result, 0);
  const failure = pullWriteFailure(result);
  if (failure !== undefined) return failure;
  return call.kind === "create"
    ? createdPullRequestResult(call.request, result)
    : finishPullRequestUpdate(ctx, call.request, result.durationMs);
}

function createdPullRequestResult(
  req: GitPrCreateExecRequest,
  result: CommandResult,
): GitPrExecResult {
  if (req.canonicalGitHubIdentity === true) return canonicalCreateResult(req, result);
  const createdPrExternalId = parsePrNumber(result.stdout);
  if (createdPrExternalId === undefined) {
    // An unparsable number means the provider gave us nothing the caller can reference. Reporting success
    // without an id would strand the UI on a PR it cannot open — fail closed instead.
    return executionResult("failed", result.durationMs, {
      errorCode: "internal-error",
      failureClass: "number-unparsable",
      ...outputFacts(result),
    });
  }
  return executionResult("succeeded", result.durationMs, { createdPrExternalId });
}

function canonicalCreateResult(
  req: GitPrCreateExecRequest,
  result: CommandResult,
): GitPrExecResult {
  // The provider may well have created the pull request by now (rehearsal run-15 did: the PR
  // existed, the response did not validate, and nothing named why). The failing step is carried
  // out as a closed word so the activity log can reconstruct it; the bytes never leave here.
  if (gitRemoteReadWasRedacted(result))
    return executionResult("failed", result.durationMs, {
      errorCode: "internal-error",
      failureClass: "identity-unparsable",
      identityIssue: "output-redacted",
      ...outputFacts(result),
    });
  const diagnosis = explainCreatedGitPrIdentity(result.stdout, req);
  return diagnosis.ok
    ? executionResult("succeeded", result.durationMs, {
        createdPrExternalId: String(diagnosis.identity.number),
        createdPrIdentity: diagnosis.identity,
      })
    : executionResult("failed", result.durationMs, {
        errorCode: "internal-error",
        failureClass: "identity-unparsable",
        identityIssue: diagnosis.issue,
        ...outputFacts(result),
      });
}

/** Sizes and exit code of a finished provider call: counts only, never a byte of output. */
function outputFacts(
  result: CommandResult,
): Pick<GitPrExecResult, "stdoutBytes" | "stderrBytes" | "exitCode"> {
  return {
    stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
    stderrBytes: Buffer.byteLength(result.stderr, "utf8"),
    ...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
  };
}

// Looks up a PR's GraphQL node id — the shared first step of every draft-state transition (the REST
// update endpoint cannot toggle it). Returns the node id, or the failed exec result to propagate as-is.
type NodeIdLookup =
  | { readonly ok: true; readonly nodeId: string }
  | { readonly ok: false; readonly failure: GitPrExecResult };

async function fetchPrNodeId(
  ctx: RunContext,
  ownerAndRepo: string,
  prExternalId: string,
): Promise<NodeIdLookup> {
  const idResult = await runPullRequestOperation(ctx, {
    kind: "pull",
    request: { ownerAndRepo, prExternalId },
    view: "node-id",
  });
  if (idResult instanceof Error) {
    return { ok: false, failure: failureFromThrow(idResult, 0) };
  }
  if (gitRemoteReadWasRedacted(idResult)) {
    return {
      ok: false,
      failure: executionResult("failed", idResult.durationMs, { errorCode: "internal-error" }),
    };
  }
  if (idResult.exitCode !== 0) {
    return { ok: false, failure: rejectionFromExit(idResult) };
  }
  const nodeId = parseNodeId(idResult.stdout);
  if (nodeId === undefined) {
    return {
      ok: false,
      failure: executionResult("failed", idResult.durationMs, { errorCode: "internal-error" }),
    };
  }
  return { ok: true, nodeId };
}

// Performs the draft↔ready transition the REST update endpoint cannot: looks up the PR's GraphQL node
// id, then runs the appropriate mutation. Returns undefined on success, or the failed exec result.
async function runDraftTransition(
  ctx: RunContext,
  req: GitPrUpdateExecRequest,
  totalDuration: number,
): Promise<GitPrExecResult | undefined> {
  if (!req.convertToDraft && !req.convertFromDraft) {
    return undefined;
  }
  const node = await fetchPrNodeId(ctx, req.ownerAndRepo, req.prExternalId);
  if (!node.ok) {
    return node.failure;
  }
  const mutationResult = await runPullRequestOperation(ctx, {
    kind: "set-draft",
    request: req,
    nodeId: node.nodeId,
    draft: req.convertToDraft,
  });
  return mutationResult instanceof Error
    ? failureFromThrow(mutationResult, totalDuration)
    : pullWriteFailure(mutationResult);
}

// #3389: reads the live PR identity (head/base SHA, draft state) through the SAME governed read used
// by the public `readPullRequest` adapter method — factored out so `markPullRequestReady` can re-read
// the identical facts immediately before and after the mutation without a second implementation.
function readPrIdentity(
  ctx: RunContext,
  req: GitPrReadRequest,
): Promise<GitPrInspectionResult<GitPullRequestIdentity>> {
  const input = { ...req };
  return inspectRemote(
    ctx,
    () => {
      assertPrReadRequest(input);
    },
    { kind: "pull", request: input, view: "identity" },
    (value) => {
      const identity = parseGitPrIdentity(value, input.ownerAndRepo);
      return String(identity?.number) === input.prExternalId ? identity : undefined;
    },
  );
}

// Projects a `GitPrExecResult` failure (from `fetchPrNodeId` / `runPullRequestOperation`) onto the narrower mark-ready
// result shape — never carries the create-specific `createdPrExternalId`/`createdPrIdentity` fields.
function asMarkReadyFailure(result: GitPrExecResult): GitPrMarkReadyExecResult {
  return executionResult<GitPrMarkReadyExecResult>(result.outcome, result.durationMs, {
    ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    ...(result.rejectionReason !== undefined ? { rejectionReason: result.rejectionReason } : {}),
  });
}

// #3389 (epic #3384 corrections 1/2/7): the draft->ready transition, deliberately isolated from
// `updatePullRequest` — no title/body/base PATCH is ever bundled with it. Re-reads the live PR
// identity immediately before AND after the mutation and refuses (never spawns the mutation, or
// reports the observed drift) on any mismatch against the caller's expected head/base SHA — the
// governed caller's one-use approval binds exactly those facts, so a claim minted against a PR that
// has since moved can never be redeemed.
// True when the live PR facts no longer match what the mark-ready claim was minted against — the
// PR must still be exactly the draft the approval bound (same head/base SHA).
function isPreMutationDrift(
  identity: GitPullRequestIdentity,
  req: GitPrMarkReadyExecRequest,
): boolean {
  return (
    identity.headSha !== req.expectedHeadSha ||
    identity.baseSha !== req.expectedBaseSha ||
    !identity.isDraft
  );
}

// True when the mutation reported success but the read-back does not confirm it: still a draft, or
// the head moved during the call. A `mutationResult.exitCode === 0` alone never proves the transition.
function isPostMutationDrift(
  identity: GitPullRequestIdentity,
  req: GitPrMarkReadyExecRequest,
): boolean {
  return (
    identity.isDraft ||
    identity.headSha !== req.expectedHeadSha ||
    identity.baseSha !== req.expectedBaseSha
  );
}

type MarkReadyMutationOutcome =
  | { readonly ok: true; readonly durationMs: number }
  | { readonly ok: false; readonly failure: GitPrMarkReadyExecResult };

async function runMarkReadyMutation(
  ctx: RunContext,
  req: GitPrMarkReadyExecRequest,
): Promise<MarkReadyMutationOutcome> {
  const node = await fetchPrNodeId(ctx, req.ownerAndRepo, req.prExternalId);
  if (!node.ok) {
    return { ok: false, failure: asMarkReadyFailure(node.failure) };
  }
  const mutationResult = await runPullRequestOperation(ctx, {
    kind: "set-draft",
    request: req,
    nodeId: node.nodeId,
    draft: false,
  });
  if (mutationResult instanceof Error) {
    return { ok: false, failure: asMarkReadyFailure(failureFromThrow(mutationResult, 0)) };
  }
  const failure = pullWriteFailure(mutationResult);
  return failure === undefined
    ? { ok: true, durationMs: mutationResult.durationMs }
    : { ok: false, failure: asMarkReadyFailure(failure) };
}

async function markPullRequestReady(
  ctx: RunContext,
  req: GitPrMarkReadyExecRequest,
): Promise<GitPrMarkReadyExecResult> {
  const before = await readPrIdentity(ctx, req);
  if (!before.ok) {
    return executionResult<GitPrMarkReadyExecResult>("failed", 0, {
      errorCode: "precondition-failed",
    });
  }
  if (isPreMutationDrift(before.value, req)) {
    return executionResult<GitPrMarkReadyExecResult>("failed", 0, {
      errorCode: "precondition-failed",
      observedIdentity: before.value,
    });
  }
  const mutation = await runMarkReadyMutation(ctx, req);
  if (!mutation.ok) {
    return mutation.failure;
  }
  const after = await readPrIdentity(ctx, req);
  if (!after.ok) {
    return executionResult<GitPrMarkReadyExecResult>("failed", mutation.durationMs, {
      errorCode: "precondition-failed",
    });
  }
  if (isPostMutationDrift(after.value, req)) {
    return executionResult<GitPrMarkReadyExecResult>("failed", mutation.durationMs, {
      errorCode: "precondition-failed",
      observedIdentity: after.value,
    });
  }
  return executionResult<GitPrMarkReadyExecResult>("succeeded", mutation.durationMs, {
    observedIdentity: after.value,
  });
}

async function finishPullRequestUpdate(
  ctx: RunContext,
  req: GitPrUpdateExecRequest,
  durationMs: number,
): Promise<GitPrExecResult> {
  // Title, body and base are already changed, whatever becomes of the draft state.
  const changed = { createdPrExternalId: req.prExternalId };
  const failure = await runDraftTransition(ctx, req, durationMs);
  return failure === undefined
    ? executionResult("succeeded", durationMs, changed)
    : { ...failure, ...changed };
}

export function createGitPullRequestAdapter(
  deps: GitPullRequestAdapterDependencies,
): GitPullRequestInspectionAdapter & GitPullRequestBodyAdapter & GitPullRequestMarkReadyAdapter {
  const ctx = buildRunContext(deps);
  return {
    ...bodyAdapter(ctx),
    createPullRequest: (req: GitPrCreateExecRequest): Promise<GitPrExecResult> =>
      writePullRequest(ctx, { kind: "create", request: { ...req } }),
    updatePullRequest: (req: GitPrUpdateExecRequest): Promise<GitPrExecResult> =>
      writePullRequest(ctx, { kind: "update", request: { ...req } }),
    markPullRequestReady: (req: GitPrMarkReadyExecRequest): Promise<GitPrMarkReadyExecResult> =>
      markPullRequestReady(ctx, { ...req }),
    readPullRequest: (req): Promise<GitPrInspectionResult<GitPullRequestIdentity>> =>
      readPrIdentity(ctx, { ...req }),
    findPullRequestsByHead: (
      req,
    ): Promise<GitPrInspectionResult<readonly GitPullRequestIdentity[]>> => {
      const input = { ...req };
      return inspectRemote(
        ctx,
        () => {
          assertPrHeadRequest(input);
        },
        { kind: "head", request: input, view: "open-pulls" },
        (value) => parseGitPrIdentityList(value, input.ownerAndRepo, input.headBranchName),
      );
    },
    readBranchHead: (req): Promise<GitPrInspectionResult<string>> => readBranchHeadFor(ctx, req),
  };
}

// Shared by the public `readBranchHead` adapter method above and the pre/post live-head drift check
// (`checkLiveHead`) `createPullRequest`/`updatePullRequest` run — one implementation of "read the
// branch's live head", never two.
function readBranchHeadFor(
  ctx: RunContext,
  req: GitPrReadHeadRequest,
): Promise<GitPrInspectionResult<string>> {
  const input = { ...req };
  return inspectRemote(
    ctx,
    () => {
      assertPrHeadRequest(input);
    },
    { kind: "head", request: input, view: "commit" },
    (value) => parseGitPrBranchHead(value, input.headBranchName),
  );
}

async function inspectRemote<T>(
  ctx: RunContext,
  assertRequest: () => void,
  call: GitPullRequestProviderCall,
  parse: (value: unknown) => T | undefined,
): Promise<GitPrInspectionResult<T>> {
  const { reportFailure } = ctx;
  try {
    assertRequest();
    const result = await runPullRequestOperation(ctx, call);
    if (result instanceof Error) return { ok: false, reason: "provider-unavailable" };
    if (gitRemoteReadWasRedacted(result)) return { ok: false, reason: "invalid-response" };
    if (result.timedOut || result.truncated) return { ok: false, reason: "provider-unavailable" };
    if (result.exitCode !== 0)
      return {
        ok: false,
        reason: classifyGitPullRequestRejection(`${result.stdout}\n${result.stderr}`),
      };
    const value = parse(JSON.parse(result.stdout) as unknown);
    return value === undefined ? { ok: false, reason: "invalid-response" } : { ok: true, value };
  } catch (error) {
    reportFailure?.("inspection", error);
    return { ok: false, reason: "invalid-response" };
  }
}

/** Whether the default output scrub -- the very set `runCommand` applies -- would alter this
 * content-bearing text. A parent env value discloses nothing where every occurrence lies inside
 * Keiko's own compiled-in attribution, which is public source: a GitHub-hosted runner's repository
 * slug and server URL made every description Keiko had written an altered read (PR #4095). Any
 * other occurrence, including one that straddles the attribution, keeps the fail-closed default. */
function contentScrubAlters(ctx: RunContext, text: string): boolean {
  const attributions = occurrenceStarts(text, PR_DESCRIPTION_ATTRIBUTION);
  const secrets = defaultOutputScrubSecrets(
    ctx.processEnv,
    GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
  ).filter((value) => !onlyInsideAttribution(text, value, attributions));
  return redact(text, secrets) !== text;
}

function occurrenceStarts(text: string, value: string): readonly number[] {
  const starts: number[] = [];
  if (value.length === 0) return starts;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) starts.push(at);
  return starts;
}

// Overlapping occurrences count too: one outside the attribution is enough to keep the value.
function onlyInsideAttribution(
  text: string,
  value: string,
  attributions: readonly number[],
): boolean {
  const length = PR_DESCRIPTION_ATTRIBUTION.length;
  return (
    value.length > 0 &&
    occurrenceStarts(text, value).every((at) =>
      attributions.some((start) => start <= at && at + value.length <= start + length),
    )
  );
}

function bodyAdapter(ctx: RunContext): GitPullRequestBodyAdapter {
  return {
    readPullRequestBody: (request): Promise<GitPrInspectionResult<GitPrBody>> => {
      const input = { ...request };
      // The response is a typed identity envelope around content-bearing text. The envelope runs
      // under the typed-read scrub like every other pull request fact (rehearsal run-20 lost the
      // repository slug out of it and the description preview failed as provider-failed); the body
      // text keeps the default content scrub's fail-closed semantics: text that scrub would alter
      // is an altered read, never a fact (ADR-0006, #3390).
      return inspectRemote(
        ctx,
        () => {
          assertPrBodyReadRequest(input);
        },
        { kind: "pull", request: input, view: "body" },
        (value) => {
          const parsed = parseGitPrBody(value, input);
          return parsed !== undefined && contentScrubAlters(ctx, parsed.body) ? undefined : parsed;
        },
      );
    },
    updatePullRequestBody: async (request): Promise<GitPrExecResult> => {
      const { reportFailure } = ctx;
      try {
        const input = { ...request };
        assertPrBodyUpdateRequest(input);
        const result = await runPullRequestOperation(ctx, {
          kind: "body-update",
          request: input,
        });
        if (result instanceof Error) return failureFromThrow(result, 0);
        return pullWriteFailure(result) ?? executionResult("succeeded", result.durationMs);
      } catch (error) {
        reportFailure?.("validation", error);
        return failureFromThrow(error, 0);
      }
    },
  };
}
