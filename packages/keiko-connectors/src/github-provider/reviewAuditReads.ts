import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitHubReadBinding } from "./provider.js";
import { githubReadOperations } from "./registry.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { githubOperationRequest, type GitHubRestReadRequest } from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";
import {
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
  GITHUB_REVIEW_AUDIT_STATES,
  type GitHubAuditPull,
  type GitHubReviewDismissal,
  type GitHubAuditReview,
  type GitHubAuditTemplate,
} from "./reviewAudit.js";
import {
  GITHUB_AUDIT_LIST_PAGE_SIZE,
  GITHUB_AUDIT_LIST_PART_SIZES,
} from "./reviewAuditWindowRun.js";
import { sourceRevision } from "./reviewBody.js";
import {
  gitHubJsonObject,
  gitHubRefusalTiming,
  isGitHubReviewWriter,
  gitHubReviewReadReply,
  type GitHubReviewRead,
} from "./reviewPull.js";
import { listGitHubReviewTemplateCatalog } from "./reviewTemplates.js";
import type { GitHubTemplateSourceOptions } from "./reviewTemplateTool.js";

/**
 * A review row carries its whole body, which the template check reads, so the body cannot be left
 * out, and bots write long ones: a page of a hundred of them passes the transport's one-megabyte
 * cap. Twenty rows pass it for ordinary bodies. A page the transport cuts is read again in parts
 * of {@link GITHUB_AUDIT_REVIEWS_PART_SIZES}, down to single rows: a body is at most 65,536
 * characters, 196,608 bytes in UTF-8, so one row always fits.
 */
export const GITHUB_AUDIT_REVIEWS_PAGE_SIZE = 20;
/** The sizes a review page is read in, each dividing the one before it. */
const GITHUB_AUDIT_REVIEWS_PART_SIZES = [GITHUB_AUDIT_REVIEWS_PAGE_SIZE, 4, 1] as const;
/**
 * GitHub lists reviews oldest first, so the newest are on the last page. A pull request with more
 * reviews than these pages hold (300) is audited on the ones read and marked truncated.
 */
export const GITHUB_AUDIT_REVIEWS_PAGES_MAX = 15;
const REVIEW_STATES: readonly GitHubAuditReview["state"][] = [
  ...GITHUB_REVIEW_AUDIT_STATES,
  "PENDING",
];
export interface Refused {
  readonly refused: GitHubReadRefusal;
  /** What the model does next, when the refusal has a remedy of its own. */
  readonly message?: string;
  /** GitHub's timing facts of a rate limit (`resetAt`, `retryAfterSeconds`), so no one retries early. */
  readonly facts?: CatalogJsonObject;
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

function rowsOf(
  response: Awaited<ReturnType<GitHubReviewRead>>,
  keepReadable: boolean,
): Rows | Refused {
  const reply = gitHubReviewReadReply(response);
  if ("reason" in reply) {
    const facts = gitHubRefusalTiming(reply);
    return { refused: reply.reason, ...(Object.keys(facts).length === 0 ? {} : { facts }) };
  }
  if (!Array.isArray(reply.body)) return { refused: "github-response-unavailable" };
  const objects = reply.body.map(gitHubJsonObject);
  const readable = objects.filter((row) => row !== undefined);
  const unreadable = objects.length - readable.length;
  return unreadable > 0 && !keepReadable
    ? { refused: "github-response-unavailable" }
    : { rows: readable, more: reply.more === true, unreadable };
}

/** What the transport did to a read: it cut a response that passed its size cap. */
function cutByTransport(response: Awaited<ReturnType<GitHubReviewRead>>): boolean {
  return response.kind === "response" && response.status === 200 && response.truncated === true;
}

/**
 * One page of rows. The page is read whole; when the transport cuts it for its size, it is read
 * again as the smaller parts that make it up (the next size, whose pages divide this one's), down
 * to single rows, so one extreme row never refuses the audit. The result is the same page.
 */
export async function pagedRows(
  read: GitHubReviewRead,
  request: (page: number, size: number) => ReturnType<typeof githubOperationRequest>,
  page: number,
  sizes: readonly number[],
  keepReadable = false,
): Promise<Rows | Refused> {
  const [size, next] = sizes;
  const built = size === undefined ? undefined : request(page, size);
  if (size === undefined || built === undefined) return { refused: "invalid-arguments" };
  const response = await read(built);
  if (next === undefined || !cutByTransport(response)) return rowsOf(response, keepReadable);
  const parts = size / next;
  // The parts are read in order, each after the one before, and stop at the last page.
  const readPart = async (part: number, joined: Rows): Promise<Rows | Refused> => {
    if (part > parts || !joined.more) return joined;
    const read1 = await pagedRows(
      read,
      request,
      (page - 1) * parts + part,
      sizes.slice(1),
      keepReadable,
    );
    if ("refused" in read1) return read1;
    return await readPart(part + 1, {
      rows: [...joined.rows, ...read1.rows],
      more: read1.more,
      unreadable: joined.unreadable + read1.unreadable,
    });
  };
  return await readPart(1, { rows: [], more: true, unreadable: 0 });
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
  const submitted = submittedAt(row.submitted_at);
  return {
    id,
    state,
    body,
    ...(typeof login === "string" && login.length <= 64 ? { login } : {}),
    ...(typeof commit === "string" && /^[0-9a-f]{40}$/iu.test(commit)
      ? { commit: commit.toLowerCase() }
      : {}),
    ...(submitted === undefined ? {} : { submittedAt: submitted }),
    writer: isGitHubReviewWriter(row.author_association),
  };
}

function submittedAt(value: unknown): number | undefined {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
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
  // A row that is not an object is unreadable like a malformed review: the rest stays audited.
  const list = await pagedRows(
    read,
    (at, size) =>
      operationRequest("github.reviews", repository, { number: pull.number, page: at }, size),
    page,
    GITHUB_AUDIT_REVIEWS_PART_SIZES,
    true,
  );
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
  if (page === GITHUB_AUDIT_REVIEWS_PAGES_MAX) return { ...pageRead, reviewsTruncated: true };
  return reviewPages(read, repository, pageRead, page + 1);
}

/** Event rows are small; a page is read whole, and halved when the transport cuts it. */
const GITHUB_AUDIT_EVENTS_PART_SIZES = [100, 20, 4, 1] as const;
/** A pull request with more event pages than this (1,000 events) is not read to its end. */
const GITHUB_AUDIT_EVENTS_PAGES_MAX = 10;
const DISMISSED_STATES: Readonly<Record<string, GitHubReviewDismissal["originalState"]>> = {
  approved: "APPROVED",
  changes_requested: "CHANGES_REQUESTED",
};

/** One `review_dismissed` event as a dismissal, or nothing when a field is not what GitHub documents. */
function dismissalEvent(
  row: Readonly<Record<string, unknown>>,
): readonly [number, GitHubReviewDismissal] | undefined {
  if (row.event !== "review_dismissed") return undefined;
  const dismissed = gitHubJsonObject(row.dismissed_review);
  const id = positive(dismissed?.review_id);
  const state =
    typeof dismissed?.state === "string" ? DISMISSED_STATES[dismissed.state] : undefined;
  const at = submittedAt(row.created_at);
  return id === undefined || state === undefined || at === undefined
    ? undefined
    : [id, { dismissedAt: at, originalState: state }];
}

function eventsRequest(
  repository: GitHubRepository,
  number: number,
  page: number,
  size: number,
): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    path: `/repositories/${String(repository.id)}/issues/${String(number)}/events`,
    query: new URLSearchParams({ per_page: String(size), page: String(page) }),
  };
}

/** A rate limit ends the audit call; any other refused events read leaves the pull request marked. */
function dismissalsRefused(list: Refused, pull: GitHubAuditPull): GitHubAuditPull | Refused {
  return list.refused === "primary-rate-limit" || list.refused === "secondary-rate-limit"
    ? list
    : {
        ...pull,
        dismissalsUnavailable: true,
        dismissalsGap: { reason: "refused", refusal: list.refused },
      };
}

function gapped(pull: GitHubAuditPull, reason: "page-bound" | "unreadable-row"): GitHubAuditPull {
  return { ...pull, dismissalsUnavailable: true, dismissalsGap: { reason } };
}

/** Keeps the first dismissal event read for each review. */
function addDismissals(found: Map<number, GitHubReviewDismissal>, rows: Rows["rows"]): void {
  for (const row of rows) {
    const entry = dismissalEvent(row);
    if (entry !== undefined && !found.has(entry[0])) found.set(entry[0], entry[1]);
  }
}

/**
 * The dismissals of a pull request's reviews, read from its issue events, one page after another.
 * A rate limit ends the audit call with GitHub's reset time; any other failure, a page GitHub
 * still holds past the bound, or a dismissal event that cannot be read leaves the pull request
 * marked, and its merge decision is then unverified, never guessed.
 */
export async function readDismissals(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  pull: GitHubAuditPull,
): Promise<GitHubAuditPull | Refused> {
  const found = new Map<number, GitHubReviewDismissal>();
  for (let page = 1; page <= GITHUB_AUDIT_EVENTS_PAGES_MAX; page += 1) {
    const list = await pagedRows(
      read,
      (at, size) => eventsRequest(repository, pull.number, at, size),
      page,
      GITHUB_AUDIT_EVENTS_PART_SIZES,
      true,
    );
    if ("refused" in list) return dismissalsRefused(list, pull);
    addDismissals(found, list.rows);
    if (list.unreadable > 0) return gapped(pull, "unreadable-row");
    if (!list.more) return { ...pull, dismissals: found };
  }
  return gapped(pull, "page-bound");
}

/** List pages that make up one page of the page audit: a list page is small enough to transport. */
const LIST_PAGES_PER_AUDIT_PAGE = Math.ceil(
  GITHUB_REVIEW_AUDIT_PULLS_MAX / GITHUB_AUDIT_LIST_PAGE_SIZE,
);

/** Nothing listed yet, with the first list page still to read. */
const NO_LISTED_ROWS: Rows = Object.freeze({ rows: [], more: true, unreadable: 0 });

/**
 * The pull requests of one audit page, read as several small list pages: one list page of 30 rows
 * passes the transport's cap on a large repository. Pages are read one after another, and the
 * next only when GitHub announced it.
 */
async function listAuditPage(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  first: number,
  done: Rows = NO_LISTED_ROWS,
  offset = 0,
): Promise<Rows | Refused> {
  if (offset === LIST_PAGES_PER_AUDIT_PAGE || !done.more) return done;
  const list = await pagedRows(
    read,
    (at, size) =>
      operationRequest("github.pull-requests", repository, { state: "all", page: at }, size),
    first + offset,
    GITHUB_AUDIT_LIST_PART_SIZES,
  );
  if ("refused" in list) return list;
  return listAuditPage(
    read,
    repository,
    first,
    { rows: [...done.rows, ...list.rows], more: list.more, unreadable: 0 },
    offset + 1,
  );
}

export async function readPulls(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  page: number,
): Promise<{ readonly pulls: readonly GitHubAuditPull[]; readonly full: boolean } | Refused> {
  const list = await listAuditPage(read, repository, (page - 1) * LIST_PAGES_PER_AUDIT_PAGE + 1);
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
