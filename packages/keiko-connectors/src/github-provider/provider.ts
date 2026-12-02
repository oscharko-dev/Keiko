import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  catalogJsonBytes,
  ToolCatalogError,
  validateToolArguments,
} from "@oscharko-dev/keiko-tool-catalog";
import type { GitHubConnectionEndpoints } from "../github-connection-url.js";
import {
  githubResponseFailure,
  type GitHubProbeResponse,
  type GitHubProbeResult,
} from "../github-connection-verification.js";
import { projectGitHubOperation } from "./projections.js";
import { githubReadOperations, type GitHubReadOperation, type GitHubReadTool } from "./registry.js";
import { githubOperationRequest, type GitHubOperationRequest } from "./requests.js";
import { resolveGitHubRepository, type GitHubRepositoryScope } from "./repositoryScope.js";

export type GitHubHttpReadResult =
  | Exclude<GitHubProbeResult, GitHubProbeResponse>
  | (GitHubProbeResponse & { readonly more?: boolean; readonly truncated?: boolean });

export interface GitHubReadBinding {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly scope: GitHubRepositoryScope;
  readonly accountId: number;
}

export interface GitHubReadProviderOptions<Context extends ManagedMcpInvocationContext> {
  readonly binding: (context: Context) => GitHubReadBinding | undefined;
  readonly maxTextBytes: (context: Context) => number;
  readonly request: (
    binding: GitHubReadBinding,
    request: GitHubOperationRequest,
    context: Context,
  ) => Promise<GitHubHttpReadResult>;
  readonly activity: {
    readonly recordRead: (
      correlationId: string,
      operation: GitHubReadTool,
      outcome: "completed" | "refused",
      hiddenCount: number,
      trimmed: boolean,
    ) => void;
  };
}

function argumentsFor(
  value: CatalogJsonObject,
  operation: GitHubReadOperation,
): CatalogJsonObject | undefined {
  try {
    const captured = validateToolArguments(value, operation.declaration.descriptor);
    if (typeof captured !== "object" || captured === null || Array.isArray(captured))
      return undefined;
    return captured as CatalogJsonObject;
  } catch (error) {
    if (error instanceof ToolCatalogError) return undefined;
    throw error;
  }
}

function refusal(reason: string, facts: CatalogJsonObject = {}): ManagedMcpToolResult {
  return { isError: true, data: { outcome: "refused", reason, ...facts } };
}

function observedRemoteFailure(
  tool: GitHubReadTool,
  response: GitHubHttpReadResult,
): ManagedMcpToolResult | undefined {
  if (
    tool === "github.pull-request-diff" &&
    response.kind === "response" &&
    (response.status === 406 || response.status === 422)
  )
    return refusal("github-diff-unavailable", { nativeRefused: true });
  const failure = githubResponseFailure(response);
  if (failure === undefined) return undefined;
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined)
    return refusal(failure.reason, { resetAt: failure.resetAt });
  if (failure.reason === "secondary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return refusal(failure.reason, { retryAfterSeconds: failure.retryAfterSeconds });
  return refusal(failure.reason);
}

function budget(value: number): number {
  return Number.isSafeInteger(value) ? Math.min(48_000, Math.max(0, value)) : 0;
}

function fitProjection(
  data: CatalogJsonObject,
  items: readonly CatalogJsonObject[],
  maxBytes: number,
): CatalogJsonObject {
  const retained = [];
  let bytes = catalogJsonBytes({ ...data, items: [], truncated: true });
  for (const item of items) {
    bytes += catalogJsonBytes(item) + 1;
    if (bytes > maxBytes) break;
    retained.push(item);
  }
  return {
    ...data,
    items: retained,
    truncated: data.truncated === true || retained.length < items.length,
  };
}

function succeeded(
  operation: GitHubReadOperation,
  response: GitHubProbeResponse & { readonly more?: boolean; readonly truncated?: boolean },
  options: Parameters<typeof projectGitHubOperation>[2],
): ManagedMcpToolResult {
  const projection = projectGitHubOperation(operation.tool, response.body, options);
  if (projection === undefined) {
    return refusal("github-response-unavailable", {
      ...(response.truncated === true ? { truncated: true } : {}),
    });
  }
  const page = typeof options.arguments.page === "number" ? options.arguments.page : 1;
  const hasNext = response.more === true && page < 100;
  const data = {
    outcome: "succeeded",
    repository: `${options.repository.owner}/${options.repository.name}`,
    hiddenContentCount: projection.hiddenContentCount,
    nativeRefused: projection.nativeRefused,
    truncated:
      response.truncated === true ||
      projection.truncated ||
      response.more === true ||
      projection.nextCursor !== undefined,
    ...(hasNext ? { nextPage: page + 1 } : {}),
    ...(projection.nextCursor === undefined ? {} : { nextCursor: projection.nextCursor }),
  };
  return {
    data: fitProjection(
      data,
      projection.items,
      operation.declaration.descriptor.bounds.maxResultBytes,
    ),
  };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  const args = argumentsFor(input, operation);
  if (args === undefined) return refusal("invalid-arguments");
  const binding = options.binding(context);
  if (binding === undefined) return refusal("connector-scope-missing");
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return refusal("repository-outside-scope");
  const request = githubOperationRequest(operation, repository, args);
  if (request === undefined) return refusal("invalid-arguments");
  context.signal.throwIfAborted();
  const response = await options.request(binding, request, context);
  const failure = observedRemoteFailure(operation.tool, response);
  if (failure !== undefined) return failure;
  if (response.kind !== "response") return refusal("github-response-unavailable");
  return succeeded(operation, response, {
    repository,
    accountId: binding.accountId,
    baseURL: binding.endpoints.webUrl,
    arguments: args,
    maxTextBytes: budget(options.maxTextBytes(context)),
  });
}

/** Stable managed declarations without a server or a configured connection at startup. */
export function createGitHubReadProvider<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpProvider<Context> {
  const tools = Object.freeze(
    githubReadOperations().map((operation) =>
      Object.freeze({
        ...operation.declaration,
        async execute(args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> {
          const result = await execute(options, operation, args, context);
          options.activity.recordRead(
            context.correlationId,
            operation.tool,
            result.isError === true ? "refused" : "completed",
            typeof result.data.hiddenContentCount === "number" ? result.data.hiddenContentCount : 0,
            result.data.truncated === true,
          );
          return result;
        },
      }),
    ),
  );
  return Object.freeze({ id: "github", tools: () => tools });
}
