import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import type { GitHubReadBinding, GitHubReadProviderOptions } from "./provider.js";
import { GITHUB_READ_INPUT_FIELDS, GITHUB_READ_REPOSITORY } from "./registry.js";
import { GITHUB_READ_REFUSAL_SCHEMA, githubReadRefusal } from "./refusals.js";
import {
  resolveGitHubReviewAccess,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";
import {
  loadGitHubReviewTemplates,
  type GitHubReviewTemplateCandidate,
  type GitHubReviewTemplateSelection,
} from "./reviewTemplates.js";

import type { GitHubReviewTurnState, GitHubTemplateNotice } from "./reviewTurnState.js";

export const GITHUB_REVIEW_TEMPLATES = "github.review-templates";
const MAX_RESULT_BYTES = 60_000;
const MAX_TEMPLATE_ERRORS = 20;
const STRING = { type: "string" } as const;
export const GITHUB_TEMPLATE_NAME_INPUT = { type: "string", maxLength: 120 } as const;
const NATURAL = { type: "integer", minimum: 0 } as const;
const WITH_NO_TEMPLATE =
  "Continue the review without a template. Keiko explains the reason on the draft.";
const SELECT_NAMED_TEMPLATE = "Read the selected template by exact name for its section guidance.";
const WITH_UNAVAILABLE_TEMPLATES =
  "Keiko could not verify the highest-priority template source. Ask the person to retry or choose to proceed without a template.";

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[],
): CatalogJsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const SECTION = object({ heading: STRING, guidance: STRING }, ["heading", "guidance"]);
const CANDIDATE = object(
  {
    name: STRING,
    version: NATURAL,
    language: { type: "string", enum: ["en", "de"] },
    source: { type: "string", enum: ["repository", "organization-repository", "personal"] },
    commit: STRING,
    revision: NATURAL,
    summarySection: STRING,
    sections: { type: "array", items: SECTION },
    untrusted: { type: "boolean", enum: [true] },
  },
  ["name", "version", "language", "source", "summarySection", "sections", "untrusted"],
);

export const GITHUB_TEMPLATE_RULES = [
  WITH_NO_TEMPLATE,
  SELECT_NAMED_TEMPLATE,
  WITH_UNAVAILABLE_TEMPLATES,
] as const;
export const GITHUB_TEMPLATE_RESULT_FIELDS = {
  number: NATURAL,
  templates: { type: "array", items: CANDIDATE },
  errors: {
    type: "array",
    items: object({ code: STRING, key: STRING, line: NATURAL }, ["code"]),
  },
  unavailable: { type: "array", items: GITHUB_READ_REFUSAL_SCHEMA.reason },
  truncated: { type: "boolean" },
  diagnosticsTruncated: { type: "boolean" },
  templateCount: NATURAL,
} as const;

const GITHUB_TEMPLATE_RESULT = object(
  {
    operation: { type: "string", enum: [GITHUB_REVIEW_TEMPLATES] },
    outcome: { type: "string", enum: ["succeeded", "refused"] },
    ...GITHUB_READ_REFUSAL_SCHEMA,
    rule: {
      type: "string",
      enum: [...GITHUB_READ_REFUSAL_SCHEMA.rule.enum, ...GITHUB_TEMPLATE_RULES],
    },
    repository: GITHUB_READ_REPOSITORY,
    ...GITHUB_TEMPLATE_RESULT_FIELDS,
  },
  ["operation", "outcome"],
);

const DESCRIPTION =
  "Find review templates for the pull request. Optionally select one by its exact name.";
export const GITHUB_REVIEW_TEMPLATE_DECLARATION = {
  name: GITHUB_REVIEW_TEMPLATES,
  title: DESCRIPTION,
  risk: "read",
  descriptor: createToolDescriptor({
    toolRef: createToolRef(`keiko.${GITHUB_REVIEW_TEMPLATES.replaceAll("-", ".")}`, 1),
    description: DESCRIPTION,
    inputSchema: object(
      {
        repository: GITHUB_READ_REPOSITORY,
        number: GITHUB_READ_INPUT_FIELDS.number,
        template: GITHUB_TEMPLATE_NAME_INPUT,
        page: { ...NATURAL, minimum: 1, maximum: 100 },
      },
      ["number"],
    ),
    resultSchema: GITHUB_TEMPLATE_RESULT,
    effects: ["connector-access"],
    actionMapping: [{ action: GITHUB_REVIEW_TEMPLATES, effects: ["connector-access"] }],
    policyReferences: ["adr-0128"],
    handlerRequirement: { id: GITHUB_REVIEW_TEMPLATES, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 512,
      maxResultBytes: 65_536,
      maxResultCount: 1,
      maxDurationMs: 30_000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  }),
} as const;

export interface GitHubTemplateSourceOptions {
  readonly directory?: string;
  readonly organizationRepositoryId?: number;
  readonly personal?: Parameters<typeof loadGitHubReviewTemplates>[0]["personal"];
  readonly observe?: Parameters<typeof loadGitHubReviewTemplates>[0]["observe"];
}

export async function reviewTemplatesForPull(
  read: GitHubReviewRead,
  binding: GitHubReadBinding,
  pull: GitHubReviewPull,
  source: GitHubTemplateSourceOptions,
  template?: string,
): Promise<GitHubReviewTemplateSelection> {
  const organization = binding.scope.repositories.find(
    ({ id }) => id === source.organizationRepositoryId,
  );
  return loadGitHubReviewTemplates(
    {
      request: read,
      ...(source.directory === undefined ? {} : { directory: source.directory }),
      ...(source.personal === undefined ? {} : { personal: source.personal }),
      ...(source.observe === undefined ? {} : { observe: source.observe }),
      ...(organization === undefined ? {} : { organization }),
    },
    pull,
    template,
  );
}

function candidate(
  { template, source }: GitHubReviewTemplateCandidate,
  named: boolean,
): CatalogJsonObject {
  return {
    name: template.name,
    version: template.version,
    language: template.language,
    source: source.kind,
    summarySection: template.summarySection,
    sections: named
      ? template.sections.map(({ heading, guidance }) => ({ heading, guidance }))
      : [],
    untrusted: true,
    ...(source.kind === "personal" ? { revision: source.revision } : { commit: source.commit }),
  };
}

export function templateNotice(
  selection: GitHubReviewTemplateSelection,
): GitHubTemplateNotice | null {
  return selection.errors[0]?.code ?? selection.unavailable[0] ?? null;
}

function templateRule(selection: GitHubReviewTemplateSelection, count: number): string {
  if (selection.unavailable.length > 0) return WITH_UNAVAILABLE_TEMPLATES;
  return count === 0 ? WITH_NO_TEMPLATE : SELECT_NAMED_TEMPLATE;
}

function safeResult(
  selection: GitHubReviewTemplateSelection,
  pull: GitHubReviewPull,
  named: boolean,
): {
  readonly data: CatalogJsonObject;
  readonly offered: readonly GitHubReviewTemplateCandidate[];
  readonly notice: GitHubTemplateNotice | null;
} {
  const errors = selection.errors.slice(0, MAX_TEMPLATE_ERRORS).map(({ code, key, line }) => ({
    code,
    ...(key === undefined ? {} : { key: key.slice(0, 128) }),
    ...(line === undefined ? {} : { line }),
  }));
  const templates = selection.templates.map((entry) => candidate(entry, named));
  const data = {
    outcome: "succeeded",
    operation: GITHUB_REVIEW_TEMPLATES,
    number: pull.number,
    repository: `${pull.repository.owner}/${pull.repository.name}`,
    errors,
    unavailable: selection.unavailable,
    templateCount: templates.length,
    templates,
    truncated: false,
    diagnosticsTruncated: selection.diagnosticsTruncated || errors.length < selection.errors.length,
    rule: templateRule(selection, templates.length),
  } as const;
  if (new TextEncoder().encode(JSON.stringify(data)).byteLength <= MAX_RESULT_BYTES)
    return { data, offered: named ? selection.templates : [], notice: templateNotice(selection) };
  return {
    data: {
      ...data,
      errors: [{ code: "limit-exceeded", key: "template", line: 1 }],
      templates: [],
      templateCount: 0,
      rule: WITH_NO_TEMPLATE,
    },
    offered: [],
    notice: "limit-exceeded",
  };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  context: Context,
  args: CatalogJsonObject,
  turn: GitHubReviewTurnState,
): Promise<ManagedMcpToolResult> {
  const access = await resolveGitHubReviewAccess(options, GITHUB_REVIEW_TEMPLATES, args, context);
  if ("reason" in access) return githubReadRefusal(access.reason);
  const { binding, pull, read } = access;
  const { template, page } = access.args;
  const source = options.reviewTemplates?.(context);
  if (legacyTemplatePage(page, options.reviewPageReference?.(context)))
    return expiredTemplatePage(source);
  const name = typeof template === "string" ? template : undefined;
  const selection = await reviewTemplatesForPull(read, binding, pull, source ?? {}, name);
  const { data, offered, notice } = safeResult(selection, pull, name !== undefined);
  turn.target(options.reviewSnapshotOwner?.(context), access)?.rememberOffers(offered, notice);
  return { data };
}

function legacyTemplatePage(page: unknown, reference: string | undefined): boolean {
  return reference !== undefined || (typeof page === "number" && page > 1);
}

function expiredTemplatePage(
  source: GitHubTemplateSourceOptions | undefined,
): ManagedMcpToolResult {
  source?.observe?.({
    phase: "read",
    source: "none",
    outcome: "refused",
    count: 0,
    reason: "review-page-expired",
  });
  return githubReadRefusal("review-page-expired");
}

export function createGitHubReviewTemplateTool<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  turn: GitHubReviewTurnState,
): ManagedMcpTool<Context> {
  return {
    ...GITHUB_REVIEW_TEMPLATE_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      const result = await execute(options, context, args, turn);
      return { ...result, data: { ...result.data, operation: GITHUB_REVIEW_TEMPLATES } };
    },
  };
}
