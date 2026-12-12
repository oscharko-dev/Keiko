import {
  isGitHubBranchName as gitHubBranchName,
  type GitHubEverydayWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

export type GitHubMutationTool = Exclude<GitHubEverydayWriteOperation, "github.merge-pull-request">;

export interface GitHubEverydayWrite {
  readonly kind: "everyday";
  readonly repositoryId: number;
  readonly tool: GitHubMutationTool;
  readonly args: CatalogJsonObject;
  /** Native immutable ID obtained by a read of the approved repository and pull. */
  readonly nodeId?: string;
  /** The draft release the person approved for publication, which the publication itself sets. */
  readonly approvedRelease?: GitHubApprovedRelease;
  /** The run and pull request head a re-run of failed jobs is bound to. */
  readonly rerun?: { readonly head: string; readonly attempt: number };
}

/** A draft release as the person approved it on the publication card. */
export interface GitHubApprovedRelease {
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  readonly prerelease: boolean;
  /** The commit the published tag names: where an existing tag is, or where a new one is created. */
  readonly commit: string;
  /** The tag exists already, so publishing leaves it where it is. */
  readonly tagExists: boolean;
  /** The files the draft carried when approved: the published release carries exactly these. */
  readonly assets: readonly { readonly id: number }[];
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

/** The approved content the publishing write sets itself, so a concurrent edit is not published. */
function approvedReleaseFields(approved: GitHubApprovedRelease): CatalogJsonObject | undefined {
  if (!/^[a-f0-9]{40}$/u.test(approved.commit)) return undefined;
  return {
    tag_name: approved.tag,
    name: approved.title,
    body: approved.body,
    prerelease: approved.prerelease,
    ...(approved.tagExists ? {} : { target_commitish: approved.commit }),
  };
}

/**
 * Publishing is a write on the draft's id that carries the approved tag, title, text and
 * pre-release flag. A new tag is created at the approved commit, never at whatever the target
 * branch has moved to; an existing tag stays where it is. Without that approval nothing is encoded.
 */
function publishWrite(root: string, request: GitHubEverydayWrite): GitHubWriteWire | undefined {
  const { args, approvedRelease } = request;
  if (!nativeNumber(args.releaseId) || approvedRelease === undefined) return undefined;
  const approved = approvedReleaseFields(approvedRelease);
  if (approved === undefined) return undefined;
  return jsonWrite("PATCH", root + "/releases/" + String(args.releaseId), {
    draft: false,
    ...approved,
  });
}

/** A release is always created as a draft; publishing is a separate write on the draft's id. */
function releaseWrite(
  _tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  if (!gitHubBranchName(args.tag)) return undefined;
  if (args.target !== undefined && !gitHubBranchName(args.target)) return undefined;
  return jsonWrite("POST", root + "/releases", {
    tag_name: args.tag,
    draft: true,
    ...(typeof args.title === "string" ? { name: args.title } : {}),
    ...(typeof args.body === "string" ? { body: args.body } : {}),
    ...(typeof args.target === "string" ? { target_commitish: args.target } : {}),
    ...(typeof args.prerelease === "boolean" ? { prerelease: args.prerelease } : {}),
  });
}

/** Re-running failed jobs takes no body: it names the run, bound to a head read just before. */
function rerunWrite(root: string, request: GitHubEverydayWrite): GitHubWriteWire | undefined {
  const { runId } = request.args;
  if (!nativeNumber(runId) || request.rerun === undefined) return undefined;
  return { method: "POST", path: `${root}/actions/runs/${String(runId)}/rerun-failed-jobs` };
}

function hasReviewers(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function reviewerPullWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  if (!nativeNumber(args.number)) return undefined;
  const pull = root + "/pulls/" + String(args.number);
  const removing = tool === "github.remove-reviewers";
  const users = args.reviewers ?? (removing ? [] : undefined);
  const teams = args.teamReviewers;
  if (!hasReviewers(users) && !hasReviewers(teams)) return undefined;
  return jsonWrite(removing ? "DELETE" : "POST", pull + "/requested_reviewers", {
    ...(users === undefined ? {} : { reviewers: users }),
    ...(teams === undefined ? {} : { team_reviewers: teams }),
  });
}

function branchWrite(
  tool: GitHubMutationTool,
  root: string,
  args: CatalogJsonObject,
): GitHubWriteWire | undefined {
  const branch = args.branch;
  if (typeof branch !== "string" || !gitHubBranchName(branch)) return undefined;
  if (tool === "github.delete-branch")
    return { method: "DELETE", path: root + "/git/refs/heads/" + branchRefPath(branch) };
  return typeof args.commit === "string" && /^[a-f0-9]{40}$/u.test(args.commit)
    ? jsonWrite("POST", root + "/git/refs", { ref: "refs/heads/" + branch, sha: args.commit })
    : undefined;
}

export function everydayWriteWire(request: GitHubEverydayWrite): GitHubWriteWire | undefined {
  const { tool, args, nodeId, repositoryId } = request;
  if (!nativeNumber(repositoryId)) return undefined;
  const root = "/repositories/" + String(repositoryId);
  if (gitHubGraphMutation(tool)) return graphWrite(tool, nodeId);
  if (tool === "github.publish-release") return publishWrite(root, request);
  if (tool === "github.rerun-failed-jobs") return rerunWrite(root, request);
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
    "github.create-release": releaseWrite,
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
