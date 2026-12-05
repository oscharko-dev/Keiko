import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

import type { GitHubEverydayWriteOperation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export type GitHubMutationTool = Exclude<GitHubEverydayWriteOperation, "github.merge-pull-request">;

export interface GitHubEverydayWrite {
  readonly kind: "everyday";
  readonly repositoryId: number;
  readonly tool: GitHubMutationTool;
  readonly args: CatalogJsonObject;
  /** Native immutable ID obtained by a read of the approved repository and pull. */
  readonly nodeId?: string;
}

export interface GitHubMergeWrite {
  readonly kind: "merge-pull";
  readonly repositoryId: number;
  readonly number: number;
  readonly head: string;
  readonly strategy: "squash" | "merge" | "rebase" | "provider-default";
}

export interface GitHubWriteWire {
  readonly method: "POST" | "PATCH" | "DELETE" | "PUT";
  readonly path: string;
  readonly body?: string;
  readonly graphql?: true;
}

export function nativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function gitHubBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isSafeGitRefName(value) &&
    value !== "HEAD" &&
    !value.startsWith("refs/")
  );
}

export function branchRefPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

export function gitHubNodeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_+=/-]{1,256}$/u.test(value);
}

function fields(args: CatalogJsonObject, keys: readonly string[]): CatalogJsonObject {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(args, key)).map((key) => [key, args[key]]),
  ) as CatalogJsonObject;
}

function jsonWrite(
  method: GitHubWriteWire["method"],
  path: string,
  body: CatalogJsonObject,
): GitHubWriteWire | undefined {
  return Object.keys(body).length > 0 ? { method, path, body: JSON.stringify(body) } : undefined;
}

const GRAPH = {
  "github.mark-ready": [
    "markPullRequestReadyForReview",
    "pullRequestId",
    "pullRequest { id isDraft }",
  ],
  "github.resolve-thread": ["resolveReviewThread", "threadId", "thread { id isResolved }"],
  "github.reopen-thread": ["unresolveReviewThread", "threadId", "thread { id isResolved }"],
} as const;

export function gitHubGraphMutation(tool: GitHubMutationTool): tool is keyof typeof GRAPH {
  return Object.hasOwn(GRAPH, tool);
}

function graphWrite(tool: keyof typeof GRAPH, nodeId: unknown): GitHubWriteWire | undefined {
  if (!gitHubNodeId(nodeId)) return undefined;
  const [name, field, selection] = GRAPH[tool];
  const query = `mutation KeikoGitHubChange($id: ID!) { ${name}(input: { ${field}: $id }) { ${selection} } }`;
  return {
    method: "POST",
    path: "/graphql",
    graphql: true,
    body: JSON.stringify({ query, variables: { id: nodeId } }),
  };
}

export function graphMutationName(tool: GitHubMutationTool): string | undefined {
  return gitHubGraphMutation(tool) ? GRAPH[tool][0] : undefined;
}

function issueWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  const issues = root + "/issues";
  if (tool === "github.create-issue")
    return typeof args.title === "string" && args.title.trim().length > 0
      ? jsonWrite("POST", issues, fields(args, ["title", "body"]))
      : undefined;
  if (!nativeNumber(args.number)) return undefined;
  const issue = issues + "/" + String(args.number);
  if (tool === "github.comment-issue") {
    if (typeof args.body !== "string" || args.body.trim().length === 0) return undefined;
    return jsonWrite("POST", issue + "/comments", { body: args.body });
  }
  return jsonWrite(
    "PATCH",
    issue,
    fields(args, ["title", "body", "state", "milestone", "labels", "assignees"]),
  );
}

function pullWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  if (args.base !== undefined && !gitHubBranchName(args.base)) return undefined;
  if (tool === "github.create-pull-request") {
    if (
      !gitHubBranchName(args.head) ||
      !gitHubBranchName(args.base) ||
      typeof args.title !== "string"
    )
      return undefined;
    return jsonWrite(
      "POST",
      root + "/pulls",
      fields(args, ["title", "body", "base", "head", "draft"]),
    );
  }
  if (!nativeNumber(args.number)) return undefined;
  const pull = root + "/pulls/" + String(args.number);
  return jsonWrite("PATCH", pull, fields(args, ["title", "body", "base"]));
}

function reviewerPullWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  if (!nativeNumber(args.number)) return undefined;
  const pull = root + "/pulls/" + String(args.number);
  const users = args.reviewers;
  const teams = args.teamReviewers;
  if (!(Array.isArray(users) && users.length > 0) && !(Array.isArray(teams) && teams.length > 0))
    return undefined;
  return jsonWrite(
    tool === "github.request-reviewers" ? "POST" : "DELETE",
    pull + "/requested_reviewers",
    {
      ...(users === undefined ? {} : { reviewers: users }),
      ...(teams === undefined ? {} : { team_reviewers: teams }),
    },
  );
}

function branchWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  if (!gitHubBranchName(args.branch)) return undefined;
  if (tool === "github.delete-branch")
    return { method: "DELETE", path: root + "/git/refs/heads/" + branchRefPath(args.branch) };
  return typeof args.commit === "string" && /^[a-f0-9]{40}$/u.test(args.commit)
    ? jsonWrite("POST", root + "/git/refs", { ref: "refs/heads/" + args.branch, sha: args.commit })
    : undefined;
}

export function everydayWriteWire(request: GitHubEverydayWrite): GitHubWriteWire | undefined {
  const { tool, args, nodeId, repositoryId } = request;
  if (!nativeNumber(repositoryId)) return undefined;
  const root = "/repositories/" + String(repositoryId);
  if (gitHubGraphMutation(tool)) return graphWrite(tool, nodeId);
  const builders = {
    "github.create-issue": issueWrite,
    "github.update-issue": issueWrite,
    "github.comment-issue": issueWrite,
    "github.create-branch": branchWrite,
    "github.delete-branch": branchWrite,
    "github.create-pull-request": pullWrite,
    "github.update-pull-request": pullWrite,
    "github.request-reviewers": reviewerPullWrite,
    "github.remove-reviewers": reviewerPullWrite,
  };
  return Object.hasOwn(builders, tool) ? builders[tool](tool, root, args) : undefined;
}

export function mergeWriteWire(request: GitHubMergeWrite): GitHubWriteWire | undefined {
  const { repositoryId, number, head, strategy } = request;
  if (!nativeNumber(repositoryId) || !nativeNumber(number) || !/^[0-9a-f]{40}$/u.test(head))
    return undefined;
  if (!["provider-default", "merge", "squash", "rebase"].includes(strategy)) return undefined;
  return jsonWrite("PUT", `/repositories/${String(repositoryId)}/pulls/${String(number)}/merge`, {
    sha: head,
    ...(strategy === "provider-default" ? {} : { merge_method: strategy }),
  });
}
