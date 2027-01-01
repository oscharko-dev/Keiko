import { Buffer } from "node:buffer";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  type CatalogJsonObject,
  type CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { nativeNumber } from "./everydayWire.js";
import type { GitHubReadTool } from "./registry.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { githubSearchTool } from "./requests.js";

type UpstreamObject = Readonly<Record<string, unknown>>;
interface ProjectionBudget {
  remaining: number;
  hidden: number;
  trimmed: boolean;
  /** Set when any model-facing text spells the connection credential. */
  credentialExposed: boolean;
  incompleteReason?: GitHubIncompleteReason;
  /** Supplied by the transport, which keeps custody of the credential. */
  readonly exposesCredential?: (text: string) => boolean;
}

/** A closed reason a successful read is nevertheless not the complete answer. */
type GitHubIncompleteReason = "compare-file-cap" | "search-incomplete";

/** GitHub lists at most this many changed files on the first page of a comparison. */
const COMPARE_FILE_CAP = 300;

interface ProjectionContext {
  readonly budget: ProjectionBudget;
  readonly baseURL: string;
  readonly repository: GitHubRepository;
  readonly accountId: number;
  readonly arguments: CatalogJsonObject;
}

interface ProjectedPage {
  readonly items: readonly CatalogJsonObject[];
  readonly truncated: boolean;
  readonly hiddenContentCount: number;
  readonly nativeRefused: boolean;
  readonly incompleteReason?: GitHubIncompleteReason;
  readonly nextCursor?: string;
}

function guardCredential(budget: ProjectionBudget, ...texts: readonly string[]): void {
  if (budget.exposesCredential === undefined) return;
  if (texts.some((text) => budget.exposesCredential?.(text) === true))
    budget.credentialExposed = true;
}

function record(input: unknown): UpstreamObject | undefined {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as UpstreamObject)
    : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** GitHub counts issues and pull requests from 1, so 0 names nothing. */
function itemNumber(value: unknown): number | undefined {
  return nativeNumber(value) ? value : undefined;
}

function identity(value: unknown): string | undefined {
  if (typeof value === "string" && /^[A-Za-z0-9_+/=.-]{1,128}$/u.test(value)) return value;
  const numeric = integer(value);
  return numeric === undefined ? undefined : String(numeric);
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

function timestamp(value: unknown): string | undefined {
  return typeof value === "string" && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

function field(name: string, value: CatalogJsonValue | undefined): CatalogJsonObject {
  return value === undefined ? {} : { [name]: value };
}

function projected(
  name: string,
  value: unknown,
  association: unknown,
  budget: ProjectionBudget,
  maxBytes = 8192,
  markdown = true,
): CatalogJsonObject {
  if (typeof value !== "string") return {};
  const fact = projectGitHubAuthoredText(value, association, Math.min(budget.remaining, maxBytes), {
    markdown,
  });
  guardCredential(budget, value, fact.text);
  budget.remaining -= Buffer.byteLength(fact.text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= fact.trimmed;
  return {
    [name]: fact.text,
    authorAssociation: fact.authorAssociation,
    untrusted: true,
  };
}

function pathFact(value: unknown, budget: ProjectionBudget): CatalogJsonObject {
  if (typeof value !== "string") return {};
  const fact = projectGitHubAuthoredText(value, undefined, 512);
  guardCredential(budget, value, fact.text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= fact.trimmed;
  return { path: fact.text, untrusted: true };
}

function patchFact(
  value: unknown,
  authorAssociation: unknown,
  budget: ProjectionBudget,
): CatalogJsonObject {
  if (typeof value !== "string") return { patchState: "omitted" };
  const maxBytes = Math.min(budget.remaining, 8192);
  const fact = projectGitHubAuthoredText(value, authorAssociation, maxBytes, {
    markdown: false,
  });
  guardCredential(budget, value, fact.text);
  budget.remaining -= Buffer.byteLength(fact.text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= fact.trimmed;
  return {
    ...(fact.text.length === 0 ? {} : { patch: fact.text }),
    authorAssociation: fact.authorAssociation,
    patchState: fact.trimmed ? "trimmed" : "provided",
    untrusted: true,
  };
}

function projectedFields(input: UpstreamObject, budget: ProjectionBudget): CatalogJsonObject {
  return {
    ...projected("title", input.title, input.author_association, budget, 512),
    ...projected("text", input.body, input.author_association, budget),
    ...projected("name", input.name, input.author_association, budget, 512),
  };
}

function pullItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const number = itemNumber(input.number);
  const { baseURL, repository, budget } = context;
  return {
    ...projectedFields(input, budget),
    ...field("id", identity(input.id)),
    ...field("number", number),
    ...field("state", identity(input.state)),
    ...field("author", identity(record(input.user)?.login)),
    ...field("head", identity(record(input.head)?.sha)),
    ...field("base", identity(record(input.base)?.sha)),
    ...field(
      "url",
      number === undefined
        ? undefined
        : `${baseURL}/${repository.owner}/${repository.name}/pull/${String(number)}`,
    ),
    ...field("draft", typeof input.draft === "boolean" ? input.draft : undefined),
    ...field("merged", typeof input.merged === "boolean" ? input.merged : undefined),
    ...field("fileCount", integer(input.changed_files)),
    ...field("commentCount", integer(input.comments)),
    ...field("reviewCommentCount", integer(input.review_comments)),
    ...field("commitCount", integer(input.commits)),
  };
}

function projectedNames(
  input: unknown,
  key: string,
  budget: ProjectionBudget,
): readonly string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const names: string[] = [];
  for (const entry of input.slice(0, 100)) {
    const name = projected("name", record(entry)?.[key], undefined, budget, 512).name;
    if (typeof name === "string") names.push(name);
  }
  budget.trimmed ||= input.length > 100;
  return names;
}

function issueItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const { repository, baseURL, budget } = context;
  const number = itemNumber(input.number);
  const url =
    number === undefined
      ? undefined
      : `${baseURL}/${repository.owner}/${repository.name}/issues/${String(number)}`;
  return {
    ...displayItem(input, context),
    ...field("number", number),
    ...field("url", url),
    ...field("labels", projectedNames(input.labels, "name", budget)),
    ...field("assignees", projectedNames(input.assignees, "login", budget)),
    ...projected("milestone", record(input.milestone)?.title, undefined, budget, 512),
  };
}

function fileItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const { budget } = context;
  const path = input.filename ?? input.path ?? input.name;
  return {
    ...pathFact(path, budget),
    ...patchFact(input.patch, input.author_association, budget),
    ...field("status", identity(input.status)),
    ...field("additions", integer(input.additions)),
    ...field("deletions", integer(input.deletions)),
    ...field("changes", integer(input.changes)),
  };
}

function displayItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const recordCommit = record(input.commit);
  const output = record(input.output);
  const body = input.body ?? input.message ?? recordCommit?.message ?? output?.summary;
  return {
    ...projected("title", input.title, input.author_association, context.budget, 512),
    ...projected("name", input.name, input.author_association, context.budget, 512),
    ...projected("text", body, input.author_association ?? input.authorAssociation, context.budget),
    ...pathFact(input.path, context.budget),
    ...field("id", identity(input.id)),
    ...field("commit", identity(input.sha)),
    ...field("state", identity(input.state)),
    ...field("reviewCommit", isGitObjectId(input.commit_id) ? input.commit_id : undefined),
    ...field("submittedAt", timestamp(input.submitted_at)),
    ...field("status", identity(input.status)),
    ...field("conclusion", identity(input.conclusion)),
    ...field("author", identity(record(input.user ?? input.author)?.login)),
    ...field("line", integer(input.line)),
  };
}

function contentsText(input: UpstreamObject): string | undefined {
  if (input.encoding !== "base64" || typeof input.content !== "string") return undefined;
  const encoded = input.content.replaceAll(/\s/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function contentItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const text = contentsText(input);
  return {
    ...pathFact(input.path, context.budget),
    ...projected("text", text, undefined, context.budget, 8192, false),
    ...field("type", identity(input.type)),
    ...field("commit", identity(context.arguments.commit)),
    ...field("blobSha", input.type === "file" && isGitObjectId(input.sha) ? input.sha : undefined),
    ...field("byteCount", integer(input.size)),
    ...field("patchState", input.type === "file" && text === undefined ? "omitted" : undefined),
  };
}

function readonlyRows(input: unknown): readonly UpstreamObject[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const rows = input.map(record);
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

/** Threads count only when the repository they came from is the approved one, by database ID. */
function threadConnection(body: unknown, repository: GitHubRepository): UpstreamObject | undefined {
  const node = record(record(record(body)?.data)?.node);
  if (node?.databaseId !== repository.id) return undefined;
  return record(record(node.pullRequest)?.reviewThreads);
}

function threadItems(
  input: UpstreamObject,
  context: ProjectionContext,
): readonly CatalogJsonObject[] {
  const connection = record(input.comments);
  const comments = readonlyRows(connection?.nodes) ?? [];
  const totalCount = integer(connection?.totalCount);
  if (totalCount !== undefined && totalCount > comments.length) context.budget.trimmed = true;
  const id = identity(input.id);
  const row: CatalogJsonObject = {
    ...pathFact(input.path, context.budget),
    ...field("id", id),
    ...field("line", integer(input.line)),
    ...field("resolved", typeof input.isResolved === "boolean" ? input.isResolved : undefined),
    ...field("outdated", typeof input.isOutdated === "boolean" ? input.isOutdated : undefined),
    ...field("commentCount", totalCount),
  };
  return [
    row,
    ...comments.map((comment) => ({ ...displayItem(comment, context), ...field("threadId", id) })),
  ];
}

/** A release is a draft, a pre-release or published; its tag is `name`, its target is `commit`. */
function releaseState(input: UpstreamObject): string | undefined {
  if (typeof input.draft !== "boolean") return undefined;
  if (input.draft) return "draft";
  return input.prerelease === true ? "prerelease" : "published";
}

function releaseItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const { budget } = context;
  return {
    ...projected("title", input.name, undefined, budget, 512),
    ...projected("name", input.tag_name, undefined, budget, 255),
    // The branch or commit the release starts from. The read result's item schema closes every
    // undeclared name, and `commit` stays a resolved SHA, so this ref is reported as `base`.
    ...projected("base", input.target_commitish, undefined, budget, 255),
    ...projected("text", input.body, undefined, budget),
    ...field("id", identity(input.id)),
    ...field("draft", typeof input.draft === "boolean" ? input.draft : undefined),
    ...field("prerelease", typeof input.prerelease === "boolean" ? input.prerelease : undefined),
    ...field("state", releaseState(input)),
    ...field("author", identity(record(input.author)?.login)),
  };
}

/** An asset of a release: its file name, size and GitHub's content digest, never a download URL. */
function releaseAssetItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const { budget } = context;
  return {
    ...projected("name", input.name, undefined, budget, 512),
    ...field("id", identity(input.id)),
    ...field("byteCount", integer(input.size)),
    ...field("state", typeof input.state === "string" ? input.state.slice(0, 32) : undefined),
    ...field(
      "digest",
      typeof input.digest === "string" && /^[a-z0-9]{3,16}:[0-9a-f]{16,128}$/u.test(input.digest)
        ? input.digest
        : undefined,
    ),
  };
}

/** Generated notes: a proposed title and the notes text, both untrusted GitHub text. */
function releaseNotesItem(input: UpstreamObject, context: ProjectionContext): CatalogJsonObject {
  const { budget } = context;
  return {
    ...projected("title", input.name, undefined, budget, 512),
    ...projected("text", input.body, undefined, budget),
  };
}

type RowProjector = (input: UpstreamObject, context: ProjectionContext) => CatalogJsonObject;
const PROJECTORS: Readonly<Partial<Record<GitHubReadTool, RowProjector>>> = {
  "github.pull-request": pullItem,
  "github.pull-requests": pullItem,
  "github.review-queue": pullItem,
  "github.search-pulls": pullItem,
  "github.search-code": (row, { budget }) => ({
    ...projected("name", row.name, undefined, budget, 512),
    ...pathFact(row.path, budget),
    ...field("blobSha", isGitObjectId(row.sha) ? row.sha : undefined),
    untrusted: true,
  }),
  "github.issue": issueItem,
  "github.search-issues": issueItem,
  "github.branches": (row, context) => ({
    ...projected("name", row.name, undefined, context.budget, 512),
    ...field("commit", identity(record(row.commit)?.sha)),
  }),
  "github.pull-request-files": fileItem,
  "github.content": contentItem,
  "github.releases": releaseItem,
  "github.release": releaseItem,
  "github.release-by-tag": releaseItem,
  "github.release-assets": releaseAssetItem,
  "github.release-notes": releaseNotesItem,
};

function compareSummary(input: UpstreamObject): readonly CatalogJsonObject[] {
  const summary: CatalogJsonObject = {
    ...field("status", identity(input.status)),
    ...field("aheadBy", integer(input.ahead_by)),
    ...field("behindBy", integer(input.behind_by)),
    ...field("commitCount", integer(input.total_commits)),
  };
  return Object.keys(summary).length === 0 ? [] : [summary];
}

/** Every comparison page lists its commits; only the first lists files, capped by GitHub. */
function projectCompare(
  body: unknown,
  context: ProjectionContext,
): readonly CatalogJsonObject[] | undefined {
  const input = record(body);
  if (input === undefined || (input.commits === undefined && input.files === undefined))
    return undefined;
  const commits = input.commits === undefined ? [] : readonlyRows(input.commits);
  const files = input.files === undefined ? [] : readonlyRows(input.files);
  if (commits === undefined || files === undefined) return undefined;
  if (files.length >= COMPARE_FILE_CAP) context.budget.incompleteReason = "compare-file-cap";
  return [
    ...compareSummary(input),
    ...commits.map((commit) => displayItem(commit, context)),
    ...files.map((file) => fileItem(file, context)),
  ];
}

function issueRow(body: unknown, number: unknown): readonly UpstreamObject[] | undefined {
  const row = record(body);
  return row !== undefined &&
    row.number === number &&
    (integer(row.id) ?? 0) > 0 &&
    row.pull_request === undefined
    ? [row]
    : undefined;
}

function objectRows(
  tool: GitHubReadTool,
  value: UpstreamObject,
  releaseId: unknown,
  tag: unknown,
): readonly UpstreamObject[] | undefined {
  switch (tool) {
    case "github.pull-request":
    case "github.content":
      return [value];
    case "github.release":
      return value.id === releaseId ? [value] : undefined;
    // A tag read answers only for the tag it was asked for, never for another release.
    case "github.release-by-tag":
      return value.tag_name === tag ? [value] : undefined;
    case "github.release-notes":
      return [value];
    case "github.check-runs":
      return readonlyRows(value.check_runs);
    case "github.commit-status":
      return readonlyRows(value.statuses);
    default:
      return undefined;
  }
}

function payloadRows(
  tool: GitHubReadTool,
  body: unknown,
  number: unknown,
  releaseId: unknown,
  tag: unknown,
): readonly UpstreamObject[] | undefined {
  if (tool === "github.issue") return issueRow(body, number);
  if (Array.isArray(body)) return readonlyRows(body);
  const value = record(body);
  if (value === undefined) return undefined;
  return githubSearchTool(tool)
    ? readonlyRows(value.items)
    : objectRows(tool, value, releaseId, tag);
}

function scopedRows(
  tool: GitHubReadTool,
  rows: readonly UpstreamObject[],
  context: ProjectionContext,
): readonly UpstreamObject[] {
  if (tool === "github.pending-review")
    return rows.filter(
      (row) => row.state === "PENDING" && record(row.user)?.id === context.accountId,
    );
  const path = context.arguments.path;
  if (tool === "github.pull-request-files" && typeof path === "string") {
    return rows.filter((row) => row.filename === path);
  }
  return rows;
}

function markIncompleteSearch(body: unknown, context: ProjectionContext): void {
  if (record(body)?.incomplete_results === true)
    context.budget.incompleteReason = "search-incomplete";
}

function projectPayload(
  tool: GitHubReadTool,
  body: unknown,
  context: ProjectionContext,
): readonly CatalogJsonObject[] | undefined {
  if (tool === "github.pull-request-diff") {
    if (typeof body !== "string") return undefined;
    return [projected("patch", body, undefined, context.budget, context.budget.remaining, false)];
  }
  if (tool === "github.compare") return projectCompare(body, context);
  if (githubSearchTool(tool)) markIncompleteSearch(body, context);
  if (tool === "github.review-threads")
    return readonlyRows(threadConnection(body, context.repository)?.nodes)?.flatMap((thread) =>
      threadItems(thread, context),
    );
  const rows = payloadRows(
    tool,
    body,
    context.arguments.number,
    context.arguments.releaseId,
    context.arguments.tag,
  );
  const project = PROJECTORS[tool] ?? displayItem;
  return rows === undefined
    ? undefined
    : scopedRows(tool, rows, context).map((row) => project(row, context));
}

const HEAD_LINKED = new Set(["added", "modified", "renamed", "copied", "changed"]);

/**
 * The commits the rows of a changed-file page link their content at. A row GitHub lists as added
 * or changed links the pull request's head; a removed row links the commit it was removed from
 * and says nothing about the head, so it is left out. The provider compares these with the head
 * the pull request itself reports, to notice a list that moved while it was read.
 */
export function githubChangedFileRevisions(body: unknown): readonly string[] {
  const refs = new Set<string>();
  for (const row of Array.isArray(body) ? body : []) {
    const ref = headLinkedRevision(record(row));
    if (ref !== undefined) refs.add(ref);
  }
  return [...refs];
}

function headLinkedRevision(row: UpstreamObject | undefined): string | undefined {
  const link = row?.contents_url;
  if (typeof link !== "string" || !URL.canParse(link)) return undefined;
  if (typeof row?.status !== "string" || !HEAD_LINKED.has(row.status)) return undefined;
  const ref = new URL(link).searchParams.get("ref");
  return ref !== null && /^[0-9a-f]{40}$/iu.test(ref) ? ref.toLowerCase() : undefined;
}

function cursorFor(body: unknown, repository: GitHubRepository): string | undefined {
  const info = record(threadConnection(body, repository)?.pageInfo);
  const cursor = info?.endCursor;
  return info?.hasNextPage === true &&
    typeof cursor === "string" &&
    /^[A-Za-z0-9_+/=-]{1,512}$/u.test(cursor)
    ? cursor
    : undefined;
}

export function projectGitHubOperation(
  tool: GitHubReadTool,
  body: unknown,
  options: Omit<ProjectionContext, "budget"> & {
    readonly maxTextBytes: number;
    readonly exposesCredential?: (text: string) => boolean;
  },
): ProjectedPage | undefined {
  const { exposesCredential, maxTextBytes, ...scope } = options;
  const budget: ProjectionBudget = {
    remaining: maxTextBytes,
    hidden: 0,
    trimmed: false,
    credentialExposed: false,
    ...(exposesCredential === undefined ? {} : { exposesCredential }),
  };
  const rows = projectPayload(tool, body, { ...scope, budget });
  if (rows === undefined || budget.credentialExposed) return undefined;
  const items = rows.slice(0, 60);
  const nextCursor =
    tool === "github.review-threads" ? cursorFor(body, scope.repository) : undefined;
  const { incompleteReason } = budget;
  return {
    items,
    truncated: budget.trimmed || items.length < rows.length || incompleteReason !== undefined,
    hiddenContentCount: budget.hidden,
    nativeRefused: items.some((item) => item.patchState === "omitted"),
    ...(incompleteReason === undefined ? {} : { incompleteReason }),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}
