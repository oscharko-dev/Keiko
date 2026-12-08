import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  catalogJsonBytes,
  createToolDescriptor,
  createToolRef,
} from "@oscharko-dev/keiko-tool-catalog";
import type { GitHubReadBinding, GitHubReadProviderOptions } from "./provider.js";
import { GITHUB_READ_REPOSITORY, githubReadOperations } from "./registry.js";
import {
  GITHUB_READ_REFUSAL_SCHEMA,
  githubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import { githubOperationRequest } from "./requests.js";
import { resolveGitHubRepository, type GitHubRepository } from "./repositoryScope.js";
import {
  GITHUB_REVIEW_AUDIT_LACKING_MAX,
  GITHUB_REVIEW_AUDIT_NONE_REASONS,
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
  GITHUB_REVIEW_AUDIT_REVIEWS_MAX,
  GITHUB_REVIEW_AUDIT_STATES,
  auditGitHubPullReviews,
  type GitHubAuditPull,
  type GitHubAuditReview,
  type GitHubAuditTemplate,
  type GitHubPullAudit,
  type GitHubReviewAudit,
} from "./reviewAudit.js";
import { withRecordedTemplates } from "./reviewAuditHistory.js";
import { sourceRevision } from "./reviewBody.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";
import { listGitHubReviewTemplateCatalog } from "./reviewTemplates.js";
import type { GitHubTemplateSourceOptions } from "./reviewTemplateTool.js";

export const GITHUB_REVIEW_AUDIT = "github.review-audit";
const DESCRIPTION =
  "Audit the reviews of one page of pull requests: for each, the review template they follow and the sections they lack.";
const MAX_RESULT_BYTES = 60_000;
const REVIEWS_PAGE_SIZE = 100;
/**
 * GitHub lists reviews oldest first, so the newest are on the last page. A pull request with more
 * reviews than these pages hold is audited on the ones read and marked truncated.
 */
const REVIEWS_PAGES_MAX = 3;
const REVIEW_STATES: readonly GitHubAuditReview["state"][] = [
  ...GITHUB_REVIEW_AUDIT_STATES,
  "PENDING",
];
const PAGE_MAX = 100;
const NATURAL = { type: "integer", minimum: 0 } as const;
const STRING = { type: "string" } as const;

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[],
): CatalogJsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const TEMPLATE = object({ name: STRING, version: NATURAL }, ["name", "version"]);
const SECTIONS = {
  type: "array",
  maxItems: GITHUB_REVIEW_AUDIT_LACKING_MAX,
  items: STRING,
} as const;
const VERDICT = {
  status: { type: "string", enum: ["follows", "lacks", "none"] },
  template: TEMPLATE,
  lacking: SECTIONS,
  lackingTruncated: { type: "boolean" },
  reason: { type: "string", enum: [...GITHUB_REVIEW_AUDIT_NONE_REASONS] },
} as const;
const REVIEW = object(
  {
    id: NATURAL,
    state: { type: "string", enum: [...GITHUB_REVIEW_AUDIT_STATES] },
    ...VERDICT,
    reordered: NATURAL,
    claimed: STRING,
  },
  ["id", "state", "status"],
);
const PULL = object(
  {
    number: NATURAL,
    reviewsConsidered: NATURAL,
    reviewsOmitted: NATURAL,
    truncated: { type: "boolean" },
    ...VERDICT,
    reviews: { type: "array", maxItems: GITHUB_REVIEW_AUDIT_REVIEWS_MAX, items: REVIEW },
  },
  ["number", "reviewsConsidered", "reviewsOmitted", "truncated", "status"],
);

const TOTALS = object(
  {
    pulls: NATURAL,
    follows: NATURAL,
    lacks: NATURAL,
    none: NATURAL,
    reviewsConsidered: NATURAL,
    reviewsOmitted: NATURAL,
    byReason: object(
      Object.fromEntries(GITHUB_REVIEW_AUDIT_NONE_REASONS.map((reason) => [reason, NATURAL])),
      [...GITHUB_REVIEW_AUDIT_NONE_REASONS],
    ),
  },
  ["pulls", "follows", "lacks", "none", "reviewsConsidered", "reviewsOmitted", "byReason"],
);

export const GITHUB_REVIEW_AUDIT_DECLARATION = {
  name: GITHUB_REVIEW_AUDIT,
  title: DESCRIPTION,
  risk: "read",
  descriptor: createToolDescriptor({
    toolRef: createToolRef("keiko.github.review.audit", 1),
    description: DESCRIPTION,
    inputSchema: object(
      {
        repository: GITHUB_READ_REPOSITORY,
        page: { type: "integer", minimum: 1, maximum: PAGE_MAX },
      },
      [],
    ),
    resultSchema: object(
      {
        operation: { type: "string", enum: [GITHUB_REVIEW_AUDIT] },
        outcome: { type: "string", enum: ["succeeded", "refused"] },
        ...GITHUB_READ_REFUSAL_SCHEMA,
        repository: GITHUB_READ_REPOSITORY,
        page: NATURAL,
        nextPage: NATURAL,
        pulls: { type: "array", maxItems: GITHUB_REVIEW_AUDIT_PULLS_MAX, items: PULL },
        totals: TOTALS,
        pullsOmitted: NATURAL,
        truncated: { type: "boolean" },
        detailOmitted: { type: "boolean" },
        templateCount: NATURAL,
        untrusted: { type: "boolean", enum: [true] },
      },
      ["operation", "outcome"],
    ),
    effects: ["connector-access"],
    actionMapping: [{ action: GITHUB_REVIEW_AUDIT, effects: ["connector-access"] }],
    policyReferences: ["adr-0128"],
    handlerRequirement: { id: GITHUB_REVIEW_AUDIT, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 512,
      maxResultBytes: 65_536,
      maxResultCount: 1,
      maxDurationMs: 120_000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  }),
} as const;

/** Body-free facts about one audit run. Counts and closed values only. */
export interface GitHubReviewAuditObservation {
  readonly outcome: "completed" | "refused";
  readonly reason?: GitHubReadRefusal | "internal" | "aborted";
  readonly pulls: number;
  readonly reviews: number;
  readonly follows: number;
  readonly lacks: number;
  readonly none: number;
  readonly templates: number;
  readonly truncated: boolean;
}

export interface GitHubReviewAuditOptions<Context extends ManagedMcpInvocationContext> extends Pick<
  GitHubReadProviderOptions<Context>,
  "binding" | "request" | "reviewTemplates"
> {
  readonly observe?: (correlationId: string, observation: GitHubReviewAuditObservation) => void;
}

interface Refused {
  readonly refused: GitHubReadRefusal;
}

function operationRequest(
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

interface Rows {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  /** GitHub announced a further page. */
  readonly more: boolean;
  /** Rows that were not objects. Only a review page keeps reading past them. */
  readonly unreadable: number;
}

async function rows(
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

function positive(value: unknown): number | undefined {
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
  return id === undefined || state === undefined || typeof body !== "string"
    ? undefined
    : { id, state, body };
}

function readPull(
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

async function readPulls(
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

async function readTemplates(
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

function resultData(
  audit: GitHubReviewAudit,
  facts: {
    readonly repository: string;
    readonly page: number;
    readonly more: boolean;
    readonly templates: number;
  },
): CatalogJsonObject {
  const base = {
    operation: GITHUB_REVIEW_AUDIT,
    outcome: "succeeded",
    repository: facts.repository,
    page: facts.page,
    ...(facts.more && facts.page < PAGE_MAX ? { nextPage: facts.page + 1 } : {}),
    totals: audit.totals,
    pullsOmitted: audit.pullsOmitted,
    truncated: audit.truncated || (facts.more && facts.page >= PAGE_MAX),
    templateCount: facts.templates,
    untrusted: true,
  };
  // The audit holds only JSON values; the cast states that for the catalog's JSON type.
  const full = {
    ...base,
    pulls: audit.pulls,
    detailOmitted: false,
  } as unknown as CatalogJsonObject;
  if (catalogJsonBytes(full) <= MAX_RESULT_BYTES) return full;
  const lean = {
    ...base,
    pulls: audit.pulls.map(withoutReviews),
    detailOmitted: true,
    truncated: true,
  } as unknown as CatalogJsonObject;
  if (catalogJsonBytes(lean) <= MAX_RESULT_BYTES) return lean;
  // Without section names a pull request is a few counts and one template name: thirty of them
  // always fit, so the verdicts survive even when every pull request lacks long section names.
  return {
    ...base,
    pulls: audit.pulls.map((pull) => withoutSectionNames(withoutReviews(pull))),
    detailOmitted: true,
    truncated: true,
  } as unknown as CatalogJsonObject;
}

/** The pull request audit without its reviews, kept per verdict so `lacking` stays reachable. */
type LeanPull = GitHubPullAudit extends infer Pull
  ? Pull extends GitHubPullAudit
    ? Omit<Pull, "reviews">
    : never
  : never;

function withoutReviews({ reviews: _reviews, ...pull }: GitHubPullAudit): LeanPull {
  return pull;
}

function withoutSectionNames(pull: LeanPull): LeanPull {
  return pull.status === "lacks"
    ? { ...pull, lacking: [], lackingTruncated: pull.lacking.length > 0 || pull.lackingTruncated }
    : pull;
}

function observation(audit: GitHubReviewAudit, templates: number): GitHubReviewAuditObservation {
  const { totals } = audit;
  return {
    outcome: "completed",
    pulls: totals.pulls,
    reviews: totals.reviewsConsidered,
    follows: totals.follows,
    lacks: totals.lacks,
    none: totals.none,
    templates,
    truncated: audit.truncated,
  };
}

const REFUSED_FACTS = {
  pulls: 0,
  reviews: 0,
  follows: 0,
  lacks: 0,
  none: 0,
  templates: 0,
  truncated: false,
} as const;

/** One page of pull requests audited against the catalog and the templates their reviews recorded. */
async function auditPage(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  page: number,
  templates: readonly GitHubAuditTemplate[],
): Promise<{ readonly audit: GitHubReviewAudit; readonly more: boolean } | Refused> {
  const listed = await readPulls(read, repository, page);
  if ("refused" in listed) return listed;
  // A review's recorded commit is the default branch's head at that time: read what it names.
  const recorded = await withRecordedTemplates(read, listed.pulls, templates);
  if ("refused" in recorded) return recorded;
  return {
    audit: auditGitHubPullReviews(recorded.pulls, recorded.templates),
    more: listed.full,
  };
}

interface AuditOutcome {
  readonly result: ManagedMcpToolResult;
  readonly seen: GitHubReviewAuditObservation;
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReviewAuditOptions<Context>,
  args: CatalogJsonObject,
  context: Context,
): Promise<AuditOutcome> {
  const refuse = (reason: GitHubReadRefusal): AuditOutcome => ({
    result: githubReadRefusal(reason),
    seen: { ...REFUSED_FACTS, outcome: "refused", reason },
  });
  const binding = options.binding(context);
  if (binding === undefined) return refuse("connector-scope-missing");
  const page = args.page === undefined ? 1 : positive(args.page);
  if (page === undefined || page > PAGE_MAX) return refuse("invalid-arguments");
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return refuse("repository-outside-scope");
  const read: GitHubReviewRead = (query) => {
    context.signal.throwIfAborted();
    return context.beforeEffect()
      ? options.request(binding, query, context)
      : Promise.resolve({ kind: "stale-connection" });
  };
  const templates = await readTemplates(
    read,
    binding,
    repository,
    options.reviewTemplates?.(context) ?? {},
  );
  if ("refused" in templates) return refuse(templates.refused);
  const audited = await auditPage(read, repository, page, templates);
  if ("refused" in audited) return refuse(audited.refused);
  const { audit, more } = audited;
  const data = resultData(audit, {
    repository: `${repository.owner}/${repository.name}`,
    page,
    more,
    templates: templates.length,
  });
  return { result: { data }, seen: observation(audit, templates.length) };
}

/** An audit its caller cancelled is recorded as aborted, not as a defect of the audit. */
function settledAudit(
  seen: GitHubReviewAuditObservation,
  signal: AbortSignal,
): GitHubReviewAuditObservation {
  return seen.reason === "internal" && signal.aborted ? { ...seen, reason: "aborted" } : seen;
}

export function createGitHubReviewAuditTool<Context extends ManagedMcpInvocationContext>(
  options: GitHubReviewAuditOptions<Context>,
): ManagedMcpTool<Context> {
  return {
    ...GITHUB_REVIEW_AUDIT_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      let seen: GitHubReviewAuditObservation = {
        ...REFUSED_FACTS,
        outcome: "refused",
        reason: "internal",
      };
      try {
        const outcome = await execute(options, args, context);
        seen = outcome.seen;
        return {
          ...outcome.result,
          data: { ...outcome.result.data, operation: GITHUB_REVIEW_AUDIT },
        };
      } finally {
        options.observe?.(context.correlationId, settledAudit(seen, context.signal));
      }
    },
  };
}
