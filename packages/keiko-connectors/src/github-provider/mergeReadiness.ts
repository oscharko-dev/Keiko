import type { GitDeliveryMergeBlockReason } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  deriveEligibleMergeStrategies,
  gitMergeReadinessFor,
} from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import {
  gitHubJsonObject as object,
  gitHubReviewReadReply,
  type GitHubReviewRead,
} from "./reviewPull.js";
import {
  fetchThreadFacts,
  MAX_SOURCE_PAGES,
  readGitHubRepositoryNodeId,
} from "./reviewFactsReads.js";
import {
  mergePolicy,
  requiredChecksPass,
  type MergePolicy,
  type MergeStrategy,
} from "./mergePolicy.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubRepository } from "./repositoryScope.js";
import type { GitHubMergePreview, GitHubMergePin } from "./mergePull.js";

export const GITHUB_MERGE_READINESS_QUERY = `query KeikoMergeReadiness($repository: ID!, $number: Int!, $cursor: String) {
  node(id: $repository) { ... on Repository {
    databaseId mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    pullRequest(number: $number) {
      number state isDraft headRefName headRefOid baseRefName
      mergeStateStatus reviewDecision isInMergeQueue isMergeQueueEnabled
      baseRef { target { oid } branchProtectionRule {
        requiresLinearHistory requiresApprovingReviews requiredApprovingReviewCount
        requiresConversationResolution requiresStatusChecks requiredStatusChecks { context app { databaseId } }
      } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        contexts(first: 50, after: $cursor) { pageInfo { endCursor hasNextPage } nodes {
          __typename
          ... on CheckRun {
            name status conclusion isRequired(pullRequestNumber: $number) checkSuite { app { databaseId } }
          }
          ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
        } }
      } } } }
    }
  } }
}`;

type Row = Readonly<Record<string, unknown>>;
interface Refused {
  readonly reason: GitHubReadRefusal | "page-limit";
}
const INCOMPLETE = { reason: "page-limit" } as const;
const BAD = { reason: "github-response-unavailable" } as const;
interface Target {
  readonly repository: GitHubRepository;
  readonly number: number;
  readonly head: string;
  readonly strategy: MergeStrategy;
}
interface Pull {
  readonly pin: GitHubMergePin;
  readonly status: "open" | "merged" | "closed";
  readonly isDraft: boolean;
  readonly headRef: string;
  readonly mergeState: string;
  readonly reviewDecision: string | null;
  readonly queue: boolean;
  readonly classic: unknown;
  readonly capable: readonly MergeStrategy[];
}

function pullStatus(raw: unknown): Pull["status"] | undefined {
  if (raw === "OPEN") return "open";
  if (raw === "CLOSED") return "closed";
  return raw === "MERGED" ? "merged" : undefined;
}

function capableStrategies(repo: Row): readonly MergeStrategy[] | undefined {
  const entries = [
    ["squash", repo.squashMergeAllowed],
    ["rebase", repo.rebaseMergeAllowed],
    ["merge-commit", repo.mergeCommitAllowed],
  ] as const;
  if (!entries.every(([, enabled]) => typeof enabled === "boolean")) return undefined;
  return entries.filter(([, enabled]) => enabled === true).map(([strategy]) => strategy);
}

function branch(raw: unknown, exposed?: (value: string) => boolean): raw is string {
  return (
    typeof raw === "string" &&
    isSafeGitRefName(raw) &&
    exposed?.(raw) !== true &&
    redactCredentialShapes(raw, [], true) === raw
  );
}

function pinFor(
  target: Target,
  raw: Row,
  exposed?: (value: string) => boolean,
): GitHubMergePin | undefined {
  // The PR creation snapshot can retain an earlier base even when GitHub reports CLEAN.
  const base = object(object(raw.baseRef)?.target)?.oid;
  if (!branch(raw.baseRefName, exposed) || !isGitObjectId(base) || !isGitObjectId(raw.headRefOid))
    return undefined;
  return {
    repositoryId: target.repository.id,
    number: target.number,
    head: raw.headRefOid,
    base,
    baseRef: raw.baseRefName,
    strategy: target.strategy,
  };
}

function reviewDecision(raw: unknown): raw is string | null {
  return (
    raw === null || raw === "APPROVED" || raw === "CHANGES_REQUESTED" || raw === "REVIEW_REQUIRED"
  );
}

function parsePull(
  target: Target,
  repo: Row,
  raw: Row,
  exposed?: (value: string) => boolean,
): Pull | undefined {
  const status = pullStatus(raw.state);
  const pin = pinFor(target, raw, exposed);
  const capable = capableStrategies(repo);
  if (!status || !pin || !capable || !branch(raw.headRefName, exposed)) return undefined;
  const states = reviewState(raw);
  if (!states) return undefined;
  return {
    status,
    pin,
    capable,
    headRef: raw.headRefName,
    ...states,
    classic: object(raw.baseRef)?.branchProtectionRule,
  };
}

function reviewState(
  raw: Row,
): Pick<Pull, "isDraft" | "mergeState" | "reviewDecision" | "queue"> | undefined {
  if (
    !reviewDecision(raw.reviewDecision) ||
    typeof raw.isDraft !== "boolean" ||
    typeof raw.mergeStateStatus !== "string"
  )
    return undefined;
  if (typeof raw.isInMergeQueue !== "boolean" || typeof raw.isMergeQueueEnabled !== "boolean")
    return undefined;
  return {
    isDraft: raw.isDraft,
    mergeState: raw.mergeStateStatus,
    reviewDecision: raw.reviewDecision,
    queue: raw.isInMergeQueue || raw.isMergeQueueEnabled,
  };
}

interface Page {
  readonly pull: Pull;
  readonly rows: readonly unknown[];
  readonly next: string | null;
}

function checkPage(raw: Row, head: string): Omit<Page, "pull"> | undefined {
  const commits = object(raw.commits)?.nodes;
  if (!Array.isArray(commits) || commits.length !== 1) return undefined;
  const commit = object(object(commits[0])?.commit);
  if (commit?.oid !== head) return undefined;
  if (commit.statusCheckRollup === null) return { rows: [], next: null };
  return contextsPage(object(object(commit.statusCheckRollup)?.contexts));
}

function contextsPage(ctx: Row | undefined): Omit<Page, "pull"> | undefined {
  const info = object(ctx?.pageInfo);
  if (!Array.isArray(ctx?.nodes) || typeof info?.hasNextPage !== "boolean") return undefined;
  if (!info.hasNextPage) return { rows: ctx.nodes, next: null };
  return typeof info.endCursor === "string" && info.endCursor.length > 0
    ? { rows: ctx.nodes, next: info.endCursor }
    : undefined;
}

function repositoryNode(body: unknown): Row | undefined {
  const json = object(body);
  return json?.errors === undefined ? object(object(json?.data)?.node) : undefined;
}

function parsePage(
  target: Target,
  body: unknown,
  exposed?: (value: string) => boolean,
): Page | Refused {
  const repo = repositoryNode(body);
  const raw = object(repo?.pullRequest);
  if (repo?.databaseId !== target.repository.id || raw?.number !== target.number) return BAD;
  const pull = parsePull(target, repo, raw, exposed);
  if (!pull) return BAD;
  if (pull.pin.head !== target.head) return { reason: "pull-request-changed" };
  const page = checkPage(raw, pull.pin.head);
  return page ? { ...page, pull } : BAD;
}

async function checkPages(
  target: Target,
  node: string,
  read: GitHubReviewRead,
): Promise<Page | Refused> {
  const seen = new Set<string>();
  const rows: unknown[] = [];
  let previous: Pull | undefined;
  let cursor: string | null = null;
  for (let index = 0; index < MAX_SOURCE_PAGES; index++) {
    const result = gitHubReviewReadReply(
      await read({
        kind: "merge-readiness",
        variables: { repository: node, number: target.number, cursor },
      }),
    );
    if ("reason" in result) return result;
    const page = parsePage(target, result.body, result.exposesCredential);
    if ("reason" in page) return page;
    if (previous && JSON.stringify(previous) !== JSON.stringify(page.pull))
      return { reason: "pull-request-changed" };
    if (page.rows.length > 50) return INCOMPLETE;
    rows.push(...page.rows);
    if (page.next === null) return { ...page, rows };
    if (seen.has(page.next) || page.rows.length === 0) return BAD;
    seen.add(page.next);
    previous = page.pull;
    cursor = page.next;
  }
  return INCOMPLETE;
}

type Get = (tail: string, page?: number) => Promise<ReturnType<typeof gitHubReviewReadReply>>;
function mergeGet(read: GitHubReviewRead, repositoryId: number): Get {
  return async (tail, page) =>
    gitHubReviewReadReply(
      await read({
        kind: "rest",
        accept: "json",
        path: `/repositories/${String(repositoryId)}${tail}`,
        query:
          page === undefined
            ? new URLSearchParams()
            : new URLSearchParams({ per_page: "100", page: String(page) }),
      }),
    );
}

async function branchRules(get: Get, ref: string): Promise<readonly unknown[] | Refused> {
  const rules: unknown[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_SOURCE_PAGES; page += 1) {
    const result = await get(`/rules/branches/${ref}`, page);
    if ("reason" in result) return result;
    if (!Array.isArray(result.body)) return BAD;
    const rows: readonly unknown[] = result.body;
    if (rows.length > 100) return INCOMPLETE;
    rules.push(...rows);
    if (result.more !== true) return rules;
    const signature = JSON.stringify(rows);
    if (!rows.length || seen.has(signature)) return BAD;
    seen.add(signature);
  }
  return INCOMPLETE;
}

function protectedBranch(pin: GitHubMergePin, value: unknown): boolean | undefined {
  const branch = object(value);
  return branch?.name === pin.baseRef &&
    object(branch.commit)?.sha === pin.base &&
    typeof branch.protected === "boolean"
    ? branch.protected
    : undefined;
}

async function basePolicy(read: GitHubReviewRead, pull: Pull): Promise<MergePolicy | Refused> {
  const get = mergeGet(read, pull.pin.repositoryId);
  const ref = encodeURIComponent(pull.pin.baseRef);
  const detail = await get(`/branches/${ref}`);
  if ("reason" in detail) return detail;
  const protectedBase = protectedBranch(pull.pin, detail.body);
  if (protectedBase === undefined) return BAD;
  if (!protectedBase) return pull.classic === null ? (mergePolicy(null, []) ?? BAD) : BAD;
  const rules = await branchRules(get, ref);
  if ("reason" in rules) return rules;
  if (pull.classic === null && rules.length === 0) return BAD;
  return mergePolicy(pull.classic, rules) ?? BAD;
}

function missingApproval(decision: string | null, required: boolean): boolean {
  return decision !== "APPROVED" && (required || decision !== null);
}

function blockReason(
  pull: Pull,
  policy: MergePolicy,
  passed: boolean,
): GitDeliveryMergeBlockReason | undefined {
  if (policy.unsupported) return "provider-policy";
  if (pull.queue || policy.queue) return "merge-queue-position";
  if (!passed) return "checks-failing";
  if (missingApproval(pull.reviewDecision, policy.requiresReview)) return "approvals-missing";
  if (pull.mergeState === "DIRTY") return "conflicts";
  return ["BLOCKED", "BEHIND"].includes(pull.mergeState) ? "branch-protection" : undefined;
}

function preview(
  pull: Pull,
  policy: MergePolicy,
  blockingReason: GitDeliveryMergeBlockReason | undefined,
): GitHubMergePreview {
  const ready =
    blockingReason === undefined && ["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(pull.mergeState);
  const eligibility = deriveEligibleMergeStrategies(
    pull.pin.strategy,
    { allowedStrategies: policy.allowed },
    pull.capable,
    { linearHistoryRequired: policy.linear },
  );
  const readiness = gitMergeReadinessFor({
    pullRequest: {
      schemaVersion: "1",
      externalId: String(pull.pin.number),
      status: pull.status,
      isDraft: pull.isDraft,
      headBranchName: pull.headRef,
      baseBranchName: pull.pin.baseRef,
      mergeReadiness: { ready, blockingReason, requiredApprovalCount: 0, receivedApprovalCount: 0 },
    },
    strategyEligible: eligibility.requestedEligible,
  });
  return { pin: pull.pin, readiness };
}

export async function readMergePreview(
  target: Target,
  read: GitHubReviewRead,
): Promise<GitHubMergePreview | Refused> {
  const node = await readGitHubRepositoryNodeId(read, target);
  if (typeof node !== "string") return node;
  const result = await checkPages(target, node, read);
  if ("reason" in result) return result;
  const policy = await basePolicy(read, result.pull);
  if ("reason" in policy) return policy;
  const passed = requiredChecksPass(policy.required, result.rows);
  if (passed === undefined) return BAD;
  const blocker = blockReason(result.pull, policy, passed);
  if (!policy.threads || blocker !== undefined) return preview(result.pull, policy, blocker);
  const threads = await fetchThreadFacts(read, target);
  if ("reason" in threads) return { reason: threads.reason };
  return preview(result.pull, policy, threads.all.every(Boolean) ? undefined : "branch-protection");
}
