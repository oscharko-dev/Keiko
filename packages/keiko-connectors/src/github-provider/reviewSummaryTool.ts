import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import {
  readGitHubReviewFacts,
  renderGitHubReviewFacts,
  type GitHubReviewFacts,
} from "./reviewFacts.js";
import { resolveGitHubReviewAccess } from "./reviewPull.js";
import type { GitHubReadProviderOptions } from "./provider.js";
import { GITHUB_READ_REFUSAL_SCHEMA, githubReadRefusal } from "./refusals.js";
import { GITHUB_READ_INPUT_FIELDS, GITHUB_READ_REPOSITORY } from "./registry.js";

export const GITHUB_REVIEW_SUMMARY = "github.review-summary";
export const GITHUB_REVIEW_LANGUAGE_INPUT = { type: "string", enum: ["en", "de"] } as const;
const NUMBER = { type: "integer", minimum: 0 } as const;
const TEXT = { type: "string" } as const;
const DESCRIPTION =
  "Read the current pull request's review facts and evidence links for a plain-language summary.";
const MAX_TEXT_BYTES = 56_000;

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
    passed: NUMBER,
    failed: NUMBER,
    pending: NUMBER,
    skipped: NUMBER,
    unknown: NUMBER,
  },
  ["files", "additions", "deletions"],
);

export const GITHUB_REVIEW_SUMMARY_FIELDS = {
  factBlock: TEXT,
  factCounts: COUNTS,
  number: NUMBER,
  summaryUrl: TEXT,
  summaryPage: NUMBER,
  evidenceCount: NUMBER,
  evidence: { type: "array", items: LINK },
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
      },
      ["number"],
    ),
    resultSchema: object(
      {
        outcome: { type: "string", enum: ["succeeded", "refused"] },
        operation: { type: "string", enum: [GITHUB_REVIEW_SUMMARY] },
        ...GITHUB_READ_REFUSAL_SCHEMA,
        repository: GITHUB_READ_REPOSITORY,
        revision: TEXT,
        ...GITHUB_REVIEW_SUMMARY_FIELDS,
      },
      ["outcome", "operation"],
    ),
    effects: ["connector-access"],
    actionMapping: [{ action: GITHUB_REVIEW_SUMMARY, effects: ["connector-access"] }],
    policyReferences: ["adr-0128"],
    handlerRequirement: { id: GITHUB_REVIEW_SUMMARY, contractVersion: 1 },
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

export interface GitHubReviewFactsObservation {
  readonly outcome: "completed" | "incomplete" | "refused";
  readonly unavailable: number;
}

function sourceGaps(facts: GitHubReviewFacts): number {
  return [facts.areas, facts.checkCounts, facts.threads, facts.decisions].filter(
    (value) => value === null,
  ).length;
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
  };
}

const EVIDENCE_PAGE_SIZE = 50;
const AREA_PAGE_SIZE = 50;

function summaryData(
  facts: GitHubReviewFacts,
  args: CatalogJsonObject,
  repository: string,
): CatalogJsonObject {
  const language = args.language === "de" ? "de" : "en";
  const page =
    typeof args.page === "number" && Number.isSafeInteger(args.page) && args.page > 0
      ? args.page
      : 1;
  const areas = facts.areas?.slice((page - 1) * AREA_PAGE_SIZE, page * AREA_PAGE_SIZE) ?? null;
  const evidence: CatalogJsonValue[] = facts.evidence
    .slice((page - 1) * EVIDENCE_PAGE_SIZE, page * EVIDENCE_PAGE_SIZE)
    .map((link) => ({ ...link }));
  const base = {
    outcome: "succeeded",
    operation: GITHUB_REVIEW_SUMMARY,
    repository,
    revision: facts.head,
    number: args.number ?? 0,
    summaryUrl: facts.url,
    summaryPage: page,
    factBlock: renderGitHubReviewFacts({ ...facts, areas }, language),
    factCounts: counts(facts),
    factSourcesMissing: sourceGaps(facts),
    evidenceCount: facts.evidence.length,
  };
  const truncated =
    (facts.areas?.length ?? 0) > page * AREA_PAGE_SIZE ||
    facts.evidence.length > page * EVIDENCE_PAGE_SIZE;
  if (new TextEncoder().encode(JSON.stringify({ ...base, evidence })).byteLength > MAX_TEXT_BYTES)
    return { ...base, evidence: [], truncated: true };
  return { ...base, evidence, truncated };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  requested: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  const access = await resolveGitHubReviewAccess(
    options,
    GITHUB_REVIEW_SUMMARY,
    requested,
    context,
  );
  if ("reason" in access) return githubReadRefusal(access.reason);
  const facts = await readGitHubReviewFacts(access.read, access.binding, access.pull);
  if ("reason" in facts) return githubReadRefusal(facts.reason);
  const unavailable = sourceGaps(facts);
  options.recordReviewFacts?.(context.correlationId, {
    outcome: unavailable === 0 ? "completed" : "incomplete",
    unavailable,
  });
  const { owner, name } = access.pull.repository;
  return { data: summaryData(facts, access.args, `${owner}/${name}`) };
}

export function createGitHubReviewSummaryTool<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpTool<Context> {
  return {
    ...GITHUB_REVIEW_SUMMARY_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      const result = await execute(options, args, context);
      if (result.isError === true)
        options.recordReviewFacts?.(context.correlationId, { outcome: "refused", unavailable: 0 });
      return { ...result, data: { ...result.data, operation: GITHUB_REVIEW_SUMMARY } };
    },
  };
}
