import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitHubReadBinding } from "./provider.js";
import { repositoryRead } from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";
import {
  branchRefPath,
  nativeNumber,
  type GitHubApprovedRelease,
  type GitHubEverydayWrite,
} from "./everydayWire.js";
import { gitHubTagCommit } from "./release.js";
import { readScopedThread } from "./everydayThread.js";
import { gitHubRerunAdvanced, type GitHubRerunPause } from "./rerunFailedJobs.js";

type Row = Readonly<Record<string, unknown>>;

function listNames(value: unknown, property: string): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const item of value) {
    const name = gitHubJsonObject(item)?.[property];
    if (typeof name !== "string") return undefined;
    names.push(name.toLowerCase());
  }
  return names;
}

function matchesNames(
  expected: unknown,
  observed: unknown,
  key: string,
  mode: "exact" | "present" | "absent",
): boolean {
  if (expected === undefined) return true;
  if (!Array.isArray(expected)) return false;
  const names = listNames(observed, key);
  if (!names || (mode === "exact" && names.length !== expected.length)) return false;
  return expected.every(
    (name: unknown) =>
      typeof name === "string" && names.includes(name.toLowerCase()) === (mode !== "absent"),
  );
}

/** GitHub can transport a Markdown line end as CRLF or LF. Keep every other character,
 * including hard-break spaces, terminal newlines and the Unicode sequence used in code. */
function matchesBody(expected: unknown, actual: unknown): boolean {
  if (actual === null) return expected === "";
  return (
    typeof expected === "string" &&
    typeof actual === "string" &&
    expected.replaceAll("\r\n", "\n") === actual.replaceAll("\r\n", "\n")
  );
}

function matchesTitle(expected: unknown, actual: unknown): boolean {
  return (
    typeof expected === "string" && typeof actual === "string" && expected.trim() === actual.trim()
  );
}

function matchesMilestone(expected: unknown, actual: unknown): boolean {
  if (expected === undefined) return true;
  return expected === (actual === null ? null : gitHubJsonObject(actual)?.number);
}

function matchesIssue(row: Row, args: CatalogJsonObject): boolean {
  if (args.title !== undefined && !matchesTitle(args.title, row.title)) return false;
  if (args.state !== undefined && row.state !== args.state) return false;
  if (args.body !== undefined && !matchesBody(args.body, row.body)) return false;
  if (!matchesMilestone(args.milestone, row.milestone)) return false;
  return (
    matchesNames(args.labels, row.labels, "name", "exact") &&
    matchesNames(args.assignees, row.assignees, "login", "exact")
  );
}

function inRepository(ref: unknown, repositoryId: number): boolean {
  return gitHubJsonObject(gitHubJsonObject(ref)?.repo)?.id === repositoryId;
}

function matchesPublishedRefs(row: Row, request: GitHubEverydayWrite): boolean {
  const { args, repositoryId } = request;
  if (
    args.head !== undefined &&
    (!inRepository(row.head, repositoryId) || gitHubJsonObject(row.head)?.ref !== args.head)
  )
    return false;
  return args.base === undefined || gitHubJsonObject(row.base)?.ref === args.base;
}

function matchesPull(row: Row, request: GitHubEverydayWrite): boolean {
  const { args, tool, nodeId, repositoryId } = request;
  if (!inRepository(row.base, repositoryId)) return false;
  if (tool === "github.mark-ready") return row.node_id === nodeId && row.draft === false;
  if (tool === "github.create-pull-request" && row.draft !== (args.draft ?? false)) return false;
  return matchesIssue(row, args) && matchesPublishedRefs(row, request);
}

function matchesReviewers(row: Row, request: GitHubEverydayWrite): boolean {
  const mode = request.tool === "github.request-reviewers" ? "present" : "absent";
  return (
    matchesNames(request.args.reviewers, row.requested_reviewers, "login", mode) &&
    matchesNames(request.args.teamReviewers, row.requested_teams, "slug", mode)
  );
}

interface ReadbackTarget {
  readonly request: GitHubEverydayWrite;
  readonly repository: GitHubRepository;
  readonly binding: GitHubReadBinding;
  readonly read: GitHubReviewRead;
  readonly receipt: Row | undefined;
  /** Waits between the bounded readbacks of a re-run; tests supply an immediate one. */
  readonly pause?: GitHubRerunPause | undefined;
  /** The person's abort: it ends the re-run readback at once. */
  readonly signal?: AbortSignal | undefined;
}

async function matchesComment(row: Row, target: ReadbackTarget, number: number): Promise<boolean> {
  const { request, binding } = target;
  if (
    row.id !== target.receipt?.id ||
    !matchesBody(request.args.body, row.body) ||
    gitHubJsonObject(row.user)?.id !== binding.accountId ||
    typeof row.issue_url !== "string"
  )
    return false;
  return await commentIssueMatches(target, number, row.issue_url);
}

async function commentIssueMatches(
  target: ReadbackTarget,
  number: number,
  url: string,
): Promise<boolean> {
  const { repository, binding, read } = target;
  const suffix = "/issues/" + String(number);
  const api = binding.endpoints.restUrl.toLowerCase() + "/repos/";
  const actual = url.toLowerCase();
  if (actual === api + (repository.owner + "/" + repository.name).toLowerCase() + suffix)
    return true;
  if (!actual.startsWith(api) || !actual.endsWith(suffix)) return false;
  // A rename can change a native issue URL between approval and readback. Ask by immutable
  // repository ID for the canonical URL of the exact approved number; never follow the URL.
  const reply = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "issues/" + String(number))),
  );
  if ("reason" in reply) return false;
  const issue = gitHubJsonObject(reply.body);
  return (
    issue?.number === number &&
    nativeNumber(issue.id) &&
    typeof issue.url === "string" &&
    issue.url.toLowerCase() === actual
  );
}

async function branchMatches(target: ReadbackTarget): Promise<boolean> {
  const { request, read } = target;
  const branch = request.args.branch;
  if (typeof branch !== "string") return false;
  const deleting = request.tool === "github.delete-branch";
  const path = `git/${deleting ? "matching-refs" : "ref"}/heads/${branchRefPath(branch)}`;
  const result = gitHubReviewReadReply(await read(repositoryRead(request.repositoryId, path)));
  if ("reason" in result) return false;
  const ref = "refs/heads/" + branch;
  if (deleting)
    return (
      Array.isArray(result.body) &&
      result.body.every((item: unknown) => {
        const name = gitHubJsonObject(item)?.ref;
        return typeof name === "string" && name.startsWith(ref) && name !== ref;
      })
    );
  const row = gitHubJsonObject(result.body);
  return row?.ref === ref && gitHubJsonObject(row.object)?.sha === request.args.commit;
}

function readbackPath(target: ReadbackTarget, number: number): string | undefined {
  const { tool } = target.request;
  if (tool === "github.comment-issue")
    return nativeNumber(target.receipt?.id)
      ? "issues/comments/" + String(target.receipt.id)
      : undefined;
  const family =
    tool === "github.create-issue" || tool === "github.update-issue" ? "issues" : "pulls";
  return family + "/" + String(number);
}

function entityMatches(row: Row, target: ReadbackTarget, number: number): boolean {
  const { request, receipt } = target;
  if (row.number !== number || !nativeNumber(row.id)) return false;
  if (request.tool.startsWith("github.create-") && row.id !== receipt?.id) return false;
  return matchesFields(row, request);
}

function matchesFields(row: Row, request: GitHubEverydayWrite): boolean {
  if (request.tool === "github.create-issue")
    return row.pull_request === undefined && matchesIssue(row, request.args);
  if (request.tool === "github.update-issue") return matchesIssue(row, request.args);
  if (request.tool === "github.request-reviewers" || request.tool === "github.remove-reviewers")
    return matchesReviewers(row, request);
  return matchesPull(row, request);
}

/** A created draft carries the requested fields; a published release is no longer a draft. */
function draftReleaseMatches(row: Row, args: CatalogJsonObject): boolean {
  if (row.draft !== true || row.tag_name !== args.tag) return false;
  if (args.title !== undefined && !matchesTitle(args.title, row.name)) return false;
  if (args.body !== undefined && !matchesBody(args.body, row.body)) return false;
  return args.target === undefined || row.target_commitish === args.target;
}

/** The published release carries exactly the approved files, in any order. */
function publishedAssetsMatch(row: Row, approved: GitHubApprovedRelease): boolean {
  if (!Array.isArray(row.assets)) return false;
  const published = new Set<unknown>();
  for (const asset of row.assets as readonly unknown[]) {
    const id = gitHubJsonObject(asset)?.id;
    if (!nativeNumber(id) || published.has(id)) return false;
    published.add(id);
  }
  const wanted = new Set(approved.assets.map(({ id }) => id));
  return published.size === wanted.size && [...wanted].every((id) => published.has(id));
}

/** A published release carries exactly the content the person approved. */
function publishedReleaseMatches(row: Row, approved: GitHubApprovedRelease | undefined): boolean {
  if (approved === undefined || row.draft !== false || typeof row.published_at !== "string")
    return false;
  return (
    row.tag_name === approved.tag &&
    matchesTitle(approved.title, row.name ?? "") &&
    matchesBody(approved.body, row.body) &&
    row.prerelease === approved.prerelease &&
    publishedAssetsMatch(row, approved)
  );
}

function releaseFieldsMatch(row: Row, request: GitHubEverydayWrite): boolean {
  if (request.tool === "github.publish-release")
    return publishedReleaseMatches(row, request.approvedRelease);
  return (
    draftReleaseMatches(row, request.args) && row.prerelease === (request.args.prerelease ?? false)
  );
}

async function releaseMatches(target: ReadbackTarget): Promise<boolean> {
  const { request, repository, read, receipt } = target;
  const id = request.tool === "github.publish-release" ? request.args.releaseId : receipt?.id;
  if (!nativeNumber(id)) return false;
  const result = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "releases/" + String(id))),
  );
  if ("reason" in result) return false;
  const row = gitHubJsonObject(result.body);
  if (row?.id !== id || !releaseFieldsMatch(row, request)) return false;
  const approved = request.approvedRelease;
  if (request.tool !== "github.publish-release" || approved === undefined) return true;
  // The published tag names the approved commit, through an annotated tag too.
  return (await gitHubTagCommit(read, repository.id, approved.tag)) === approved.commit;
}

/** Mutations whose target is a release or a ref, not an issue or pull request number. */
function unnumberedMutation(target: ReadbackTarget): Promise<boolean> | undefined {
  const { tool } = target.request;
  if (tool === "github.rerun-failed-jobs")
    return gitHubRerunAdvanced(
      target.read,
      target.repository.id,
      target.request.args,
      target.request.rerun,
      target.pause,
      target.signal,
    );
  if (tool === "github.create-release" || tool === "github.publish-release")
    return releaseMatches(target);
  return tool === "github.create-branch" || tool === "github.delete-branch"
    ? branchMatches(target)
    : undefined;
}

export async function verifiedMutation(target: ReadbackTarget): Promise<boolean> {
  const { request, read, repository, receipt } = target;
  const direct = unnumberedMutation(target);
  if (direct !== undefined) return direct;
  const number = request.args.number ?? receipt?.number;
  if (!nativeNumber(number)) return false;
  if (request.tool === "github.resolve-thread" || request.tool === "github.reopen-thread") {
    if (request.nodeId === undefined) return false;
    const thread = await readScopedThread(read, repository, number, request.nodeId);
    return "id" in thread && thread.resolved === (request.tool === "github.resolve-thread");
  }
  return readEntity(target, number);
}

async function readEntity(target: ReadbackTarget, number: number): Promise<boolean> {
  const { repository, read } = target;
  const path = readbackPath(target, number);
  if (path === undefined) return false;
  const result = gitHubReviewReadReply(await read(repositoryRead(repository.id, path)));
  if ("reason" in result) return false;
  const row = gitHubJsonObject(result.body);
  if (!row) return false;
  return target.request.tool === "github.comment-issue"
    ? matchesComment(row, target, number)
    : entityMatches(row, target, number);
}
