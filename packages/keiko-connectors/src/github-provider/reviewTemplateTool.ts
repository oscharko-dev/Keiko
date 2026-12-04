import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { normalizeGitHubReviewHeading } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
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
  type GitHubReviewAccess,
} from "./reviewPull.js";
import {
  loadGitHubReviewTemplates,
  MAX_GITHUB_TEMPLATE_PAGES,
  type GitHubReviewTemplateCandidate,
  type GitHubReviewTemplateSelection,
  type GitHubReviewTemplateSnapshot,
} from "./reviewTemplates.js";

export const GITHUB_REVIEW_TEMPLATES = "github.review-templates";
const MAX_RESULT_BYTES = 60_000;
const MAX_OFFERED_TEMPLATES = 80;
const MAX_TEMPLATE_ERRORS = 20;
const STRING = { type: "string" } as const;
export const GITHUB_TEMPLATE_NAME_INPUT = { type: "string", maxLength: 120 } as const;
const NATURAL = { type: "integer", minimum: 0 } as const;
const WITH_NO_TEMPLATE =
  "Tell the person when no applicable template can be used. Continue the review without a template.";
const WITH_PARTIAL_TEMPLATES =
  "This template list is incomplete. Use the next page or read one named template on this page.";
const WITH_PACKED_TEMPLATES =
  "Some templates did not fit in the result. Read the template you need by exact name.";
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
  WITH_PARTIAL_TEMPLATES,
  WITH_PACKED_TEMPLATES,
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
  templateCount: NATURAL,
  nextPage: NATURAL,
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
        page: { ...NATURAL, minimum: 1, maximum: MAX_GITHUB_TEMPLATE_PAGES },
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
  readonly page?: number;
  readonly snapshot?: GitHubReviewTemplateSnapshot;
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
      ...(source.page === undefined ? {} : { page: source.page }),
      ...(source.snapshot === undefined ? {} : { snapshot: source.snapshot }),
      ...(source.personal === undefined ? {} : { personal: source.personal }),
      ...(source.observe === undefined ? {} : { observe: source.observe }),
      ...(organization === undefined ? {} : { organization }),
    },
    pull,
    template,
  );
}

function candidate({ template, source }: GitHubReviewTemplateCandidate): CatalogJsonObject {
  return {
    name: template.name,
    version: template.version,
    language: template.language,
    source: source.kind,
    summarySection: template.summarySection,
    sections: template.sections.map(({ heading, guidance }) => ({ heading, guidance })),
    untrusted: true,
    ...(source.kind === "personal" ? { revision: source.revision } : { commit: source.commit }),
  };
}

function safeResult(
  selection: GitHubReviewTemplateSelection,
  pull: GitHubReviewPull,
  page: number,
): {
  readonly data: CatalogJsonObject;
  readonly offered: readonly GitHubReviewTemplateCandidate[];
} {
  const errors = selection.errors.slice(0, MAX_TEMPLATE_ERRORS).map(({ code, key, line }) => ({
    code,
    ...(key === undefined ? {} : { key: key.slice(0, 128) }),
    ...(line === undefined ? {} : { line }),
  }));
  const base = {
    outcome: "succeeded",
    operation: GITHUB_REVIEW_TEMPLATES,
    number: pull.number,
    repository: `${pull.repository.owner}/${pull.repository.name}`,
    errors,
    unavailable: selection.unavailable,
    templateCount: selection.templates.length,
  } as const;
  const { offered, templates, tooLarge, full } = fittedTemplates(selection.templates, base);
  const truncated = selection.truncated || full || errors.length < selection.errors.length;
  const rule =
    selection.unavailable.length > 0
      ? WITH_UNAVAILABLE_TEMPLATES
      : templateResultRule(selection.truncated, truncated, templates.length);
  return {
    offered,
    data: {
      ...base,
      errors: tooLarge
        ? [
            { code: "limit-exceeded", key: "template", line: 1 },
            ...errors.slice(0, MAX_TEMPLATE_ERRORS - 1),
          ]
        : errors,
      templates,
      truncated,
      ...(selection.truncated ? { nextPage: page + 1 } : {}),
      ...(rule === undefined ? {} : { rule }),
    },
  };
}

function templateResultRule(
  hasNextPage: boolean,
  truncated: boolean,
  visible: number,
): (typeof GITHUB_TEMPLATE_RULES)[number] | undefined {
  if (hasNextPage) return WITH_PARTIAL_TEMPLATES;
  if (truncated) return WITH_PACKED_TEMPLATES;
  return visible === 0 ? WITH_NO_TEMPLATE : undefined;
}

function fittedTemplates(
  candidates: readonly GitHubReviewTemplateCandidate[],
  base: CatalogJsonObject,
): {
  readonly offered: readonly GitHubReviewTemplateCandidate[];
  readonly templates: readonly CatalogJsonObject[];
  readonly tooLarge: boolean;
  readonly full: boolean;
} {
  const encoder = new TextEncoder();
  const allowance = MAX_RESULT_BYTES - encoder.encode(JSON.stringify(base)).byteLength;
  const offered: GitHubReviewTemplateCandidate[] = [];
  const templates: CatalogJsonObject[] = [];
  let bytes = 0;
  let tooLarge = false;
  let full = false;
  for (const available of candidates) {
    const projected = candidate(available);
    const size = encoder.encode(JSON.stringify(projected)).byteLength + 1;
    if (size > allowance) {
      tooLarge = true;
    } else if (bytes + size <= allowance) {
      offered.push(available);
      templates.push(projected);
      bytes += size;
    } else full = true;
  }
  return { offered, templates, tooLarge, full };
}

function templatePageNumber(page: unknown): number {
  return typeof page === "number" &&
    Number.isSafeInteger(page) &&
    page >= 1 &&
    page <= MAX_GITHUB_TEMPLATE_PAGES
    ? page
    : 1;
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  context: Context,
  args: CatalogJsonObject,
  snapshots: TemplateSnapshots,
  offers: GitHubReviewTemplateOffers,
): Promise<ManagedMcpToolResult> {
  const access = await resolveGitHubReviewAccess(options, GITHUB_REVIEW_TEMPLATES, args, context);
  if ("reason" in access) return githubReadRefusal(access.reason);
  const { binding, pull, read } = access;
  const { template, page } = access.args;
  const index = templatePageNumber(page);
  const name = typeof template === "string" ? template : undefined;
  const owner = options.reviewSnapshotOwner?.(context);
  const snapshot = templateSnapshot(snapshots, owner, access, index, name);
  const selection = await reviewTemplatesForPull(
    read,
    binding,
    pull,
    {
      ...options.reviewTemplates?.(context),
      page: index,
      ...(snapshot === undefined ? {} : { snapshot }),
    },
    name,
  );
  const { data, offered } = safeResult(selection, pull, index);
  if (owner !== undefined) rememberOfferedTemplates(offers, owner, access, offered);
  return { data };
}

type TemplateSnapshots = WeakMap<object, Map<string, GitHubReviewTemplateSnapshot>>;
export type GitHubReviewTemplateOffers = WeakMap<
  object,
  Map<string, GitHubReviewTemplateCandidate>
>;

function templateTarget(access: GitHubReviewAccess): string {
  const { binding, pull } = access;
  return JSON.stringify([
    binding.accountId,
    binding.endpoints.restUrl,
    binding.scope.generation,
    pull.repository.id,
    pull.number,
    pull.snapshot.head,
    pull.snapshot.base,
    pull.branch,
    [...pull.labels].sort(),
  ]);
}

function offerKey(target: string, name: string): string {
  return JSON.stringify([target, normalizeGitHubReviewHeading(name)]);
}

function rememberOfferedTemplates(
  offers: GitHubReviewTemplateOffers,
  owner: object,
  access: GitHubReviewAccess,
  templates: readonly GitHubReviewTemplateCandidate[],
): void {
  const current = offers.get(owner) ?? new Map<string, GitHubReviewTemplateCandidate>();
  const target = templateTarget(access);
  for (const available of templates) {
    const key = offerKey(target, available.template.name);
    current.delete(key);
    current.set(key, available);
    const oldest = current.keys().next().value;
    if (current.size > MAX_OFFERED_TEMPLATES && oldest !== undefined) current.delete(oldest);
  }
  offers.set(owner, current);
}

export function offeredGitHubReviewTemplate(
  offers: GitHubReviewTemplateOffers,
  owner: object | undefined,
  access: GitHubReviewAccess,
  name: string,
): GitHubReviewTemplateCandidate | undefined {
  return owner === undefined
    ? undefined
    : offers.get(owner)?.get(offerKey(templateTarget(access), name));
}

function templateSnapshot(
  snapshots: TemplateSnapshots,
  owner: object | undefined,
  access: GitHubReviewAccess,
  page: number,
  name: string | undefined,
): GitHubReviewTemplateSnapshot | undefined {
  if (owner === undefined) return undefined;
  const key = JSON.stringify([templateTarget(access), name]);
  const current = snapshots.get(owner) ?? new Map<string, GitHubReviewTemplateSnapshot>();
  if (page > 1) return current.get(key);
  const snapshot: GitHubReviewTemplateSnapshot = {};
  current.delete(key);
  current.set(key, snapshot);
  const oldest = current.keys().next().value;
  if (current.size > 8 && oldest !== undefined) current.delete(oldest);
  snapshots.set(owner, current);
  return snapshot;
}

export function createGitHubReviewTemplateTool<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  offers: GitHubReviewTemplateOffers,
): ManagedMcpTool<Context> {
  const snapshots: TemplateSnapshots = new WeakMap();
  return {
    ...GITHUB_REVIEW_TEMPLATE_DECLARATION,
    async execute(args, context): Promise<ManagedMcpToolResult> {
      const result = await execute(options, context, args, snapshots, offers);
      return { ...result, data: { ...result.data, operation: GITHUB_REVIEW_TEMPLATES } };
    },
  };
}
