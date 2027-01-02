import { Buffer } from "node:buffer";
import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitHubReviewLanguage } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import {
  readGitHubReviewFacts,
  renderGitHubReviewFacts,
  type GitHubReviewFactGaps,
  type GitHubReviewFacts,
} from "./reviewFacts.js";
import { countedDelta, type GitHubReviewDelta } from "./reviewSince.js";
import {
  GITHUB_REVIEW_RISKS_INPUT,
  readGitHubReviewRisks,
  verifiedGitHubReviewRisks,
} from "./reviewBody.js";
import {
  resolveGitHubReviewAccess,
  type GitHubReviewAccess,
  type GitHubReviewPull,
} from "./reviewPull.js";
import type { GitHubReadProviderOptions } from "./provider.js";
import {
  GITHUB_READ_INCOMPLETE_RULE,
  GITHUB_READ_REFUSAL_SCHEMA,
  githubReadRefusal,
  isGitHubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import {
  GITHUB_READ_INPUT_FIELDS,
  GITHUB_READ_REPOSITORY,
  GITHUB_READ_RESULT,
} from "./registry.js";

import type { GitHubReviewTurnState } from "./reviewTurnState.js";

export const GITHUB_REVIEW_SUMMARY = "github.review-summary";
export const GITHUB_REVIEW_LANGUAGE_INPUT = { type: "string", enum: ["en", "de"] } as const;
const NUMBER = { type: "integer", minimum: 0 } as const;
const TEXT = { type: "string" } as const;
const DESCRIPTION =
  "Read a pull request's title, review facts and evidence links for a plain-language summary, without its description";
const MAX_TEXT_BYTES = 56_000;
export const GITHUB_REVIEW_PAGE_REFUSAL = {
  reason: "page-out-of-range",
  rule: "Use a result page reported by the summary.",
} as const;

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[],
): CatalogJsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const LINK = object({ id: TEXT, label: TEXT, href: TEXT }, ["id", "label", "href"]);
const COUNTS = object(
  {
    files: NUMBER,
    additions: NUMBER,
    deletions: NUMBER,
    areas: NUMBER,
    open: NUMBER,
    resolved: NUMBER,
    approved: NUMBER,
    changesRequested: NUMBER,
    approvedEarlier: NUMBER,
    changesRequestedEarlier: NUMBER,
    outsideApproved: NUMBER,
    outsideChangesRequested: NUMBER,
    sinceCommits: NUMBER,
    sinceFiles: NUMBER,
    sinceFilesAtLeast: { type: "boolean" },
    sinceHistoryRewritten: { type: "boolean" },
    sinceBehindBy: NUMBER,
    sinceTooLarge: { type: "boolean" },
    passed: NUMBER,
    failed: NUMBER,
    pending: NUMBER,
    skipped: NUMBER,
    unknown: NUMBER,
  },
  ["files", "additions", "deletions"],
);

export const GITHUB_REVIEW_SUMMARY_FIELDS = {
  title: TEXT,
  authorAssociation: TEXT,
  untrusted: { type: "boolean" },
  factBlock: TEXT,
  factCounts: COUNTS,
  number: NUMBER,
  summaryUrl: TEXT,
  summaryPage: NUMBER,
  evidenceCount: NUMBER,
  evidence: { type: "array", items: LINK },
  riskStatements: {
    type: "array",
    items: object({ text: TEXT, links: { type: "array", items: LINK } }, ["text", "links"]),
  },
  omittedRisks: NUMBER,
  nextPage: NUMBER,
  pageReference: TEXT,
  factSourcesMissing: NUMBER,
  truncated: { type: "boolean" },
} as const;

export const GITHUB_REVIEW_SUMMARY_DECLARATION = {
  name: GITHUB_REVIEW_SUMMARY,
  title: DESCRIPTION,
  risk: "read",
  descriptor: createToolDescriptor({
    toolRef: createToolRef("keiko.github.review.summary", 1),
    description: DESCRIPTION,
    inputSchema: object(
      {
        repository: GITHUB_READ_REPOSITORY,
        number: GITHUB_READ_INPUT_FIELDS.number,
        language: GITHUB_REVIEW_LANGUAGE_INPUT,
        page: { ...NUMBER, minimum: 1, maximum: 1000 },
        risks: GITHUB_REVIEW_RISKS_INPUT,
      },
      ["number"],
    ),
    resultSchema: object(
      {
        outcome: { type: "string", enum: ["succeeded", "refused"] },
        operation: { type: "string", enum: [GITHUB_REVIEW_SUMMARY] },
        reason: {
          type: "string",
          enum: [...GITHUB_READ_REFUSAL_SCHEMA.reason.enum, GITHUB_REVIEW_PAGE_REFUSAL.reason],
        },
        rule: {
          type: "string",
          enum: [...GITHUB_READ_REFUSAL_SCHEMA.rule.enum, GITHUB_REVIEW_PAGE_REFUSAL.rule],
        },
        repository: GITHUB_READ_REPOSITORY,
        revision: TEXT,
        // Set, with the issue in `items`, when the number named an issue.
        numberIs: { type: "string", enum: ["issue"] },
        items: GITHUB_READ_RESULT.properties.items,
        hiddenContentCount: GITHUB_READ_RESULT.properties.hiddenContentCount,
        nativeRefused: GITHUB_READ_RESULT.properties.nativeRefused,
        ...GITHUB_REVIEW_SUMMARY_FIELDS,
      },
      ["outcome", "operation"],
    ),
    effects: ["connector-access"],
    actionMapping: [{ action: GITHUB_REVIEW_SUMMARY, effects: ["connector-access"] }],
    policyReferences: ["adr-0128"],
    handlerRequirement: { id: GITHUB_REVIEW_SUMMARY, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 4096,
      maxResultBytes: 65_536,
      maxResultCount: 1,
      maxDurationMs: 120_000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  }),
} as const;

export interface GitHubReviewFactsObservation {
  readonly outcome: "completed" | "incomplete" | "refused";
  readonly unavailable: number;
  readonly language?: GitHubReviewLanguage;
  readonly pagination?: SummaryPagination;
  readonly gaps?: GitHubReviewFactGaps;
  readonly risks?: SummaryRiskCounts | undefined;
  readonly reason?: GitHubReadRefusal | "page-out-of-range" | "internal";
  readonly error?: unknown;
}

interface SummaryRiskCounts {
  readonly riskCount: number;
  readonly omittedRiskCount: number;
}

interface SummaryPagination {
  readonly page: number;
  readonly evidenceOffset: number;
  readonly pageEvidence: number;
  readonly evidenceCount: number;
}

function sourceGaps(facts: GitHubReviewFacts): number {
  return [facts.areas, facts.checkCounts, facts.threads, facts.decisions].filter(
    (value) => value === null,
  ).length;
}

function sinceCounts(delta: GitHubReviewDelta | undefined): CatalogJsonObject {
  if (delta === undefined) return {};
  const counted = countedDelta(delta);
  if (counted !== undefined)
    return {
      sinceCommits: counted.commits,
      sinceFiles: counted.files,
      ...(counted.filesAtLeast ? { sinceFilesAtLeast: true } : {}),
    };
  // No count is given for rewritten history or a change too large to read: a count of zero would
  // say that nothing changed.
  return delta.rewritten
    ? { sinceHistoryRewritten: true, sinceBehindBy: delta.behindBy }
    : { sinceTooLarge: true };
}

function counts(facts: GitHubReviewFacts): CatalogJsonObject {
  return {
    files: facts.fileCount,
    additions: facts.additions,
    deletions: facts.deletions,
    ...(facts.areas === null ? {} : { areas: facts.areas.length }),
    ...facts.checkCounts,
    ...facts.threads,
    ...facts.decisions,
    ...sinceCounts(facts.sinceReview?.delta),
  };
}

const PAGE_SIZE = 20;

function requestedPage(value: CatalogJsonValue | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

interface SummaryPaging {
  readonly facts: GitHubReviewFacts;
  readonly common: CatalogJsonObject;
  readonly total: number;
}

function fittingSummaryPage(
  summary: SummaryPaging,
  page: number,
  offset: number,
  language: GitHubReviewLanguage,
):
  | { readonly data: CatalogJsonObject; readonly size: number; readonly pageEvidence: number }
  | undefined {
  const maximum = Math.min(PAGE_SIZE, summary.total - offset);
  for (let size = maximum; size >= Math.min(1, maximum); size -= 1) {
    const end = offset + size;
    const hasMore = end < summary.total;
    const partial = page > 1 || hasMore;
    const evidence = summary.facts.evidence.slice(offset, end).map((link) => ({ ...link }));
    const data = {
      ...summary.common,
      summaryPage: page,
      evidence,
      truncated: partial,
      ...(hasMore ? { nextPage: page + 1 } : {}),
      ...(partial ? { rule: GITHUB_READ_INCOMPLETE_RULE } : {}),
    };
    const range = { offset, size };
    // Both translations fit the same range, so changing language cannot skip a link or folder.
    const blocks = {
      en: renderGitHubReviewFacts(summary.facts, "en", range),
      de: renderGitHubReviewFacts(summary.facts, "de", range),
    };
    const fits = Object.values(blocks).every(
      (factBlock) => Buffer.byteLength(JSON.stringify({ ...data, factBlock })) <= MAX_TEXT_BYTES,
    );
    if (fits)
      return {
        data: { ...data, factBlock: blocks[language] },
        size,
        pageEvidence: evidence.length,
      };
  }
  return undefined;
}

/** The title is the author's own text: it travels marked as untrusted, beside Keiko's facts. */
function summaryTitle(pull: GitHubReviewPull): CatalogJsonObject {
  return pull.title === undefined
    ? {}
    : { title: pull.title.text, authorAssociation: pull.title.authorAssociation, untrusted: true };
}

function summaryData(
  facts: GitHubReviewFacts,
  args: CatalogJsonObject,
  pull: GitHubReviewPull,
  language: GitHubReviewLanguage,
):
  | { readonly data: CatalogJsonObject; readonly pagination: SummaryPagination }
  | { readonly reason: "github-response-unavailable" | "page-out-of-range" } {
  const requested = requestedPage(args.page);
  const evidenceCount = facts.evidence.length;
  const summary: SummaryPaging = {
    facts,
    total: Math.max(facts.areas?.length ?? 0, evidenceCount),
    common: {
      outcome: "succeeded",
      operation: GITHUB_REVIEW_SUMMARY,
      repository: `${pull.repository.owner}/${pull.repository.name}`,
      ...summaryTitle(pull),
      revision: facts.head,
      number: args.number ?? 0,
      summaryUrl: facts.url,
      factCounts: counts(facts),
      factSourcesMissing: sourceGaps(facts),
      evidenceCount,
    },
  };
  let offset = 0;
  for (let page = 1; page === 1 || offset < summary.total; page += 1) {
    const visible = fittingSummaryPage(summary, page, offset, language);
    if (visible === undefined) return { reason: "github-response-unavailable" };
    if (page === requested)
      return {
        data: visible.data,
        pagination: {
          page,
          evidenceOffset: offset,
          pageEvidence: visible.pageEvidence,
          evidenceCount,
        },
      };
    offset += visible.size;
  }
  return { reason: "page-out-of-range" };
}

async function pinnedFacts(
  access: GitHubReviewAccess,
  state: ReturnType<GitHubReviewTurnState["target"]>,
  turn: GitHubReviewTurnState,
  token: string | undefined,
): Promise<Awaited<ReturnType<typeof readGitHubReviewFacts>>> {
  const { args } = access;
  if (token !== undefined) {
    const restored = turn.openPage(access, token, requestedPage(args.page));
    return restored?.facts ?? { reason: "review-page-expired" };
  }
  if (args.risks !== undefined && state?.facts !== undefined) return state.facts;
  if (requestedPage(args.page) > 1 && state !== undefined)
    return state.facts ?? { reason: "github-response-unavailable" };
  return refreshFacts(access, state);
}

async function refreshFacts(
  access: GitHubReviewAccess,
  state: ReturnType<GitHubReviewTurnState["target"]>,
): Promise<Awaited<ReturnType<typeof readGitHubReviewFacts>>> {
  const { binding, pull, read } = access;
  const facts = await readGitHubReviewFacts(read, binding, pull);
  if (state !== undefined && !("reason" in facts)) state.facts = facts;
  return facts;
}

export function effectiveReviewLanguage<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  context: Context,
  language: CatalogJsonValue | undefined,
): GitHubReviewLanguage {
  return options.reviewLanguage?.(context) ?? (language === "de" ? "de" : "en");
}

function refusedPage(
  reason: "github-response-unavailable" | "page-out-of-range",
): ManagedMcpToolResult {
  return reason === "github-response-unavailable"
    ? githubReadRefusal(reason)
    : {
        isError: true,
        data: { outcome: "refused", ...GITHUB_REVIEW_PAGE_REFUSAL, truncated: false },
      };
}

function annotateSummary(
  data: CatalogJsonObject,
  input: CatalogJsonValue | undefined,
  prior: GitHubReviewFacts | undefined,
): { readonly data: CatalogJsonObject; readonly risks?: SummaryRiskCounts } {
  if (!Array.isArray(input)) return { data };
  const links = new Map(prior?.evidence.map((link) => [link.id, link]));
  const verified = verifiedGitHubReviewRisks(links, readGitHubReviewRisks(input));
  const rows = verified.map(({ text, links: sources }) => ({
    text,
    links: sources.map((link) => ({ ...link })),
  }));
  const shown = { ...data, riskStatements: rows, omittedRisks: input.length - rows.length };
  // Keep the full fact page. A risk and its citations are either shown together or counted as omitted.
  const fits = Buffer.byteLength(JSON.stringify(shown)) <= MAX_TEXT_BYTES;
  return {
    data: fits ? shown : { ...data, riskStatements: [], omittedRisks: input.length },
    risks: {
      riskCount: fits ? rows.length : 0,
      omittedRiskCount: fits ? shown.omittedRisks : input.length,
    },
  };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  requested: CatalogJsonObject,
  context: Context,
  turn: GitHubReviewTurnState,
): Promise<ManagedMcpToolResult> {
  const access = await resolveGitHubReviewAccess(
    options,
    GITHUB_REVIEW_SUMMARY,
    requested,
    context,
  );
  if ("reason" in access) return githubReadRefusal(access.reason);
  const state = turn.target(options.reviewSnapshotOwner?.(context), access);
  const token = options.reviewPageReference?.(context);
  const prior = token === undefined ? state?.facts : undefined;
  const facts = await pinnedFacts(access, state, turn, token);
  if ("reason" in facts) return githubReadRefusal(facts.reason);
  const language = effectiveReviewLanguage(options, context, access.args.language);
  const result = summaryData(facts, access.args, access.pull, language);
  if ("reason" in result) return refusedPage(result.reason);
  const annotation = annotateSummary(result.data, access.args.risks, prior);
  const unavailable = sourceGaps(facts);
  options.recordReviewFacts?.(context.correlationId, {
    outcome: unavailable === 0 ? "completed" : "incomplete",
    unavailable,
    language,
    gaps: facts.gaps,
    pagination: result.pagination,
    risks: annotation.risks,
  });
  return summaryWithContinuation(annotation.data, turn, access, facts);
}

function summaryWithContinuation(
  data: CatalogJsonObject,
  turn: GitHubReviewTurnState,
  access: GitHubReviewAccess,
  facts: GitHubReviewFacts,
): ManagedMcpToolResult {
  const page = data.nextPage;
  return typeof page === "number"
    ? { data: { ...data, pageReference: turn.savePage(access, { page, facts }) } }
    : { data };
}

export function createGitHubReviewSummaryTool<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  turn: GitHubReviewTurnState,
): ManagedMcpTool<Context> {
  return {
    ...GITHUB_REVIEW_SUMMARY_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      try {
        const result = await execute(options, args, context, turn);
        if (result.isError === true) {
          const reason = result.data.reason;
          options.recordReviewFacts?.(context.correlationId, {
            outcome: "refused",
            unavailable: 0,
            reason:
              isGitHubReadRefusal(reason) || reason === "page-out-of-range" ? reason : "internal",
          });
        }
        return { ...result, data: { ...result.data, operation: GITHUB_REVIEW_SUMMARY } };
      } catch (error) {
        options.recordReviewFacts?.(context.correlationId, {
          outcome: "refused",
          unavailable: 0,
          reason: "internal",
          error,
        });
        throw error;
      }
    },
  };
}
