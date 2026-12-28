// Governed merge and read-only Git Delivery observations (ADR-0087).
//
// The workspace-bound provider owns GitHub transport. This adapter validates readiness, classifies
// merge rejections, and preserves the observation deadline, page and byte budgets.

import { gitRemoteReadWasRedacted } from "./git-remote-read-context.js";
import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type {
  GitDeliveryBranchProtection,
  GitDeliveryChecksState,
  GitDeliveryExecutionResult,
  GitDeliveryMergeStrategyHint,
} from "@oscharko-dev/keiko-contracts";
import {
  gitDeliveryExecutionResult,
  gitDeliveryExitFailure,
  gitDeliveryInvocationFailure,
} from "./git-delivery-command-context.js";
import {
  classifyGitMergeRejection,
  gitMergeRejectionToErrorCode,
  mapRawMergeReadiness,
  type GitMergeAdapter,
  type GitBranchProtectionRequest,
  type GitMergeExecRequest,
  type GitMergeExecResult,
  type GitMergeProviderReadiness,
  type GitMergeReadinessRequest,
  type RawMergeReadiness,
} from "./git-merge-gateway.js";
import {
  CommandCancelledError,
  CommandDeniedError,
  CommandTimeoutError,
  OutputLimitError,
} from "./errors.js";
import { readGitCiFacts, type GitCiProviderReader } from "./git-ci-facts.js";
import { readGitCiFailureContext } from "./git-ci-failure-context.js";
import { readGitJourneyFacts, type GitJourneyReader } from "./git-journey-facts.js";
import type { GitProviderReadResult, GitProviderReadRunner } from "./git-provider-observation.js";
import type { CommandResult } from "./types.js";

export interface GitHubMergeAdapterDependencies {
  readonly provider?: GitMergeProvider | undefined;
  readonly signal?: AbortSignal | undefined;
}

function executionResult(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<GitMergeExecResult>,
): GitMergeExecResult {
  return { ...gitDeliveryExecutionResult(outcome, durationMs), ...extra };
}

interface RepositoryTarget {
  readonly ownerAndRepo: string;
}

export type GitMergeProviderCall =
  | { readonly kind: "merge-settings"; readonly target: RepositoryTarget }
  | {
      readonly kind: "merge-pull-facts" | "merge-review-facts";
      readonly target: GitMergeReadinessRequest;
    }
  | {
      readonly kind: "merge-protection" | "merge-branch-facts";
      readonly target: GitBranchProtectionRequest;
    }
  | {
      readonly kind: "merge-check-facts";
      readonly target: RepositoryTarget & { readonly head: string };
    }
  | { readonly kind: "merge"; readonly target: GitMergeExecRequest }
  | { readonly kind: "delete-branch"; readonly target: GitMergeExecRequest };

type GitMergeProviderResult = CommandResult &
  Pick<GitMergeExecResult, "mergeConfirmation"> & { readonly notDispatched?: true };

export type GitMergeProvider = (
  call: GitMergeProviderCall,
  signal: AbortSignal,
) => Promise<GitMergeProviderResult>;

interface RunContext {
  readonly provider: GitMergeProvider | undefined;
  readonly signal: AbortSignal;
}

function buildRunContext(deps: GitHubMergeAdapterDependencies): RunContext {
  return {
    provider: deps.provider,
    signal: deps.signal ?? new AbortController().signal,
  };
}

function rejectionFromExit(result: CommandResult): GitMergeExecResult {
  return gitDeliveryExitFailure(
    result,
    "provider-unavailable",
    classifyGitMergeRejection,
    gitMergeRejectionToErrorCode,
  );
}

function failureFromThrow(error: unknown, durationMs: number): GitMergeExecResult {
  return gitDeliveryInvocationFailure(error, durationMs, "provider-unavailable");
}

function providerFailure(signal: AbortSignal, error: unknown): Error {
  if (signal.aborted) return new CommandCancelledError("GitHub connector request cancelled");
  return error instanceof Error ? error : new Error("GitHub connector request failed");
}

async function runMergeProvider(
  ctx: RunContext,
  call: GitMergeProviderCall,
): Promise<GitMergeProviderResult | Error> {
  if (ctx.provider === undefined) return new Error("GitHub merge connector is required");
  return ctx
    .provider(call, ctx.signal)
    .catch((error: unknown) => providerFailure(ctx.signal, error));
}

// ─── Readiness read (PR facts + repo merge config + optional head check status) ───────────────────────

interface RawPrFacts {
  readonly state?: unknown;
  readonly merged?: unknown;
  readonly draft?: unknown;
  readonly mergeable_state?: unknown;
  readonly base?: unknown;
  readonly head?: unknown;
  readonly headRef?: unknown;
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rawMergeReadinessFrom(
  facts: RawPrFacts,
  req: GitMergeReadinessRequest,
): RawMergeReadiness {
  return {
    prNumber: req.prExternalId,
    headBranchName: optionalString(facts.headRef) ?? "unknown",
    ...(optionalString(facts.state) !== undefined ? { state: optionalString(facts.state) } : {}),
    ...(typeof facts.merged === "boolean" ? { merged: facts.merged } : {}),
    ...(typeof facts.draft === "boolean" ? { draft: facts.draft } : {}),
    ...(optionalString(facts.mergeable_state) !== undefined
      ? { mergeableState: optionalString(facts.mergeable_state) }
      : {}),
    ...(optionalString(facts.base) !== undefined ? { baseRef: optionalString(facts.base) } : {}),
    ...(optionalString(facts.head) !== undefined ? { headSha: optionalString(facts.head) } : {}),
  };
}

function capableStrategiesFrom(
  cfg: Record<string, unknown>,
): readonly GitDeliveryMergeStrategyHint[] | undefined {
  const { squash, rebase, merge } = cfg;
  // A partial repository response cannot establish the complete set of allowed strategies.
  if (typeof squash !== "boolean" || typeof rebase !== "boolean" || typeof merge !== "boolean")
    return undefined;
  const caps: GitDeliveryMergeStrategyHint[] = [];
  if (squash) caps.push("squash");
  if (rebase) caps.push("rebase");
  if (merge) caps.push("merge-commit");
  return caps;
}

function parseJsonArray(stdout: string): readonly Record<string, unknown>[] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is Record<string, unknown> =>
            typeof entry === "object" && entry !== null && !Array.isArray(entry),
        )
      : undefined;
  } catch {
    return undefined;
  }
}

// Conclusions the Checks API reports as a completed run's outcome that count as PASSING for merge
// readiness purposes ("neutral"/"skipped" are non-blocking by GitHub's own semantics). Every other
// completed conclusion (failure/cancelled/timed_out/action_required/stale) counts as FAILING; a run
// still `in_progress`/`queued` (no conclusion yet) counts as PENDING.
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

interface RawCheckRun {
  readonly id: number;
  readonly name: string;
  readonly providerId?: number | undefined;
  readonly status?: unknown;
  readonly conclusion?: unknown;
}

interface RequiredCheck {
  readonly name: string;
  readonly providerId?: number | undefined;
}

type CheckRunTally = Pick<GitDeliveryChecksState, "total" | "passing" | "failing" | "pending">;

// Aggregate verdict precedence, strongest signal first: one failing run fails the head; otherwise one
// still-running run holds it pending; otherwise a non-empty run list passes. Zero runs is "skipped" —
// a head with no check surface to judge, which must NOT be reported as having passed one.
function overallChecksStatus(tally: CheckRunTally): GitDeliveryChecksState["overallStatus"] {
  if (tally.failing > 0) return "failing";
  if (tally.pending > 0) return "pending";
  if (tally.total > 0) return "passing";
  return "skipped";
}

function tallyCheckRuns(runs: readonly RawCheckRun[]): CheckRunTally {
  let passing = 0;
  let failing = 0;
  let pending = 0;
  for (const run of runs) {
    if (run.status !== "completed") {
      pending += 1;
      continue;
    }
    if (typeof run.conclusion === "string" && PASSING_CONCLUSIONS.has(run.conclusion)) {
      passing += 1;
    } else {
      failing += 1;
    }
  }
  return { total: runs.length, passing, failing, pending };
}

// Derives the REAL aggregate check state from the modern Checks API's per-run status/conclusion list
// — replaces the previous single combined "state" string read from the legacy Statuses API
// (`/commits/{sha}/status`), which could report only one aggregate verdict with no total/pass/fail/
// pending breakdown.
function checkGroupFromRuns(runs: readonly RawCheckRun[]): GitDeliveryChecksState {
  const tally = tallyCheckRuns(runs);
  return { ...tally, overallStatus: overallChecksStatus(tally) };
}

function shouldReadHeadChecks(
  mergeableState: string | undefined,
  requiredChecks: readonly RequiredCheck[],
): boolean {
  return (
    requiredChecks.length > 0 ||
    mergeableState === "blocked" ||
    mergeableState === "unstable" ||
    mergeableState === "unknown"
  );
}

interface RawCheckRunRecord extends Record<string, unknown> {
  readonly id: number;
  readonly name: string;
  readonly providerId: number | null;
  readonly status: string;
  readonly conclusion: string | null;
}

function isProviderRunId(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value));
}

function isRawCheckRunRecord(value: Record<string, unknown>): value is RawCheckRunRecord {
  return (
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    isProviderRunId(value.providerId) &&
    typeof value.status === "string" &&
    (value.conclusion === null || typeof value.conclusion === "string")
  );
}

function rawCheckRun(value: Record<string, unknown>): RawCheckRun | undefined {
  if (!isRawCheckRunRecord(value)) return undefined;
  const providerId = value.providerId ?? undefined;
  return {
    id: value.id,
    name: value.name,
    status: value.status,
    conclusion: value.conclusion,
    providerId,
  };
}

function checkKey(check: Pick<RawCheckRun, "name" | "providerId">): string {
  const providerKey = check.providerId === undefined ? "*" : String(check.providerId);
  return `${check.name}\u0000${providerKey}`;
}

function latestRuns(runs: readonly RawCheckRun[]): readonly RawCheckRun[] {
  const latest = new Map<string, RawCheckRun>();
  for (const run of runs) {
    const current = latest.get(checkKey(run));
    if (current === undefined || run.id > current.id) latest.set(checkKey(run), run);
  }
  return [...latest.values()];
}

function selectRequiredRun(
  requirement: RequiredCheck,
  runs: readonly RawCheckRun[],
): RawCheckRun | undefined {
  const matches = runs.filter(
    (run) =>
      run.name === requirement.name &&
      (requirement.providerId === undefined || run.providerId === requirement.providerId),
  );
  return matches.reduce<RawCheckRun | undefined>(
    (latest, run) => (latest === undefined || run.id > latest.id ? run : latest),
    undefined,
  );
}

function missingRequiredRun(requirement: RequiredCheck): RawCheckRun {
  return { id: -1, name: requirement.name, providerId: requirement.providerId, status: "queued" };
}

function classifyChecks(
  requiredChecks: readonly RequiredCheck[],
  checkRuns: readonly RawCheckRun[],
): GitDeliveryChecksState {
  const uniqueRuns = latestRuns(checkRuns);
  const selectedKeys = new Set<string>();
  const requiredRuns = requiredChecks.map((requirement) => {
    const run = selectRequiredRun(requirement, uniqueRuns);
    if (run !== undefined) selectedKeys.add(checkKey(run));
    return run ?? missingRequiredRun(requirement);
  });
  const informationalRuns = uniqueRuns.filter((run) => !selectedKeys.has(checkKey(run)));
  return {
    ...checkGroupFromRuns(requiredRuns),
    informational: checkGroupFromRuns(informationalRuns),
  };
}

async function readHeadChecks(
  ctx: RunContext,
  ownerAndRepo: string,
  headSha: string | undefined,
  requiredChecks: readonly RequiredCheck[],
): Promise<GitDeliveryChecksState | undefined> {
  if (headSha === undefined) return undefined;
  const result = await runMergeProvider(ctx, {
    kind: "merge-check-facts",
    target: { ownerAndRepo, head: headSha },
  });
  if (result instanceof Error || gitRemoteReadWasRedacted(result) || result.exitCode !== 0) {
    return undefined;
  }
  const runs = parseJsonArray(result.stdout);
  if (runs === undefined) return undefined;
  const parsedRuns: RawCheckRun[] = [];
  for (const run of runs) {
    const parsed = rawCheckRun(run);
    if (parsed === undefined) return undefined;
    parsedRuns.push(parsed);
  }
  return classifyChecks(requiredChecks, parsedRuns);
}

interface RawReview {
  readonly user?: unknown;
  readonly state?: unknown;
}

// GitHub does not dedupe a reviewer's review history server-side: a reviewer who requested changes
// and later approved appears TWICE, and only their LATEST review is their current disposition. This
// reduces to "latest state per reviewer" (in submission order, which is what the reviews endpoint
// returns) before counting APPROVED — counting every APPROVED row unconditionally would overcount a
// reviewer who approved, was asked to re-review, and had not yet done so.
// As on GitHub, a reviewer's state is their latest approval, change request or dismissal: a later
// comment or a pending review leaves an approval standing.
const DECIDING_REVIEW_STATES: ReadonlySet<string> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

function approvedReviewCountFrom(reviews: readonly RawReview[]): number {
  const latestByUser = new Map<string, string>();
  for (const review of reviews) {
    if (typeof review.user !== "string" || typeof review.state !== "string") continue;
    if (DECIDING_REVIEW_STATES.has(review.state)) latestByUser.set(review.user, review.state);
  }
  let approved = 0;
  for (const state of latestByUser.values()) {
    if (state === "APPROVED") approved += 1;
  }
  return approved;
}

// Reads the PR approval count. Transport, visibility, truncation or parse failures remain unknown
// so missing review evidence cannot be mistaken for a verified zero-approval requirement.
async function readReceivedApprovalCount(
  ctx: RunContext,
  req: GitMergeReadinessRequest,
): Promise<number | undefined> {
  const result = await runMergeProvider(ctx, { kind: "merge-review-facts", target: req });
  if (
    result instanceof Error ||
    gitRemoteReadWasRedacted(result) ||
    result.exitCode !== 0 ||
    result.truncated ||
    result.timedOut
  )
    return undefined;
  const reviews = parseJsonArray(result.stdout);
  return reviews === undefined ? undefined : approvedReviewCountFrom(reviews);
}

interface BranchProtectionProjection {
  readonly protection: GitDeliveryBranchProtection;
  readonly requiredChecks: readonly RequiredCheck[];
}

function requiredCheck(value: unknown): RequiredCheck | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name.length === 0) return undefined;
  if (record.providerId === null) return { name: record.name };
  if (typeof record.providerId !== "number" || !Number.isSafeInteger(record.providerId)) {
    return undefined;
  }
  return { name: record.name, providerId: record.providerId };
}

function uniqueRequiredChecks(values: readonly unknown[]): readonly RequiredCheck[] | undefined {
  const unique = new Map<string, RequiredCheck>();
  for (const value of values) {
    const check = requiredCheck(value);
    if (check === undefined) return undefined;
    unique.set(checkKey(check), check);
  }
  return [...unique.values()];
}

interface RawBranchProtection extends Record<string, unknown> {
  readonly deletionAllowed: boolean;
  readonly forcePushAllowed: boolean;
  readonly linearHistoryRequired: boolean;
  readonly signaturesRequired: boolean;
  readonly requiredReviewCount: number;
  readonly requiredChecks: readonly unknown[];
}

function isRawBranchProtection(value: Record<string, unknown>): value is RawBranchProtection {
  return (
    typeof value.deletionAllowed === "boolean" &&
    typeof value.forcePushAllowed === "boolean" &&
    typeof value.linearHistoryRequired === "boolean" &&
    typeof value.signaturesRequired === "boolean" &&
    typeof value.requiredReviewCount === "number" &&
    Number.isSafeInteger(value.requiredReviewCount) &&
    value.requiredReviewCount >= 0 &&
    Array.isArray(value.requiredChecks)
  );
}

function parseBranchProtection(stdout: string): BranchProtectionProjection | undefined {
  const value = parseJsonObject(stdout);
  if (value === undefined || !isRawBranchProtection(value)) return undefined;
  const requiredChecks = uniqueRequiredChecks(value.requiredChecks);
  if (requiredChecks === undefined) return undefined;
  return {
    protection: {
      deletionAllowed: value.deletionAllowed,
      forcePushAllowed: value.forcePushAllowed,
      linearHistoryRequired: value.linearHistoryRequired,
      signaturesRequired: value.signaturesRequired,
      requiredReviewCount: value.requiredReviewCount,
      requiredStatusCheckCount: requiredChecks.length,
    },
    requiredChecks,
  };
}

type BranchProtectionRead =
  | { readonly outcome: "protected"; readonly projection: BranchProtectionProjection }
  | { readonly outcome: "unprotected" }
  | { readonly outcome: "unknown" }
  | { readonly outcome: "error" };

function isNotFound(result: CommandResult): boolean {
  return result.exitCode !== 0 && /\bHTTP\s+404\b/u.test(result.stderr);
}

export type BranchProtectionNotFoundConfirmation = "unprotected" | "unknown";

/**
 * Shared branch-protection-vs-404 disambiguation (#3388). A branch-protection DETAIL read that
 * 404s is NOT authoritative for "unprotected" — GitHub also 404s that read for reasons unrelated
 * to protection state (token scope, ruleset visibility). The only authoritative signal is the
 * branch's OWN `protected` field, read via a second, dedicated call. Both the merge gateway
 * (`confirmUnprotectedBranch` below) and the CI-readiness observer (git-ci-facts.ts `protection`)
 * hit exactly this sequencing once their own not-found detection fires; each supplies its own
 * branch fetch (own jq projection / transport) and its own "is this branch the confirmed-
 * unprotected shape" predicate, since those differ by caller (raw `gh` exec vs. the bounded
 * provider-read port, and a stricter shape check on the CI-readiness side).
 */
export async function confirmUnprotectedBranchOnNotFound<TBranch>(params: {
  readonly fetchBranch: () => Promise<TBranch | undefined>;
  readonly isConfirmedUnprotected: (branch: TBranch) => boolean;
}): Promise<BranchProtectionNotFoundConfirmation> {
  const branch = await params.fetchBranch();
  if (branch === undefined) return "unknown";
  return params.isConfirmedUnprotected(branch) ? "unprotected" : "unknown";
}

async function readBranchProtection(
  ctx: RunContext,
  req: GitBranchProtectionRequest,
): Promise<BranchProtectionRead> {
  const result = await runMergeProvider(ctx, { kind: "merge-protection", target: req });
  if (result instanceof Error) return { outcome: "error" };
  if (gitRemoteReadWasRedacted(result)) return { outcome: "error" };
  if (result.truncated || result.timedOut) return { outcome: "unknown" };
  if (isNotFound(result)) return confirmUnprotectedBranch(ctx, req);
  if (result.exitCode !== 0) return { outcome: "error" };
  const projection = parseBranchProtection(result.stdout);
  return projection === undefined ? { outcome: "error" } : { outcome: "protected", projection };
}

async function confirmUnprotectedBranch(
  ctx: RunContext,
  req: GitBranchProtectionRequest,
): Promise<BranchProtectionRead> {
  const outcome = await confirmUnprotectedBranchOnNotFound({
    fetchBranch: async () => {
      const result = await runMergeProvider(ctx, { kind: "merge-branch-facts", target: req });
      if (
        result instanceof Error ||
        gitRemoteReadWasRedacted(result) ||
        result.exitCode !== 0 ||
        result.truncated ||
        result.timedOut
      )
        return undefined;
      return parseJsonObject(result.stdout);
    },
    isConfirmedUnprotected: (branch) =>
      branch.name === req.baseBranchName && branch.protected === false,
  });
  return { outcome };
}

export type GitBranchProtectionReadResult =
  | { readonly outcome: "protected"; readonly protection: GitDeliveryBranchProtection }
  | { readonly outcome: "unprotected" }
  | { readonly outcome: "unknown" }
  | { readonly outcome: "unavailable" };

export async function readGitHubBranchProtection(
  deps: GitHubMergeAdapterDependencies,
  req: GitBranchProtectionRequest,
): Promise<GitBranchProtectionReadResult> {
  const result = await readBranchProtection(buildRunContext(deps), req);
  if (result.outcome === "protected") {
    return { outcome: "protected", protection: result.projection.protection };
  }
  return result.outcome === "error" ? { outcome: "unavailable" } : result;
}

// Reads the PR object (facts only, un-enriched with approval counts). Returns undefined on any
// transport or parse failure — the caller maps that to a provider-error readiness.
async function readPrObject(
  ctx: RunContext,
  req: GitMergeReadinessRequest,
): Promise<Record<string, unknown> | undefined> {
  const prResult = await runMergeProvider(ctx, { kind: "merge-pull-facts", target: req });
  if (prResult instanceof Error || gitRemoteReadWasRedacted(prResult) || prResult.exitCode !== 0)
    return undefined;
  return parseJsonObject(prResult.stdout);
}

// Reads the repository's allowed merge strategies. A failed or unreadable read is `undefined`, an
// unknown the caller reports as a provider error: an empty set would claim the repository allows
// no strategy and block the merge as `strategy-unavailable`, which the person cannot fix.
async function readCapableStrategies(
  ctx: RunContext,
  req: GitMergeReadinessRequest,
): Promise<readonly GitDeliveryMergeStrategyHint[] | undefined> {
  const cfgResult = await runMergeProvider(ctx, { kind: "merge-settings", target: req });
  if (cfgResult instanceof Error || gitRemoteReadWasRedacted(cfgResult) || cfgResult.exitCode !== 0)
    return undefined;
  const cfgObj = parseJsonObject(cfgResult.stdout);
  return cfgObj === undefined ? undefined : capableStrategiesFrom(cfgObj);
}

function successfulProviderReadiness(
  raw: RawMergeReadiness,
  providerCapableStrategies: readonly GitDeliveryMergeStrategyHint[],
  checks: GitDeliveryChecksState | undefined,
  projection: BranchProtectionProjection | undefined,
): GitMergeProviderReadiness {
  return {
    pullRequest: mapRawMergeReadiness(raw),
    providerCapableStrategies,
    ...(checks !== undefined ? { checks } : {}),
    ...(projection !== undefined ? { branchProtection: projection.protection } : {}),
    ...(raw.headSha !== undefined ? { headRefHash: raw.headSha } : {}),
  };
}

async function completeMergeReadiness(
  ctx: RunContext,
  req: GitMergeReadinessRequest,
  factsOnly: RawMergeReadiness,
  providerCapableStrategies: readonly GitDeliveryMergeStrategyHint[],
  receivedApprovalCount: number,
  projection: BranchProtectionProjection | undefined,
): Promise<GitMergeProviderReadiness> {
  const requiredApprovalCount = projection?.protection.requiredReviewCount ?? 0;
  const raw: RawMergeReadiness = { ...factsOnly, receivedApprovalCount, requiredApprovalCount };
  const requiredChecks = projection?.requiredChecks ?? [];
  const mustReadChecks = shouldReadHeadChecks(raw.mergeableState, requiredChecks);
  const checks = mustReadChecks
    ? await readHeadChecks(ctx, req.ownerAndRepo, raw.headSha, requiredChecks)
    : undefined;
  if (mustReadChecks && checks === undefined) {
    return { providerCapableStrategies, providerError: true };
  }
  return successfulProviderReadiness(raw, providerCapableStrategies, checks, projection);
}

async function readMergeReadiness(
  ctx: RunContext,
  req: GitMergeReadinessRequest,
): Promise<GitMergeProviderReadiness> {
  const prObj = await readPrObject(ctx, req);
  if (prObj === undefined) {
    return { providerCapableStrategies: [], providerError: true };
  }
  const factsOnly = rawMergeReadinessFrom(prObj, req);

  // The repo-config, reviews, and branch-protection reads are independent of each other and of the
  // PR object already in hand, so they run concurrently rather than as three sequential round-trips.
  const [providerCapableStrategies, receivedApprovalCount, branchProtection] = await Promise.all([
    readCapableStrategies(ctx, req),
    readReceivedApprovalCount(ctx, req),
    readBranchProtection(ctx, req),
  ]);
  if (
    providerCapableStrategies === undefined ||
    branchProtection.outcome === "error" ||
    branchProtection.outcome === "unknown" ||
    receivedApprovalCount === undefined
  ) {
    return unknownProviderReadiness(factsOnly, providerCapableStrategies ?? []);
  }
  const projection =
    branchProtection.outcome === "protected" ? branchProtection.projection : undefined;
  return completeMergeReadiness(
    ctx,
    req,
    factsOnly,
    providerCapableStrategies,
    receivedApprovalCount,
    projection,
  );
}

function unknownProviderReadiness(
  facts: RawMergeReadiness,
  providerCapableStrategies: readonly GitDeliveryMergeStrategyHint[],
): GitMergeProviderReadiness {
  const pullRequest = mapRawMergeReadiness(facts);
  return {
    providerCapableStrategies,
    providerError: true,
    pullRequest: {
      ...pullRequest,
      mergeReadiness: { ...pullRequest.mergeReadiness, ready: false },
    },
    ...(facts.headSha === undefined ? {} : { headRefHash: facts.headSha }),
  };
}

// ─── Merge execute (+ guarded, non-fatal branch deletion) ─────────────────────────────────────────────

function parseMerged(stdout: string): boolean {
  return stdout.trim() === "true";
}

// Deletes the merged head branch best-effort. A failed deletion NEVER fails the merge (the merge already
// succeeded); it only reports branchDeleted=false.
async function deleteMergedBranch(ctx: RunContext, req: GitMergeExecRequest): Promise<boolean> {
  const result = await runMergeProvider(ctx, { kind: "delete-branch", target: req });
  return !(result instanceof Error) && result.exitCode === 0;
}

async function mergePullRequest(
  ctx: RunContext,
  req: GitMergeExecRequest,
): Promise<GitMergeExecResult> {
  const result = await runMergeProvider(ctx, { kind: "merge", target: req });
  if (result instanceof Error) {
    return failureFromThrow(result, 0);
  }
  if (result.mergeConfirmation !== undefined) {
    const succeededUnitCount = result.mergeConfirmation === "unconfirmed" ? 1 : 0;
    return executionResult("partial", result.durationMs, {
      errorCode: "precondition-failed",
      mergeConfirmation: result.mergeConfirmation,
      partialDetail: { attemptedUnitCount: 2, succeededUnitCount },
    });
  }
  if (result.notDispatched === true && ctx.signal.aborted)
    return executionResult("aborted", result.durationMs);
  if (result.exitCode !== 0) {
    return rejectionFromExit(result);
  }
  const merged = parseMerged(result.stdout);
  if (!req.deleteBranchAfterMerge || !merged) {
    return executionResult("succeeded", result.durationMs, { merged });
  }
  const branchDeleted = await deleteMergedBranch(ctx, req);
  return executionResult("succeeded", result.durationMs, { merged, branchDeleted });
}

export function createGitHubMergeAdapter(deps: GitHubMergeAdapterDependencies): GitMergeAdapter {
  const ctx = buildRunContext(deps);
  return {
    readMergeReadiness: (req: GitMergeReadinessRequest): Promise<GitMergeProviderReadiness> =>
      readMergeReadiness(ctx, req),
    mergePullRequest: (req: GitMergeExecRequest): Promise<GitMergeExecResult> =>
      mergePullRequest(ctx, req),
  };
}

export interface GitHubObservationReaderDependencies {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Existing run/checkout admission owner, checked before every bounded provider read. */
  readonly stillAuthorized: () => boolean;
  readonly redactText?: (text: string) => string;
  readonly observe?: GitDeliveryObservationPort | undefined;
}

export type GitDeliveryObservationPort = (
  operation: GitDeliveryObservationRead,
  signal: AbortSignal,
) => Promise<GitProviderReadResult>;

interface CiBudget {
  calls: number;
  bytes: number;
  readonly startedAt: number;
}

function ciAdmissionFailure(
  deps: GitHubObservationReaderDependencies,
  signal: AbortSignal,
  budget: CiBudget,
  now: number,
): Error | undefined {
  if (signal.aborted) return new CommandCancelledError("CI observation cancelled");
  if (!deps.stillAuthorized())
    return new CommandDeniedError("CI observation authority denied", "github-connector");
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(budget.startedAt) ||
    now < budget.startedAt ||
    now - budget.startedAt >= 30_000
  )
    return new CommandTimeoutError("CI observation deadline exhausted", 30_000);
  if (budget.calls >= 32 || budget.bytes >= 1_048_576)
    return new OutputLimitError("CI observation budget exhausted", 1_048_576);
  return undefined;
}

function boundedCiRunner(
  signal: AbortSignal,
  deps: GitHubObservationReaderDependencies,
): (
  operation: GitDeliveryObservationRead,
  typedMetadata?: boolean,
) => ReturnType<GitProviderReadRunner> {
  const now = deps.now ?? Date.now;
  const budget: CiBudget = { calls: 0, bytes: 0, startedAt: now() };
  return async (operation, typedMetadata = true): Promise<GitProviderReadResult | Error> => {
    const current = now();
    const failure = ciAdmissionFailure(deps, signal, budget, current);
    if (failure !== undefined) return failure;
    budget.calls += 1;
    const timeoutMs = Math.max(
      1,
      Math.min(deps.timeoutMs ?? 10_000, budget.startedAt + 30_000 - current),
    );
    const result = await observeProvider(signal, deps.observe, operation, timeoutMs);
    if (!(result instanceof Error))
      budget.bytes +=
        Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8");
    const after = ciAdmissionFailure(deps, signal, { ...budget, calls: budget.calls - 1 }, now());
    if (after !== undefined) return after;
    return !(result instanceof Error) && typedMetadata && gitRemoteReadWasRedacted(result)
      ? new Error("typed provider metadata was redacted")
      : result;
  };
}

async function observeProvider(
  parentSignal: AbortSignal,
  observe: GitDeliveryObservationPort | undefined,
  operation: GitDeliveryObservationRead,
  timeoutMs: number,
): Promise<GitProviderReadResult | Error> {
  if (observe === undefined) return new Error("GitHub observation connector is required");
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([parentSignal, deadline]);
  const result = await observe(operation, signal).catch((error: unknown) =>
    providerFailure(parentSignal, error),
  );
  if (deadline.aborted && !parentSignal.aborted)
    return new CommandTimeoutError("GitHub observation timed out", timeoutMs);
  return result;
}

/** Read-only port over the workspace connector; it exposes no merge or workflow effect. */
export function createGitHubCiReader(
  deps: GitHubObservationReaderDependencies,
): GitCiProviderReader {
  const captured = { ...deps };
  const signal = captured.signal ?? new AbortController().signal;
  const run = boundedCiRunner(signal, captured);
  return {
    readFacts: (target) =>
      readGitCiFacts({
        target,
        run,
        signal,
      }),
    readFailureContext: (facts) =>
      readGitCiFailureContext({
        facts,
        // Failure detail can contain log text; retain the diagnostic scrub and the SAME budget.
        run: (operation) => run(operation, false),
        signal,
        stillAuthorized: captured.stillAuthorized,
        ...(captured.redactText === undefined ? {} : { redactText: captured.redactText }),
      }),
  };
}

/** Read-only human review and closure facts over the same bounded governed GitHub boundary. */
export function createGitHubJourneyReader(
  deps: GitHubObservationReaderDependencies,
): GitJourneyReader {
  const captured = { ...deps };
  const signal = captured.signal ?? new AbortController().signal;
  const run = boundedCiRunner(signal, captured);
  return {
    readJourney: (target) =>
      readGitJourneyFacts({
        target,
        run,
        signal,
        stillAuthorized: captured.stillAuthorized,
      }),
  };
}
