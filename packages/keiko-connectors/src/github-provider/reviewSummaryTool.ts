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
  type GitHubReviewFactGaps,
  type GitHubReviewFacts,
} from "./reviewFacts.js";
import { resolveGitHubReviewAccess, type GitHubReviewAccess } from "./reviewPull.js";
import type { GitHubReadProviderOptions } from "./provider.js";
import {
  GITHUB_READ_INCOMPLETE_RULE,
  GITHUB_READ_REFUSAL_SCHEMA,
  githubReadRefusal,
  isGitHubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import { GITHUB_READ_INPUT_FIELDS, GITHUB_READ_REPOSITORY } from "./registry.js";

import type { GitHubReviewTurnState } from "./reviewTurnState.js";

export const GITHUB_REVIEW_SUMMARY = "github.review-summary";
export const GITHUB_REVIEW_LANGUAGE_INPUT = { type: "string", enum: ["en", "de"] } as const;
const NUMBER = { type: "integer", minimum: 0 } as const;
const TEXT = { type: "string" } as const;
const DESCRIPTION =
  "Read the current pull request's review facts and evidence links for a plain-language summary.";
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
  readonly gaps?: GitHubReviewFactGaps;
  readonly reason?: GitHubReadRefusal | "page-out-of-range" | "internal";
  readonly error?: unknown;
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

const PAGE_SIZE = 20;

function requestedPage(value: CatalogJsonValue | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function summaryPage(
  facts: GitHubReviewFacts,
  page: number,
):
  | {
      readonly offset: number;
      readonly evidence: readonly CatalogJsonValue[];
      readonly hasMore: boolean;
      readonly partial: boolean;
    }
  | undefined {
  const offset = (page - 1) * PAGE_SIZE;
  const end = offset + PAGE_SIZE;
  const total = Math.max(facts.areas?.length ?? 0, facts.evidence.length);
  if (page > 1 && offset >= total) return undefined;
  return {
    offset,
    evidence: facts.evidence.slice(offset, end).map((link) => ({ ...link })),
    hasMore: end < total,
    partial: page > 1 || end < total,
  };
}

function summaryData(
  facts: GitHubReviewFacts,
  args: CatalogJsonObject,
  repository: string,
): ManagedMcpToolResult {
  const language = args.language === "de" ? "de" : "en";
  const page = requestedPage(args.page);
  const visible = summaryPage(facts, page);
  if (visible === undefined)
    return {
      isError: true,
      data: { outcome: "refused", ...GITHUB_REVIEW_PAGE_REFUSAL, truncated: false },
    };
  const data = {
    outcome: "succeeded",
    operation: GITHUB_REVIEW_SUMMARY,
    repository,
    revision: facts.head,
    number: args.number ?? 0,
    summaryUrl: facts.url,
    summaryPage: page,
    factBlock: renderGitHubReviewFacts(facts, language, {
      offset: visible.offset,
      size: PAGE_SIZE,
    }),
    factCounts: counts(facts),
    factSourcesMissing: sourceGaps(facts),
    evidenceCount: facts.evidence.length,
    evidence: visible.evidence,
    truncated: visible.partial,
    ...(visible.hasMore ? { nextPage: page + 1 } : {}),
    ...(visible.partial ? { rule: GITHUB_READ_INCOMPLETE_RULE } : {}),
  };
  if (new TextEncoder().encode(JSON.stringify(data)).byteLength <= MAX_TEXT_BYTES) return { data };
  return {
    data: { ...data, evidence: [], truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE },
  };
}

async function pinnedFacts(
  access: GitHubReviewAccess,
  state: ReturnType<GitHubReviewTurnState["target"]>,
  turn: GitHubReviewTurnState,
  token: string | undefined,
): Promise<Awaited<ReturnType<typeof readGitHubReviewFacts>>> {
  const { args, binding, pull, read } = access;
  if (token !== undefined) {
    const restored = turn.openPage(access, token, requestedPage(args.page));
    return restored?.kind === "summary" ? restored.facts : { reason: "review-page-expired" };
  }
  if (requestedPage(args.page) > 1 && state !== undefined)
    return state.facts ?? { reason: "github-response-unavailable" };
  const facts = await readGitHubReviewFacts(read, binding, pull);
  if (state !== undefined && !("reason" in facts)) state.facts = facts;
  return facts;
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
  const facts = await pinnedFacts(access, state, turn, options.reviewPageReference?.(context));
  if ("reason" in facts) return githubReadRefusal(facts.reason);
  const { owner, name } = access.pull.repository;
  const result = summaryData(facts, access.args, `${owner}/${name}`);
  if (result.isError === true) return result;
  const unavailable = sourceGaps(facts);
  options.recordReviewFacts?.(context.correlationId, {
    outcome: unavailable === 0 ? "completed" : "incomplete",
    unavailable,
    gaps: facts.gaps,
  });
  const page = result.data.nextPage;
  if (typeof page !== "number") return result;
  const pageReference = turn.savePage(access, { kind: "summary", page, facts });
  return { data: { ...result.data, pageReference } };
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
