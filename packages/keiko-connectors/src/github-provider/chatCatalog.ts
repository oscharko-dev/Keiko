import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
  ManagedMcpToolDeclaration,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { GitHubDeployment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { operationNameKey, resolveNamedOperation } from "../catalogOperationNames.js";
import {
  GITHUB_NOT_SUPPORTED_FIELDS,
  GITHUB_READ_REFUSAL_SCHEMA,
  githubReadRefusal,
} from "./refusals.js";
import { unsupportedGitHubOperation } from "./accountingAnswer.js";
import {
  GITHUB_READ_ANY_PAGE,
  GITHUB_READ_INPUT_FIELDS,
  GITHUB_READ_MAX_ITEMS,
  GITHUB_READ_REPOSITORY,
  GITHUB_READ_RESULT,
  githubPodReadOperations,
  githubWriteOperations,
  type GitHubReadTool,
} from "./registry.js";
import {
  GITHUB_REVIEW_TEMPLATES,
  GITHUB_REVIEW_TEMPLATE_DECLARATION,
  GITHUB_TEMPLATE_NAME_INPUT,
  GITHUB_TEMPLATE_RESULT_FIELDS,
  GITHUB_TEMPLATE_RULES,
} from "./reviewTemplateTool.js";
import {
  GITHUB_REVIEW_LANGUAGE_INPUT,
  GITHUB_REVIEW_SUMMARY,
  GITHUB_REVIEW_SUMMARY_DECLARATION,
  GITHUB_REVIEW_SUMMARY_FIELDS,
  GITHUB_REVIEW_PAGE_REFUSAL,
} from "./reviewSummaryTool.js";
import {
  GITHUB_AUDIT_WINDOW_FILTERS,
  GITHUB_REVIEW_AUDIT,
  GITHUB_REVIEW_AUDIT_DECLARATION,
} from "./reviewAuditTool.js";
import { GITHUB_REVIEW_RISKS_INPUT } from "./reviewBody.js";
import { GITHUB_WRITE } from "./writeDispatcher.js";
import { GITHUB_REVIEW_WORKFLOW } from "./reviewTools.js";

const BASE: readonly GitHubReadTool[] = [
  "github.pull-requests",
  "github.review-queue",
  "github.pull-request",
];
const READ_OPERATIONS = [
  ...githubPodReadOperations(),
  {
    tool: GITHUB_REVIEW_TEMPLATES,
    identity: GITHUB_REVIEW_TEMPLATES,
    declaration: GITHUB_REVIEW_TEMPLATE_DECLARATION,
  },
  {
    tool: GITHUB_REVIEW_SUMMARY,
    identity: GITHUB_REVIEW_SUMMARY,
    declaration: GITHUB_REVIEW_SUMMARY_DECLARATION,
  },
  {
    tool: GITHUB_REVIEW_AUDIT,
    identity: GITHUB_REVIEW_AUDIT,
    declaration: GITHUB_REVIEW_AUDIT_DECLARATION,
  },
];
const OPERATIONS = [...READ_OPERATIONS, ...githubWriteOperations];
/** The host ends `github.read` at its own deadline, so it waits as long as its slowest read may. */
const READ_DEADLINE_MS = Math.max(
  ...READ_OPERATIONS.map(({ declaration }) => declaration.descriptor.bounds.maxDurationMs),
);
const BASE_OPERATIONS = BASE.flatMap((name) =>
  githubPodReadOperations().filter(({ tool }) => tool === name),
);
const AUDIT_RESULT_FIELDS = (GITHUB_REVIEW_AUDIT_DECLARATION.descriptor.resultSchema.properties ??
  {}) as Readonly<Record<string, CatalogJsonObject>>;
const OPERATION = { type: "string", maxLength: 100 } as const;

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[] = [],
): CatalogJsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

/** The longest operation description github_discover lists; every operation's must fit. */
export const GITHUB_DISCOVERY_DESCRIPTION_MAX = 256;

const DISCOVERY_RESULT = object(
  {
    outcome: { type: "string", enum: ["succeeded", "refused"] },
    ...GITHUB_READ_REFUSAL_SCHEMA,
    ...GITHUB_NOT_SUPPORTED_FIELDS,
    operations: {
      type: "array",
      maxItems: 60,
      items: object(
        {
          name: OPERATION,
          description: { type: "string", maxLength: GITHUB_DISCOVERY_DESCRIPTION_MAX },
        },
        ["name", "description"],
      ),
    },
    name: OPERATION,
    parameters: { type: "object", required: [], properties: {}, additionalProperties: true },
    executor: { type: "string", enum: ["github_read", "github_write"] },
    required: { type: "array", maxItems: 12, items: { type: "string", maxLength: 40 } },
    optional: { type: "array", maxItems: 12, items: { type: "string", maxLength: 40 } },
  },
  ["outcome"],
);

function declaration(
  name: string,
  description: string,
  inputSchema: CatalogJsonObject,
  resultSchema: CatalogJsonObject,
  maxDurationMs = 30_000,
): ManagedMcpToolDeclaration {
  return {
    name,
    title: description,
    risk: "read",
    descriptor: createToolDescriptor({
      toolRef: createToolRef(`keiko.${name}`, 1),
      description,
      inputSchema,
      resultSchema,
      effects: ["connector-access"],
      actionMapping: [{ action: name, effects: ["connector-access"] }],
      policyReferences: ["adr-0128"],
      handlerRequirement: { id: name, contractVersion: 1 },
      bounds: {
        maxArgumentBytes: 4096,
        maxResultBytes: 65536,
        maxResultCount: GITHUB_READ_MAX_ITEMS,
        maxDurationMs,
      },
      idempotency: "server-key-required",
      cancellation: "before-effect",
    }),
  };
}

const DISCOVER = declaration(
  "github.discover",
  "Find GitHub reads and writes: issues, pull requests, failed checks, reviews, branches, releases, search, merge.",
  object({}),
  DISCOVERY_RESULT,
);
const DESCRIBE = declaration(
  "github.describe",
  "Show required and optional arguments for one GitHub operation.",
  object({ operation: OPERATION }, ["operation"]),
  DISCOVERY_RESULT,
);
const READ = declaration(
  "github.read",
  "Run one named read returned by github_discover. Supply only the arguments github_describe names.",
  object(
    {
      operation: OPERATION,
      repository: GITHUB_READ_REPOSITORY,
      ...GITHUB_READ_INPUT_FIELDS,
      page: GITHUB_READ_ANY_PAGE,
      // The windowed review audit's filters; `cursor` above already carries its continuation.
      ...GITHUB_AUDIT_WINDOW_FILTERS,
      template: GITHUB_TEMPLATE_NAME_INPUT,
      language: GITHUB_REVIEW_LANGUAGE_INPUT,
      risks: GITHUB_REVIEW_RISKS_INPUT,
    },
    ["operation"],
  ),
  object(
    {
      ...AUDIT_RESULT_FIELDS,
      ...GITHUB_READ_RESULT.properties,
      ...GITHUB_NOT_SUPPORTED_FIELDS,
      ...GITHUB_TEMPLATE_RESULT_FIELDS,
      ...GITHUB_REVIEW_SUMMARY_FIELDS,
      operation: {
        type: "string",
        enum: [
          ...GITHUB_READ_RESULT.properties.operation.enum,
          GITHUB_REVIEW_TEMPLATES,
          GITHUB_REVIEW_SUMMARY,
          GITHUB_REVIEW_AUDIT,
        ],
      },
      reason: {
        type: "string",
        enum: [...GITHUB_READ_REFUSAL_SCHEMA.reason.enum, GITHUB_REVIEW_PAGE_REFUSAL.reason],
      },
      rule: {
        type: "string",
        enum: [
          ...GITHUB_READ_REFUSAL_SCHEMA.rule.enum,
          ...GITHUB_TEMPLATE_RULES,
          GITHUB_REVIEW_PAGE_REFUSAL.rule,
        ],
      },
    },
    GITHUB_READ_RESULT.required,
  ),
  READ_DEADLINE_MS,
);

export function githubChatDeclarations(): readonly ManagedMcpToolDeclaration[] {
  return [
    ...BASE_OPERATIONS.map(({ declaration }) => declaration),
    DISCOVER,
    DESCRIBE,
    READ,
    ...GITHUB_REVIEW_WORKFLOW,
    GITHUB_WRITE,
  ];
}

function discover(): ManagedMcpToolResult {
  return {
    data: {
      outcome: "succeeded",
      operations: OPERATIONS.map(({ tool, declaration: { descriptor } }) => ({
        name: operationNameKey(tool),
        description: descriptor.description,
      })),
    },
  };
}

/** The refusal for a name Keiko does not run: the ledger's "not supported yet" when it knows the route. */
function unlistedOperationRefusal(
  name: unknown,
  deployment: GitHubDeployment | undefined,
): ManagedMcpToolResult {
  const known =
    typeof name === "string"
      ? unsupportedGitHubOperation(name, deployment ?? "github-com")
      : undefined;
  return known === undefined
    ? githubReadRefusal("unknown-operation")
    : githubReadRefusal("operation-not-supported", {
        route: known.route,
        grade: known.grade,
        why: known.why,
      });
}

function describe(name: unknown, deployment: GitHubDeployment | undefined): ManagedMcpToolResult {
  const operation = typeof name === "string" ? resolveNamedOperation(OPERATIONS, name) : undefined;
  if (operation === undefined) return unlistedOperationRefusal(name, deployment);
  const { required, properties } = operation.declaration.descriptor.inputSchema;
  const requiredNames = Array.isArray(required) ? required : [];
  return {
    data: {
      outcome: "succeeded",
      name: operationNameKey(operation.tool),
      executor: operation.declaration.risk === "write" ? "github_write" : "github_read",
      ...(operation.declaration.risk === "write" ? { parameters: properties } : {}),
      required: requiredNames,
      optional: Object.keys(properties ?? {}).filter((key) => !requiredNames.includes(key)),
    },
  };
}

function locateTools<Context extends ManagedMcpInvocationContext>(
  provider: ManagedMcpProvider<Context>,
): ReadonlyMap<string, ManagedMcpTool<Context>> {
  return new Map(provider.tools().map((tool) => [tool.name, tool]));
}

function read<Context extends ManagedMcpInvocationContext>(
  tools: ReadonlyMap<string, ManagedMcpTool<Context>>,
  args: CatalogJsonObject,
  context: Context,
  deployment: GitHubDeployment | undefined,
): Promise<ManagedMcpToolResult> {
  const { operation: name, ...parameters } = args;
  const operation =
    typeof name === "string" ? resolveNamedOperation(READ_OPERATIONS, name) : undefined;
  const tool = operation === undefined ? undefined : tools.get(operation.tool);
  if (tool === undefined) return Promise.resolve(unlistedOperationRefusal(name, deployment));
  return tool.execute(parameters, context);
}

function projectCatalog(
  context: ManagedMcpInvocationContext,
  project: () => ManagedMcpToolResult,
): Promise<ManagedMcpToolResult> {
  context.signal.throwIfAborted();
  return Promise.resolve(
    context.beforeEffect() ? project() : githubReadRefusal("connector-scope-missing"),
  );
}

/** Discover/describe are local reads. The compact dispatcher always uses the exact registry schema. */
export function createGitHubChatProvider<Context extends ManagedMcpInvocationContext>(
  provider: ManagedMcpProvider<Context>,
  options: {
    /** The deployment the invocation's connection runs on; github.com when the host omits it. */
    readonly deployment?: (context: Context) => GitHubDeployment | undefined;
  } = {},
): ManagedMcpProvider<Context> {
  const tools = locateTools(provider);
  const base = BASE_OPERATIONS.flatMap(({ tool }) => {
    const operation = tools.get(tool);
    return operation === undefined ? [] : [operation];
  });
  const curated: readonly ManagedMcpTool<Context>[] = [
    ...base,
    { ...DISCOVER, execute: (_args, context) => projectCatalog(context, discover) },
    {
      ...DESCRIBE,
      execute: (args, context) =>
        projectCatalog(context, () => describe(args.operation, options.deployment?.(context))),
    },
    {
      ...READ,
      execute: (args, context) => read(tools, args, context, options.deployment?.(context)),
    },
    ...[...GITHUB_REVIEW_WORKFLOW, GITHUB_WRITE].flatMap(({ name }) => {
      const tool = tools.get(name);
      return tool === undefined ? [] : [tool];
    }),
  ];
  return { id: provider.id, tools: () => curated };
}
