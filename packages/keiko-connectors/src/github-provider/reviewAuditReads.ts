import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitHubReadBinding } from "./provider.js";
import { githubReadOperations } from "./registry.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { githubOperationRequest } from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";
import {
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
  GITHUB_REVIEW_AUDIT_STATES,
  type GitHubAuditPull,
  type GitHubAuditReview,
  type GitHubAuditTemplate,
} from "./reviewAudit.js";
import { sourceRevision } from "./reviewBody.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";
import { listGitHubReviewTemplateCatalog } from "./reviewTemplates.js";
import type { GitHubTemplateSourceOptions } from "./reviewTemplateTool.js";

export const REVIEWS_PAGE_SIZE = 100;
/**
 * GitHub lists reviews oldest first, so the newest are on the last page. A pull request with more
 * reviews than these pages hold is audited on the ones read and marked truncated.
 */
const REVIEWS_PAGES_MAX = 3;
export const REVIEW_STATES: readonly GitHubAuditReview["state"][] = [
  ...GITHUB_REVIEW_AUDIT_STATES,
  "PENDING",
];
export interface Refused {
  readonly refused: GitHubReadRefusal;
}

export function operationRequest(
  tool: "github.pull-requests" | "github.reviews",
  repository: GitHubRepository,
  args: CatalogJsonObject,
  size: number,
): ReturnType<typeof githubOperationRequest> {
  const operation = githubReadOperations().find((entry) => entry.tool === tool);
  const request =
    operation === undefined ? undefined : githubOperationRequest(operation, repository, args);
  if (request?.kind === "rest") request.query.set("per_page", String(size));
  return request;
}

export interface Rows {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  /** GitHub announced a further page. */
  readonly more: boolean;
  /** Rows that were not objects. Only a review page keeps reading past them. */
  readonly unreadable: number;
}

export async function rows(
  read: GitHubReviewRead,
  request: ReturnType<typeof githubOperationRequest>,
  keepReadable = false,
): Promise<Rows | Refused> {
  if (request === undefined) return { refused: "invalid-arguments" };
  const reply = gitHubReviewReadReply(await read(request));
  if ("reason" in reply) return { refused: reply.reason };
  if (!Array.isArray(reply.body)) return { refused: "github-response-unavailable" };
  const objects = reply.body.map(gitHubJsonObject);
  const readable = objects.filter((row) => row !== undefined);
  const unreadable = objects.length - readable.length;
  return unreadable > 0 && !keepReadable
    ? { refused: "github-response-unavailable" }
    : { rows: readable, more: reply.more === true, unreadable };
}

export function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * A review row of a documented state, a usable id and a text (which may be empty); anything else
 * is not guessed at.
 */
function auditReview(row: Readonly<Record<string, unknown>>): GitHubAuditReview | undefined {
  const id = positive(row.id);
  const state = REVIEW_STATES.find((known) => known === row.state);
  const { body } = row;
  if (id === undefined || state === undefined || typeof body !== "string") return undefined;
  const login = gitHubJsonObject(row.user)?.login;
  const commit = row.commit_id;
  return {
    id,
    state,
    body,
    ...(typeof login === "string" && login.length <= 64 ? { login } : {}),
    ...(typeof commit === "string" && /^[0-9a-f]{40}$/iu.test(commit)
      ? { commit: commit.toLowerCase() }
      : {}),
  };
}

export function readPull(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
): Promise<GitHubAuditPull | Refused> {
  return reviewPages(read, repository, { number, reviews: [], reviewsTruncated: false }, 1);
}

/** Pages are read one after another: whether the next is read depends on this one. */
async function reviewPages(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  pull: GitHubAuditPull,
  page: number,
): Promise<GitHubAuditPull | Refused> {
  const request = operationRequest(
    "github.reviews",
    repository,
    { number: pull.number, page },
    REVIEWS_PAGE_SIZE,
  );
  // A row that is not an object is unreadable like a malformed review: the rest stays audited.
  const list = await rows(read, request, true);
  if ("refused" in list) return list;
  const audited = list.rows.map((row) => auditReview(row));
  const pageRead = {
    number: pull.number,
    reviews: [
      ...pull.reviews,
      ...audited.filter((review): review is GitHubAuditReview => review !== undefined),
    ],
    // An unreadable row marks the pull request truncated, as a page GitHub still holds does.
    reviewsTruncated: pull.reviewsTruncated || list.unreadable > 0 || audited.includes(undefined),
  };
  if (!list.more) return pageRead;
  if (page === REVIEWS_PAGES_MAX) return { ...pageRead, reviewsTruncated: true };
  return reviewPages(read, repository, pageRead, page + 1);
}

export async function readPulls(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  page: number,
): Promise<{ readonly pulls: readonly GitHubAuditPull[]; readonly full: boolean } | Refused> {
  const list = await rows(
    read,
    operationRequest(
      "github.pull-requests",
      repository,
      { state: "all", page },
      GITHUB_REVIEW_AUDIT_PULLS_MAX,
    ),
  );
  if ("refused" in list) return list;
  const pulls = await auditPulls(
    read,
    repository,
    list.rows.slice(0, GITHUB_REVIEW_AUDIT_PULLS_MAX),
    [],
  );
  if ("refused" in pulls) return pulls;
  return { pulls, full: list.more || list.rows.length >= GITHUB_REVIEW_AUDIT_PULLS_MAX };
}

/** Pull requests are read one after another, so one page never fans out into parallel reads. */
async function auditPulls(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  rest: Rows["rows"],
  pulls: readonly GitHubAuditPull[],
): Promise<readonly GitHubAuditPull[] | Refused> {
  const [row, ...after] = rest;
  if (row === undefined) return pulls;
  const number = positive(row.number);
  if (number === undefined) return { refused: "github-response-unavailable" };
  const pull = await readPull(read, repository, number);
  if ("refused" in pull) return pull;
  return auditPulls(read, repository, after, [...pulls, pull]);
}

export async function readTemplates(
  read: GitHubReviewRead,
  binding: GitHubReadBinding,
  repository: GitHubRepository,
  source: GitHubTemplateSourceOptions,
): Promise<readonly GitHubAuditTemplate[] | Refused> {
  const organization = binding.scope.repositories.find(
    ({ id }) => id === source.organizationRepositoryId,
  );
  const selection = await listGitHubReviewTemplateCatalog(
    {
      request: read,
      ...(source.directory === undefined ? {} : { directory: source.directory }),
      ...(source.personal === undefined ? {} : { personal: source.personal }),
      ...(organization === undefined ? {} : { organization }),
    },
    repository,
  );
  // An unreadable catalog would turn every review into an "unknown template" by guess.
  const failure = selection.unavailable[0];
  if (failure !== undefined) return { refused: failure };
  return selection.templates.map(({ template, source: origin }) => ({
    template,
    revision: sourceRevision(origin),
    ...(origin.kind === "personal"
      ? {}
      : { origin: { kind: origin.kind, repository: origin.repository, path: origin.path } }),
  }));
}
