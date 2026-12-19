import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import type { GitHubReadBinding, GitHubReadProviderOptions } from "./provider.js";
import { GITHUB_READ_REPOSITORY } from "./registry.js";
import {
  GITHUB_READ_REFUSAL_SCHEMA,
  githubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";
import {
  GITHUB_REVIEW_AUDIT_LACKING_MAX,
  GITHUB_REVIEW_AUDIT_NONE_REASONS,
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
  GITHUB_REVIEW_AUDIT_REVIEWS_MAX,
  GITHUB_REVIEW_AUDIT_STATES,
  auditGitHubPullReviews,
  type GitHubAuditTemplate,
  type GitHubReviewAudit,
} from "./reviewAudit.js";
import { withRecordedTemplates } from "./reviewAuditHistory.js";
import { positive, readPulls, readTemplates, type Refused } from "./reviewAuditReads.js";
import {
  GITHUB_REVIEW_AUDIT,
  PAGE_MAX,
  observation,
  resultData,
  type GitHubReviewAuditObservation,
} from "./reviewAuditResult.js";
import {
  GITHUB_AUDIT_DATE_PATTERN,
  GITHUB_AUDIT_LOGIN_PATTERN,
  GITHUB_AUDIT_REVIEWERS_MAX,
} from "./reviewAuditWindow.js";
import { auditWindow, windowed, type WindowMemo } from "./reviewAuditWindowTool.js";
import { GITHUB_AUDIT_CURSOR_PATTERN, createWindowMemo } from "./reviewAuditWindowRun.js";
import type { GitHubReviewRead } from "./reviewPull.js";

export { GITHUB_REVIEW_AUDIT, type GitHubReviewAuditObservation };

const TITLE = "Audit pull request reviews, for a page or a time window";
// At most GITHUB_DISCOVERY_DESCRIPTION_MAX characters: github_discover lists it as written.
const DESCRIPTION =
  "Audit PR reviews and templates. With since, until, mergedOnly, author or reviewer, Keiko counts merge decisions; repeat with nextCursor until window.complete. Quote its counts; report truncated, reviewsIncomplete, reviewerUnknown, outsideDecisions above 0.";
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
const DECISIONS = ["approved", "changes-requested", "no-approval", "unverified"] as const;
const PULL = object(
  {
    number: NATURAL,
    reviewsConsidered: NATURAL,
    reviewsOmitted: NATURAL,
    truncated: { type: "boolean" },
    ...VERDICT,
    reviews: { type: "array", maxItems: GITHUB_REVIEW_AUDIT_REVIEWS_MAX, items: REVIEW },
    // Only in a windowed audit: whether the pull request was merged, and how it stood on the
    // merged commit.
    merged: { type: "boolean" },
    decision: { type: "string", enum: [...DECISIONS] },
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

const WINDOW_DATE = { type: "string", pattern: GITHUB_AUDIT_DATE_PATTERN } as const;
const WINDOW_LOGIN = { type: "string", pattern: GITHUB_AUDIT_LOGIN_PATTERN } as const;
/** The filters of a windowed question: what Chat's `github.read` must accept as well. */
export const GITHUB_AUDIT_WINDOW_FILTERS = {
  since: WINDOW_DATE,
  until: WINDOW_DATE,
  mergedOnly: { type: "boolean" },
  author: WINDOW_LOGIN,
  reviewer: WINDOW_LOGIN,
} as const;
const WINDOW_INPUT = {
  ...GITHUB_AUDIT_WINDOW_FILTERS,
  cursor: { type: "string", pattern: GITHUB_AUDIT_CURSOR_PATTERN },
} as const;
const REVIEWER = object(
  {
    login: STRING,
    pulls: NATURAL,
    approved: NATURAL,
    changesRequested: NATURAL,
    dismissed: NATURAL,
    commentedOnly: NATURAL,
  },
  ["login", "pulls", "approved", "changesRequested", "dismissed", "commentedOnly"],
);
const WINDOW_RESULT = object(
  {
    since: STRING,
    until: STRING,
    mergedOnly: { type: "boolean" },
    author: STRING,
    reviewer: STRING,
    scanned: NATURAL,
    pulls: NATURAL,
    merged: NATURAL,
    notMerged: NATURAL,
    decisions: object(
      {
        approved: NATURAL,
        changesRequested: NATURAL,
        noApproval: NATURAL,
        unverified: NATURAL,
      },
      ["approved", "changesRequested", "noApproval", "unverified"],
    ),
    reviewers: { type: "array", maxItems: GITHUB_AUDIT_REVIEWERS_MAX, items: REVIEWER },
    reviewersOmitted: NATURAL,
    // Which date places a pull request, how a bare day is read and what the reviewer counts cover.
    dateBasis: object(
      {
        placedBy: { type: "string", enum: ["merged_at", "updated_at"] },
        bareDays: { type: "string", enum: ["utc"] },
        reviews: { type: "string", enum: ["all-dates"] },
      },
      ["placedBy", "bareDays", "reviews"],
    ),
    // What a merge decision counts: an approval only on the merged commit, a request for changes on
    // any commit until the reviewer decides again.
    decisionBasis: object(
      {
        approval: { type: "string", enum: ["on-merged-commit"] },
        changesRequested: { type: "string", enum: ["latest-decision-any-commit"] },
      },
      ["approval", "changesRequested"],
    ),
    // Pull requests whose reviews were not all read; of those, the ones a reviewer filter could not
    // place because the reviewer may be among the reviews that were not read.
    reviewsIncomplete: NATURAL,
    reviewerUnknown: NATURAL,
    // Merged pull requests with a decision by an account that is no owner, member or collaborator;
    // such a decision is set aside and never decides the verdict.
    outsideDecisions: NATURAL,
    complete: { type: "boolean" },
  },
  ["mergedOnly", "scanned", "pulls", "merged", "notMerged", "decisions", "complete"],
);

export const GITHUB_REVIEW_AUDIT_DECLARATION = {
  name: GITHUB_REVIEW_AUDIT,
  title: TITLE,
  risk: "read",
  descriptor: createToolDescriptor({
    toolRef: createToolRef("keiko.github.review.audit", 1),
    description: DESCRIPTION,
    inputSchema: object(
      {
        repository: GITHUB_READ_REPOSITORY,
        page: { type: "integer", minimum: 1, maximum: PAGE_MAX },
        ...WINDOW_INPUT,
      },
      [],
    ),
    resultSchema: object(
      {
        operation: { type: "string", enum: [GITHUB_REVIEW_AUDIT] },
        outcome: { type: "string", enum: ["succeeded", "refused"] },
        ...GITHUB_READ_REFUSAL_SCHEMA,
        // What to do next, when a refusal has a remedy of its own (an expired continuation).
        message: { type: "string", maxLength: 400 },
        // The two hosts of a pull request link that belongs to another GitHub than the Pod's.
        podHost: { type: "string", maxLength: 255 },
        linkHost: { type: "string", maxLength: 255 },
        repository: GITHUB_READ_REPOSITORY,
        page: NATURAL,
        nextPage: NATURAL,
        nextCursor: { type: "string", pattern: GITHUB_AUDIT_CURSOR_PATTERN },
        window: WINDOW_RESULT,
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
      maxArgumentBytes: 1024,
      maxResultBytes: 65_536,
      maxResultCount: 1,
      maxDurationMs: 120_000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  }),
} as const;

export interface GitHubReviewAuditOptions<Context extends ManagedMcpInvocationContext> extends Pick<
  GitHubReadProviderOptions<Context>,
  "binding" | "request" | "reviewTemplates" | "foreignTarget" | "selectArguments"
> {
  readonly observe?: (correlationId: string, observation: GitHubReviewAuditObservation) => void;
  /** The clock a windowed question starts by; milliseconds since the epoch. */
  readonly now?: () => number;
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

interface Connection {
  readonly args: CatalogJsonObject;
  readonly binding: GitHubReadBinding;
  readonly repository: GitHubRepository;
  readonly read: GitHubReviewRead;
  readonly page: number;
}

/** Why a call names no connection, and the facts that go with the refusal. */
interface Unconnected {
  readonly reason: GitHubReadRefusal;
  readonly facts?: CatalogJsonObject;
}

function auditPageNumber(value: unknown): number | undefined {
  const page = value === undefined ? 1 : positive(value);
  return page !== undefined && page <= PAGE_MAX ? page : undefined;
}

/** The connection, repository and page a call names, or why it names none. */
function connect<Context extends ManagedMcpInvocationContext>(
  options: GitHubReviewAuditOptions<Context>,
  requested: CatalogJsonObject,
  context: Context,
): Connection | Unconnected {
  const selected = options.selectArguments?.(requested, context, GITHUB_REVIEW_AUDIT);
  if (selected === null) return { reason: "invalid-arguments" };
  const args = selected ?? requested;
  // A link to another GitHub host refuses every read of the turn, like the other reads, and names
  // both hosts the way they do.
  const foreign = options.foreignTarget?.(context);
  if (foreign !== undefined)
    return {
      reason: "repository-outside-scope",
      facts: { podHost: foreign.podHost, linkHost: foreign.linkHost },
    };
  const binding = options.binding(context);
  if (binding === undefined) return { reason: "connector-scope-missing" };
  const page = auditPageNumber(args.page);
  if (page === undefined) return { reason: "invalid-arguments" };
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined)
    return { reason: unresolvedGitHubRepositoryReason(args.repository) };
  const read: GitHubReviewRead = (query) => {
    context.signal.throwIfAborted();
    return context.beforeEffect()
      ? options.request(binding, query, context)
      : Promise.resolve({ kind: "stale-connection" });
  };
  return { args, binding, repository, read, page };
}

/** One page of pull requests, audited and shaped as a result. */
async function auditedPage(
  connection: Connection,
  templates: readonly GitHubAuditTemplate[],
): Promise<AuditOutcome | Refused> {
  const { repository, read, page } = connection;
  const audited = await auditPage(read, repository, page, templates);
  if ("refused" in audited) return audited;
  const { audit, more } = audited;
  const data = resultData(audit, {
    repository: `${repository.owner}/${repository.name}`,
    page,
    more,
    templates: templates.length,
  });
  return { result: { data }, seen: observation(audit, templates.length) };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReviewAuditOptions<Context>,
  requested: CatalogJsonObject,
  context: Context,
  memo: WindowMemo,
): Promise<AuditOutcome> {
  const refuse = (reason: GitHubReadRefusal, facts: CatalogJsonObject = {}): AuditOutcome => ({
    result: githubReadRefusal(reason, facts),
    seen: { ...REFUSED_FACTS, outcome: "refused", reason },
  });
  const connection = connect(options, requested, context);
  if ("reason" in connection) return refuse(connection.reason, connection.facts);
  const { args, binding, repository, read } = connection;
  const source = options.reviewTemplates?.(context) ?? {};
  const templates = await readTemplates(read, binding, repository, source);
  if ("refused" in templates) return refuse(templates.refused);
  const done = windowed(args)
    ? await auditWindow(
        { repository, binding, read, templates, now: options.now ?? Date.now },
        args,
        memo,
      )
    : await auditedPage(connection, templates);
  if (!("refused" in done)) return done;
  return refuse(done.refused, {
    ...done.facts,
    ...(done.message === undefined ? {} : { message: done.message }),
  });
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
  // Windowed questions continue across calls; Keiko holds their running counts here.
  const memo = createWindowMemo();
  return {
    ...GITHUB_REVIEW_AUDIT_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      let seen: GitHubReviewAuditObservation = {
        ...REFUSED_FACTS,
        outcome: "refused",
        reason: "internal",
      };
      try {
        const outcome = await execute(options, args, context, memo);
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
