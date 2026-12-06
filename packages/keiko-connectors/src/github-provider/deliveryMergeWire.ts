import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { nativeNumber } from "./everydayWire.js";
import type { GitHubRepository } from "./repositoryScope.js";
import type { GitHubRestReadRequest } from "./requests.js";

export type GitHubDeliveryMergeRead =
  | { readonly kind: "merge-settings" }
  | { readonly kind: "merge-pull-facts" | "merge-review-facts"; readonly number: number }
  | { readonly kind: "merge-protection" | "merge-branch-facts"; readonly branch: string }
  | { readonly kind: "merge-check-facts"; readonly head: string };

type Resource = Pick<GitHubRestReadRequest, "path" | "query">;

function resource(path: string, pageSize?: string): Resource {
  return { path, query: new URLSearchParams(pageSize === undefined ? {} : { per_page: pageSize }) };
}

function pullResource(
  read: Extract<GitHubDeliveryMergeRead, { number: number }>,
): Resource | undefined {
  if (!nativeNumber(read.number)) return undefined;
  const pull = `/pulls/${String(read.number)}`;
  return read.kind === "merge-pull-facts" ? resource(pull) : resource(pull + "/reviews", "100");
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
  if (read.kind === "merge-settings") return resource("");
  return /^[a-f0-9]{40}$/u.test(read.head)
    ? resource(`/commits/${read.head}/check-runs`, "100")
    : undefined;
}

export function githubDeliveryMergeReadRequest(
  repository: GitHubRepository,
  read: GitHubDeliveryMergeRead,
): GitHubRestReadRequest | undefined {
  const operation = mergeResource(read);
  if (operation === undefined || !nativeNumber(repository.id)) return undefined;
  return {
    ...operation,
    kind: "rest",
    path: `/repositories/${String(repository.id)}${operation.path}`,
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

function reviewFacts(value: unknown): unknown {
  if (!Array.isArray(value) || value.length >= 100) return undefined;
  return value.map((review: unknown) => ({
    user: row(row(review)?.user)?.login,
    state: row(review)?.state,
  }));
}

function checkFacts(value: Readonly<Record<string, unknown>> | undefined): unknown {
  if (!Array.isArray(value?.check_runs) || value.total_count !== value.check_runs.length)
    return undefined;
  return value.check_runs.map((item: unknown) => {
    const check = row(item);
    return {
      id: check?.id,
      name: check?.name,
      providerId: row(check?.app)?.id ?? null,
      status: check?.status,
      conclusion: check?.conclusion,
    };
  });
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
      return value === undefined
        ? undefined
        : {
            squash: value.allow_squash_merge,
            merge: value.allow_merge_commit,
            rebase: value.allow_rebase_merge,
          };
    case "merge-review-facts":
      return reviewFacts(body);
    case "merge-branch-facts":
      return value === undefined ? undefined : { name: value.name, protected: value.protected };
    case "merge-protection":
      return protection(value);
    case "merge-check-facts":
      return checkFacts(value);
  }
}
