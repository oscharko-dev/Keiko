import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { nativeNumber } from "./everydayWire.js";
import type { GitHubRepository } from "./repositoryScope.js";
import type { GitHubRestReadRequest } from "./requests.js";
import {
  fetchCompleteGitHubReviewPages,
  fetchCountedGitHubFactPages,
  type FactRow,
} from "./reviewFactsReads.js";
import type { GitHubReviewRead } from "./reviewPull.js";

export type GitHubDeliveryMergeRead =
  | { readonly kind: "merge-settings" }
  | { readonly kind: "merge-pull-facts"; readonly number: number }
  | { readonly kind: "merge-protection" | "merge-branch-facts"; readonly branch: string };

type Resource = Pick<GitHubRestReadRequest, "path" | "query">;

function resource(path: string): Resource {
  return { path, query: new URLSearchParams() };
}

function pullResource(
  read: Extract<GitHubDeliveryMergeRead, { number: number }>,
): Resource | undefined {
  if (!nativeNumber(read.number)) return undefined;
  return resource(`/pulls/${String(read.number)}`);
}

function branchResource(
  read: Extract<GitHubDeliveryMergeRead, { branch: string }>,
): Resource | undefined {
  if (!isGitHubBranchName(read.branch)) return undefined;
  const branch = `/branches/${encodeURIComponent(read.branch)}`;
  return resource(read.kind === "merge-protection" ? branch + "/protection" : branch);
}

function mergeResource(read: GitHubDeliveryMergeRead): Resource | undefined {
  if ("number" in read) return pullResource(read);
  if ("branch" in read) return branchResource(read);
  return resource("");
}

export function githubDeliveryMergeReadRequest(
  repository: GitHubRepository,
  read: GitHubDeliveryMergeRead,
): GitHubRestReadRequest | undefined {
  const operation = mergeResource(read);
  if (operation === undefined || !nativeNumber(repository.id)) return undefined;
  return scopedMergeResource(repository.id, operation);
}

function scopedMergeResource(id: number, operation: Resource): GitHubRestReadRequest {
  return {
    ...operation,
    kind: "rest",
    path: `/repositories/${String(id)}${operation.path}`,
    accept: "json",
  };
}

function row(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function readiness(pull: Readonly<Record<string, unknown>> | undefined): unknown {
  if (pull === undefined) return undefined;
  const base = row(pull.base);
  const head = row(pull.head);
  return {
    state: pull.state,
    merged: pull.merged,
    draft: pull.draft,
    mergeable_state: pull.mergeable_state,
    base: base?.ref,
    head: head?.sha,
    headRef: head?.ref,
  };
}

function protection(rules: Readonly<Record<string, unknown>> | undefined): unknown {
  if (rules === undefined) return undefined;
  const checks = row(rules.required_status_checks);
  const required = checks?.checks ?? [];
  if (!Array.isArray(required)) return undefined;
  return {
    deletionAllowed: enabled(rules.allow_deletions),
    forcePushAllowed: enabled(rules.allow_force_pushes),
    linearHistoryRequired: enabled(rules.required_linear_history),
    signaturesRequired: enabled(rules.required_signatures),
    requiredReviewCount:
      row(rules.required_pull_request_reviews)?.required_approving_review_count ?? 0,
    requiredChecks: required.map((check: unknown) => {
      const context = row(check);
      return { name: context?.context, providerId: context?.app_id ?? null };
    }),
  };
}

function enabled(value: unknown): unknown {
  return row(value)?.enabled ?? false;
}

interface DeliveryReviewFact {
  readonly user: string | null;
  readonly state: string;
}

function reviewFact(review: FactRow): DeliveryReviewFact | undefined {
  const user = review.user === null ? null : row(review.user)?.login;
  const state = review.state;
  if (user !== null && (typeof user !== "string" || user.length === 0)) return undefined;
  return typeof state === "string" && state.length > 0 ? { user, state } : undefined;
}

/** Project only approval inputs from a complete, bounded traversal of the fixed review route. */
export async function readGitHubDeliveryMergeReviews(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
): Promise<readonly DeliveryReviewFact[] | undefined> {
  if (!nativeNumber(number) || !nativeNumber(repository.id)) return undefined;
  const result = await fetchCompleteGitHubReviewPages(read, { repository, number });
  if ("reason" in result) return undefined;
  const facts: DeliveryReviewFact[] = [];
  const seen = new Set<number>();
  for (const review of result.all) {
    if (!nativeNumber(review.id) || seen.has(review.id)) return undefined;
    const fact = reviewFact(review);
    if (fact === undefined || result.confidential(JSON.stringify(fact))) return undefined;
    seen.add(review.id);
    facts.push(fact);
  }
  return facts;
}

function checkFact(check: FactRow): Readonly<Record<string, unknown>> {
  return {
    id: check.id,
    name: check.name,
    providerId: row(check.app)?.id ?? null,
    status: check.status,
    conclusion: check.conclusion,
  };
}

export async function readGitHubDeliveryMergeChecks(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  head: string,
): Promise<readonly Readonly<Record<string, unknown>>[] | undefined> {
  if (!nativeNumber(repository.id) || !/^[a-f0-9]{40}$/u.test(head)) return undefined;
  const result = await fetchCountedGitHubFactPages(
    read,
    (page) =>
      scopedMergeResource(repository.id, {
        path: `/commits/${head}/check-runs`,
        query: new URLSearchParams({ per_page: "100", page: String(page) }),
      }),
    { items: "check_runs", total: "total_count" },
  );
  if ("reason" in result) return undefined;
  const ids = result.all.map(({ id }) => id);
  if (!ids.every(nativeNumber) || new Set(ids).size !== ids.length) return undefined;
  const facts = result.all.map(checkFact);
  return result.confidential(JSON.stringify(facts)) ? undefined : facts;
}

// A repository answer without any `allow_*` field says nothing about the allowed strategies (a token
// that cannot read them gets none), so it is unknown rather than "no strategy allowed".
function mergeSettings(value: Readonly<Record<string, unknown>> | undefined): unknown {
  if (value === undefined) return undefined;
  const {
    allow_squash_merge: squash,
    allow_merge_commit: merge,
    allow_rebase_merge: rebase,
  } = value;
  return [squash, merge, rebase].some((allowed) => typeof allowed === "boolean")
    ? { squash, merge, rebase }
    : undefined;
}

/** Only the fields consumed by Git Delivery's provider-neutral readiness gate cross this port. */
export function projectGitHubDeliveryMergeRead(
  read: GitHubDeliveryMergeRead,
  body: unknown,
): unknown {
  const value = row(body);
  switch (read.kind) {
    case "merge-pull-facts":
      return readiness(value);
    case "merge-settings":
      return mergeSettings(value);
    case "merge-branch-facts":
      return value === undefined ? undefined : { name: value.name, protected: value.protected };
    case "merge-protection":
      return protection(value);
  }
}
