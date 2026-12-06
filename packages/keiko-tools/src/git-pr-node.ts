// Node implementation of the narrow GitHub pull request adapter (Issue #477, Epic #470) — AC1/AC4/AC5.
//
// This is the ONLY place a governed pull request operation actually executes. It builds the governed
// `gh api` argv from the pure builders (git-pr-gateway.ts) and runs it through the SAME keiko-tools
// no-shell spawn boundary (`runCommand`, exec.ts) with a DEDICATED PR allowlist
// (`GIT_PULL_REQUEST_COMMAND_RULES`) that permits only `gh api` and denies file-input flags. There is
// no method that accepts an arbitrary command string and no parallel child_process path: the
// deny-by-default allowlist, env isolation, redaction, and cancellation of the shared boundary apply to
// the PR operation exactly as to every other tool.
//
// `gh` reads its own GitHub token from its keyring or from GH_TOKEN/GITHUB_TOKEN. Those names reach
// the child ONLY because this adapter runs on the governed REMOTE env lane
// (GOVERNED_GIT_REMOTE_SANDBOX_POLICY): the lane forwards the credential NAMES and the real HOME so
// gh can resolve `~/.config/gh`, and the spawn boundary keeps their VALUES in its output scrub set —
// Keiko never reads, stores, or logs the token, and a token echoed back by gh is redacted before it
// leaves this layer. A non-OK HTTP status / non-zero
// exit is classified into a typed GitPullRequestRejectionReason by matching GitHub's own error tokens in
// the (already secret-redacted) output. Raw stdout/stderr never leave this module — only the typed
// reason, the content-free contract error code, and the opaque provider-assigned PR number cross out.
//
// Lives on the `./internal/git-mutation` subpath (re-exported by git-mutation-node.ts) because it
// carries the Node execution effect; the pure port, builders, and rules it implements are on the barrel.

import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitDeliveryExecutionResult } from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { PR_DESCRIPTION_ATTRIBUTION } from "@oscharko-dev/keiko-contracts/runtime/pr-description-region";
import {
  buildPrConvertDraftGraphqlArgv,
  buildPrCreateArgv,
  buildPrMarkReadyGraphqlArgv,
  buildPrReadArgv,
  buildPrReadByHeadArgv,
  buildPrReadBranchHeadArgv,
  buildPrUpdateArgv,
  classifyGitPullRequestRejection,
  GIT_PULL_REQUEST_COMMAND_RULES,
  GIT_PR_IDENTITY_JQ,
  gitPrRejectionToErrorCode,
  isGithubNodeId,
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
  buildPrBodyReadArgv,
  buildPrBodyUpdateArgv,
  parseGitPrBody,
  type GitPullRequestBodyAdapter,
  type GitPrBody,
  type GitPrBodyUpdateRequest,
} from "./git-pr-body.js";
import { CommandCancelledError, CommandTimeoutError } from "./errors.js";
import { gitRemoteReadContext, gitRemoteReadWasRedacted } from "./git-remote-read-context.js";
import { redact } from "@oscharko-dev/keiko-security";
import {
  defaultOutputScrubSecrets,
  runCommand,
  type ExecutableResolver,
  type HomeProvider,
  type RunCommandDeps,
  type SpawnFn,
  type CommandTerminationEvidence,
} from "./exec.js";
import {
  GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
  type CommandResult,
  type SandboxPolicy,
} from "./types.js";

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

export interface NodeGitPullRequestAdapterDeps {
  readonly provider?: GitPullRequestProvider | undefined;
  // The repository root the operation runs in. Reused as the spawn-boundary workspace root.
  readonly workspace: WorkspaceInfo;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly spawn?: SpawnFn | undefined;
  // Defaults to the governed REMOTE lane (as for the publish and merge adapters): a PR operation
  // legitimately egresses to GitHub and must be able to authenticate, which the fully isolated
  // default makes impossible — it forwards no GH_TOKEN/GITHUB_TOKEN and gives the child an empty
  // HOME, so `gh` reaches neither its keyring nor `~/.config/gh`.
  readonly policy?: SandboxPolicy | undefined;
  readonly resolveExecutable?: ExecutableResolver | undefined;
  readonly home?: HomeProvider | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  // The termination-evidence port for every runCommand this lane performs (RunCommandDeps
  // deps-level seam, exec.ts): production composition boundaries wire it once so no call on the
  // lane is silently unobservable (PR #3354 review, comment 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
}

function executionResult<
  Result extends GitPrExecResult | GitPrMarkReadyExecResult = GitPrExecResult,
>(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<Result>,
): Result {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    outcome,
    durationMs: Math.max(0, Math.trunc(durationMs)),
    ...extra,
  } as Result;
}

interface RunContext {
  readonly runDeps: RunCommandDeps;
  readonly signal: AbortSignal;
  readonly timeoutMs: number | undefined;
  readonly provider: GitPullRequestProvider | undefined;
}

function requirePullRequestProvider(): never {
  throw new Error("GitHub pull request connector is required");
}

function buildRunContext(deps: NodeGitPullRequestAdapterDeps): RunContext {
  return {
    runDeps: {
      workspace: deps.workspace,
      policy: deps.policy ?? GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
      commandRules: GIT_PULL_REQUEST_COMMAND_RULES,
      spawn: deps.spawn ?? requirePullRequestProvider,
      processEnv: deps.processEnv ?? process.env,
      now: deps.now ?? Date.now,
      ...(deps.resolveExecutable !== undefined
        ? { resolveExecutable: deps.resolveExecutable }
        : {}),
      ...(deps.home !== undefined ? { home: deps.home } : {}),
      ...(deps.onTerminated !== undefined ? { onTerminated: deps.onTerminated } : {}),
    },
    signal: deps.signal ?? new AbortController().signal,
    timeoutMs: deps.timeoutMs,
    provider: deps.provider,
  };
}

function rejectionFromExit(result: CommandResult): GitPrExecResult {
  if (result.timedOut) {
    return executionResult("failed", result.durationMs, {
      errorCode: "timeout",
      rejectionReason: "provider-unavailable",
    });
  }
  const reason = classifyGitPullRequestRejection(`${result.stdout}\n${result.stderr}`);
  return executionResult("failed", result.durationMs, {
    errorCode: gitPrRejectionToErrorCode(reason),
    rejectionReason: reason,
  });
}

function failureFromThrow(error: unknown, durationMs: number): GitPrExecResult {
  if (error instanceof CommandTimeoutError) {
    return executionResult("failed", durationMs, {
      errorCode: "timeout",
      rejectionReason: "provider-unavailable",
    });
  }
  if (error instanceof CommandCancelledError) {
    return executionResult("aborted", durationMs);
  }
  return executionResult("failed", durationMs, {
    errorCode: "internal-error",
    failureClass: "invocation-error",
  });
}

async function runGh(
  ctx: RunContext,
  argv: readonly string[],
  call: GitPullRequestProviderCall,
): Promise<CommandResult | Error> {
  try {
    if (ctx.provider !== undefined) return await ctx.provider(call, ctx.signal);
    return await runCommand(
      { command: "gh", args: argv, cwd: undefined, timeoutMs: ctx.timeoutMs, signal: ctx.signal },
      ctx.runDeps,
    );
  } catch (error) {
    if (ctx.signal.aborted) return new CommandCancelledError("GitHub pull request cancelled");
    return error instanceof Error ? error : new Error("gh invocation failed");
  }
}

// Extracts the leading run of digits from `gh api … --jq .number` output (a single value, already
// redacted). Returns undefined when the output is empty or non-numeric.
function parsePrNumber(stdout: string): string | undefined {
  const match = /^\s*(\d{1,10})\s*$/.exec(stdout);
  return match?.[1];
}

function parseNodeId(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  return isGithubNodeId(trimmed) ? trimmed : undefined;
}

// #3394 review, finding 2: the shared pre/post live-head check both `createPullRequest` and
// `updatePullRequest` run — mirrors `markPullRequestReady`'s existing pre/post pattern (isPreMutationDrift
// / isPostMutationDrift above) using the already production-implemented `readBranchHead` read
// (`buildPrReadBranchHeadArgv` + `parseGitPrBranchHead`, a plain `git/ref/heads/<branch>` read,
// independent of whether a PR exists yet — works identically for create and update). Factored into one
// helper (rather than duplicated per command kind) to stay under the repository's complexity/line
// budgets (AGENTS.md §6).
interface LiveHeadCheck {
  readonly matches: boolean;
  readonly observedHeadSha: string | undefined;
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
  };
}

function preconditionFailedResult(check: LiveHeadCheck): GitPrExecResult {
  return executionResult("failed", 0, {
    errorCode: "precondition-failed",
    ...(check.observedHeadSha === undefined ? {} : { observedHeadSha: check.observedHeadSha }),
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

async function createPullRequest(
  ctx: RunContext,
  req: GitPrCreateExecRequest,
): Promise<GitPrExecResult> {
  const headReq = { ownerAndRepo: req.ownerAndRepo, headBranchName: req.headBranchName };
  const pre = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  if (!pre.matches) {
    return preconditionFailedResult(pre);
  }
  const dispatched = await dispatchCreatePullRequest(ctx, req);
  if (dispatched.outcome !== "succeeded") {
    return dispatched;
  }
  const post = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  return post.matches ? dispatched : draftedButDriftedResult(dispatched, post);
}

async function dispatchCreatePullRequest(
  ctx: RunContext,
  req: GitPrCreateExecRequest,
): Promise<GitPrExecResult> {
  let argv: readonly string[];
  try {
    const projection = req.canonicalGitHubIdentity === true ? GIT_PR_IDENTITY_JQ : ".number";
    argv = [...buildPrCreateArgv(req), "--jq", projection];
  } catch {
    return executionResult("failed", 0, {
      errorCode: "internal-error",
      failureClass: "argv-invalid",
    });
  }
  // The response is the provider's typed pull-request projection (`--jq`), consumed by closed
  // predicates and never surfaced raw: it runs under the typed-read scrub like every other machine-
  // parsed pull request fact (ADR-0006), so an ordinary parent env value that legitimately overlaps
  // it -- a repository slug, a branch, a SHA -- cannot corrupt the identity (#3390, run-19).
  const result = await runGh(gitRemoteReadContext(ctx), argv, { kind: "create", request: req });
  if (result instanceof Error) {
    return failureFromThrow(result, 0);
  }
  if (result.exitCode !== 0 || result.timedOut) {
    return rejectionFromExit(result);
  }
  if (result.truncated)
    return executionResult("failed", result.durationMs, {
      errorCode: "internal-error",
      failureClass: "output-truncated",
      ...outputFacts(result),
    });
  if (req.canonicalGitHubIdentity === true) return canonicalCreateResult(req, result);
  const createdPrExternalId = parsePrNumber(result.stdout);
  if (createdPrExternalId === undefined) {
    // Exit 0 with an unparsable number (`--jq .number` emits `null` on an unexpected response
    // shape) means the provider gave us nothing the caller can reference. Reporting success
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
  const idResult = await runGh(
    gitRemoteReadContext(ctx),
    ["api", `/repos/${ownerAndRepo}/pulls/${prExternalId}`, "--jq", ".node_id"],
    { kind: "pull", request: { ownerAndRepo, prExternalId }, view: "node-id" },
  );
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
  const mutation = req.convertToDraft
    ? buildPrConvertDraftGraphqlArgv(node.nodeId)
    : buildPrMarkReadyGraphqlArgv(node.nodeId);
  const mutationResult = await runGh(ctx, mutation, {
    kind: "set-draft",
    request: req,
    nodeId: node.nodeId,
    draft: req.convertToDraft,
  });
  if (mutationResult instanceof Error) {
    return failureFromThrow(mutationResult, totalDuration);
  }
  return mutationResult.exitCode === 0 ? undefined : rejectionFromExit(mutationResult);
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
    gitRemoteReadContext(ctx),
    () => buildPrReadArgv(input),
    { kind: "pull", request: input, view: "identity" },
    (value) => {
      const identity = parseGitPrIdentity(value, input.ownerAndRepo);
      return String(identity?.number) === input.prExternalId ? identity : undefined;
    },
  );
}

// Projects a `GitPrExecResult` failure (from `fetchPrNodeId` / `runGh`) onto the narrower mark-ready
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
  const mutationResult = await runGh(ctx, buildPrMarkReadyGraphqlArgv(node.nodeId), {
    kind: "set-draft",
    request: req,
    nodeId: node.nodeId,
    draft: false,
  });
  if (mutationResult instanceof Error) {
    return { ok: false, failure: asMarkReadyFailure(failureFromThrow(mutationResult, 0)) };
  }
  if (mutationResult.exitCode !== 0) {
    return { ok: false, failure: asMarkReadyFailure(rejectionFromExit(mutationResult)) };
  }
  return { ok: true, durationMs: mutationResult.durationMs };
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

async function updatePullRequest(
  ctx: RunContext,
  req: GitPrUpdateExecRequest,
): Promise<GitPrExecResult> {
  const headReq = { ownerAndRepo: req.ownerAndRepo, headBranchName: req.headBranchName };
  const pre = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  if (!pre.matches) {
    return preconditionFailedResult(pre);
  }
  const dispatched = await dispatchUpdatePullRequest(ctx, req);
  if (dispatched.outcome !== "succeeded") {
    return dispatched;
  }
  // There is no PR-identity payload in the PATCH/draft-transition response to reuse (unlike create's
  // own `--jq` projection), so a fresh read is the only option here — the same underlying re-read
  // primitive (`checkLiveHead` / `readBranchHeadFor`) mark-ready already established, not a second
  // implementation.
  const post = await checkLiveHead(ctx, headReq, req.verifiedCommitSha);
  return post.matches ? dispatched : draftedButDriftedResult(dispatched, post);
}

async function dispatchUpdatePullRequest(
  ctx: RunContext,
  req: GitPrUpdateExecRequest,
): Promise<GitPrExecResult> {
  let argv: readonly string[];
  try {
    argv = buildPrUpdateArgv(req);
  } catch {
    return executionResult("failed", 0, { errorCode: "internal-error" });
  }
  const patch = await runGh(ctx, argv, { kind: "update", request: req });
  if (patch instanceof Error) {
    return failureFromThrow(patch, 0);
  }
  if (patch.exitCode !== 0) {
    return rejectionFromExit(patch);
  }
  const transition = await runDraftTransition(ctx, req, patch.durationMs);
  if (transition !== undefined) {
    return transition;
  }
  return executionResult("succeeded", patch.durationMs, { createdPrExternalId: req.prExternalId });
}

export function createNodeGitPullRequestAdapter(
  deps: NodeGitPullRequestAdapterDeps,
): GitPullRequestInspectionAdapter & GitPullRequestBodyAdapter & GitPullRequestMarkReadyAdapter {
  const ctx = buildRunContext(deps);
  return {
    ...bodyAdapter(ctx),
    createPullRequest: (req: GitPrCreateExecRequest): Promise<GitPrExecResult> =>
      createPullRequest(ctx, { ...req }),
    updatePullRequest: (req: GitPrUpdateExecRequest): Promise<GitPrExecResult> =>
      updatePullRequest(ctx, req),
    markPullRequestReady: (req: GitPrMarkReadyExecRequest): Promise<GitPrMarkReadyExecResult> =>
      markPullRequestReady(ctx, { ...req }),
    readPullRequest: (req): Promise<GitPrInspectionResult<GitPullRequestIdentity>> =>
      readPrIdentity(ctx, { ...req }),
    findPullRequestsByHead: (
      req,
    ): Promise<GitPrInspectionResult<readonly GitPullRequestIdentity[]>> => {
      const input = { ...req };
      return inspectRemote(
        gitRemoteReadContext(ctx),
        () => buildPrReadByHeadArgv(input),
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
    gitRemoteReadContext(ctx),
    () => buildPrReadBranchHeadArgv(input),
    { kind: "head", request: input, view: "commit" },
    (value) => parseGitPrBranchHead(value, input.headBranchName),
  );
}

async function inspectRemote<T>(
  ctx: RunContext,
  argv: () => readonly string[],
  call: GitPullRequestProviderCall,
  parse: (value: unknown) => T | undefined,
): Promise<GitPrInspectionResult<T>> {
  try {
    const result = await runGh(ctx, argv(), call);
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
  } catch {
    return { ok: false, reason: "invalid-response" };
  }
}

/** Whether the default output scrub -- the very set `runCommand` applies -- would alter this
 * content-bearing text. A parent env value discloses nothing where every occurrence lies inside
 * Keiko's own compiled-in attribution, which is public source: a GitHub-hosted runner's repository
 * slug and server URL made every description Keiko had written an altered read (PR #4095). Any
 * other occurrence, including one that straddles the attribution, keeps the fail-closed default. */
function contentScrubAlters(ctx: RunContext, text: string): boolean {
  const { processEnv, policy } = ctx.runDeps;
  const attributions = occurrenceStarts(text, PR_DESCRIPTION_ATTRIBUTION);
  const secrets = defaultOutputScrubSecrets(processEnv, policy).filter(
    (value) => !onlyInsideAttribution(text, value, attributions),
  );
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
        gitRemoteReadContext(ctx),
        () => buildPrBodyReadArgv(input),
        { kind: "pull", request: input, view: "body" },
        (value) => {
          const parsed = parseGitPrBody(value, input);
          return parsed !== undefined && contentScrubAlters(ctx, parsed.body) ? undefined : parsed;
        },
      );
    },
    updatePullRequestBody: async (request): Promise<GitPrExecResult> => {
      try {
        const result = await runGh(ctx, buildPrBodyUpdateArgv({ ...request }), {
          kind: "body-update",
          request,
        });
        if (result instanceof Error) return failureFromThrow(result, 0);
        if (result.exitCode !== 0 || result.timedOut) return rejectionFromExit(result);
        return executionResult("succeeded", result.durationMs);
      } catch (error) {
        return failureFromThrow(error, 0);
      }
    },
  };
}
