import {
  isGitHubBranchName,
  type GitDeliveryObservationRead,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { nativeNumber } from "./everydayWire.js";
import { githubRepositorySlug, type GitHubRepository } from "./repositoryScope.js";
import type { GitHubOperationRequest, GitHubRestReadRequest } from "./requests.js";

type Resource = Pick<GitHubRestReadRequest, "path" | "query">;

function resource(path: string, query: Record<string, string> = {}): Resource {
  return { path, query: new URLSearchParams(query) };
}

function boundedPage(raw: number, limit: number): boolean {
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= limit;
}

function ciResource(
  input: Extract<GitDeliveryObservationRead, { kind: "ci" }>,
): Resource | undefined {
  if (
    !/^[1-9]\d{0,9}$/u.test(input.pull) ||
    !isGitObjectId(input.head) ||
    !isGitHubBranchName(input.branch) ||
    !boundedPage(input.page, 5)
  )
    return undefined;
  const branch = encodeURIComponent(input.branch);
  const paging = { per_page: "100", page: String(input.page) };
  const endpoints = {
    "pull-request": resource(`/pulls/${input.pull}`),
    branch: resource(`/branches/${branch}`),
    "branch-protection": resource(`/branches/${branch}/protection`),
    "branch-rules": resource(`/rules/branches/${branch}`, paging),
    "check-runs": resource(`/commits/${input.head}/check-runs`, { filter: "all", ...paging }),
    "commit-statuses": resource(`/commits/${input.head}/statuses`, paging),
    "workflow-runs": resource("/actions/runs", { head_sha: input.head, ...paging }),
    reviews: resource(`/pulls/${input.pull}/reviews`, paging),
  };
  return Object.hasOwn(endpoints, input.view) ? endpoints[input.view] : undefined;
}

function failureResource(
  input: Extract<GitDeliveryObservationRead, { kind: "failure" }>,
): Resource | undefined {
  if (!nativeNumber(input.id) || !nativeNumber(input.attempt) || !boundedPage(input.page, 2))
    return undefined;
  const paging = { per_page: "50", page: String(input.page) };
  const check = `/check-runs/${String(input.id)}`;
  const run = `/actions/runs/${String(input.id)}`;
  const endpoints = {
    "check-run": resource(check),
    annotations: resource(check + "/annotations", paging),
    "workflow-run": resource(run),
    jobs: resource(`${run}/attempts/${String(input.attempt)}/jobs`, paging),
  };
  return Object.hasOwn(endpoints, input.view) ? endpoints[input.view] : undefined;
}

function revisionResource(ref: string): Resource | undefined {
  return isSafeGitRefName(ref) && !/\p{Surrogate}/u.test(ref)
    ? resource(`/commits/${encodeURIComponent(ref)}`)
    : undefined;
}

function journeyRequest(
  repository: GitHubRepository,
  operation: Extract<GitDeliveryObservationRead, { kind: "journey" }>,
): GitHubOperationRequest | undefined {
  if (!boundedPage(operation.pull, 1_000_000_000) || !boundedPage(operation.issue, 1_000_000_000))
    return undefined;
  const { cursor } = operation;
  if (cursor !== undefined && !/^[A-Za-z0-9_+/=-]{1,512}$/u.test(cursor)) return undefined;
  const { owner, name } = repository;
  return {
    kind: "delivery-journey",
    variables: {
      owner,
      name,
      pr: operation.pull,
      issue: operation.issue,
      ...(cursor === undefined ? {} : { cursor }),
    },
  };
}

function observationResource(
  operation: Exclude<GitDeliveryObservationRead, { kind: "journey" }>,
  repositoryId: number,
): Resource | undefined {
  switch (operation.kind) {
    case "ci":
      return ciResource(operation);
    case "failure":
      return failureResource(operation);
    case "workflow-repository":
      return operation.id === repositoryId ? resource("") : undefined;
    case "workflow-revision":
      return revisionResource(operation.ref);
  }
}

function matchesObservationRepository(
  repository: GitHubRepository,
  operation: GitDeliveryObservationRead,
): boolean {
  const slug = githubRepositorySlug(`${repository.owner}/${repository.name}`);
  const requested = githubRepositorySlug(operation.repository);
  if (!nativeNumber(repository.id) || slug === undefined || requested === undefined) return false;
  if (operation.kind === "workflow-repository") return operation.id === repository.id;
  if (operation.kind === "workflow-revision" && operation.repositoryId !== repository.id)
    return false;
  return slug === requested;
}

/** Delivery observations address one immutable repository on the already selected installation. */
export function githubDeliveryObservationRequest(
  repository: GitHubRepository,
  operation: GitDeliveryObservationRead,
): GitHubOperationRequest | undefined {
  if (!matchesObservationRepository(repository, operation)) return undefined;
  if (operation.kind === "journey") return journeyRequest(repository, operation);
  const endpoint = observationResource(operation, repository.id);
  if (endpoint === undefined) return undefined;
  return {
    ...endpoint,
    kind: "rest",
    accept: "json",
    path: `/repositories/${String(repository.id)}${endpoint.path}`,
  };
}
