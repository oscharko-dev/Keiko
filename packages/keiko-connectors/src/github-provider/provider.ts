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
import { GitHubConnectionStorageError } from "../github-connection-custody.js";
import type { GitHubConnectionEndpoints } from "../github-connection-url.js";
import {
  githubResponseFailure,
  type GitHubProbeResponse,
  type GitHubProbeResult,
} from "../github-connection-verification.js";
import { projectGitHubOperation } from "./projections.js";
import {
  githubReadRefusal as refusal,
  isGitHubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import {
  githubPodReadOperations,
  type GitHubReadOperation,
  type GitHubReadTool,
} from "./registry.js";
import { githubOperationRequest, type GitHubOperationRequest } from "./requests.js";
import { resolveGitHubRepository, type GitHubRepositoryScope } from "./repositoryScope.js";

export type GitHubHttpReadResult =
  | Exclude<GitHubProbeResult, GitHubProbeResponse>
  | { readonly kind: "stale-connection" }
  | (GitHubProbeResponse & { readonly more?: boolean; readonly truncated?: boolean });

export interface GitHubReadBinding {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly scope: GitHubRepositoryScope;
  readonly accountId: number;
}

export interface GitHubReadProviderOptions<Context extends ManagedMcpInvocationContext> {
  readonly binding: (context: Context) => GitHubReadBinding | undefined;
  readonly maxTextBytes: (context: Context) => number;
  readonly selectArguments?: (requested: CatalogJsonObject, context: Context) => CatalogJsonObject;
  /** A composing Chat may project an add button only for a link the person supplied. */
  readonly scopeAdd?: (repository: unknown, context: Context) => CatalogJsonObject | undefined;
  readonly request: (
    binding: GitHubReadBinding,
    request: GitHubOperationRequest,
    context: Context,
  ) => Promise<GitHubHttpReadResult>;
  readonly activity: GitHubReadActivity;
}

type GitHubReadFailure =
  GitHubReadRefusal | "aborted" | "internal" | "storage-unavailable" | "transport";

type GitHubRequestEffect = (
  send: () => Promise<GitHubHttpReadResult>,
) => Promise<GitHubHttpReadResult>;

interface GitHubReadFacts {
  readonly hiddenContentCount: number;
  readonly trimmed: boolean;
}

export type GitHubReadObservation = GitHubReadFacts &
  (
    | { readonly outcome: "completed" }
    | { readonly outcome: "refused"; readonly reason: GitHubReadFailure }
  );

export interface GitHubReadActivity {
  readonly recordRead: (
    correlationId: string,
    operation: GitHubReadTool,
    observation: GitHubReadObservation,
  ) => void;
}

export function argumentsFor(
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

function observedRemoteFailure(
  tool: GitHubReadTool,
  response: Exclude<GitHubHttpReadResult, { kind: "stale-connection" }>,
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

function operationResult(
  operation: GitHubReadOperation,
  response: GitHubHttpReadResult,
  options: Parameters<typeof projectGitHubOperation>[2],
): ManagedMcpToolResult {
  if (response.kind === "stale-connection") return refusal("connection-changed");
  const failure = observedRemoteFailure(operation.tool, response);
  if (failure !== undefined) return failure;
  return response.kind === "response"
    ? succeeded(operation, response, options)
    : refusal("github-response-unavailable");
}

function outsideScope<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  requested: unknown,
  context: Context,
): ManagedMcpToolResult {
  const scopeAdd = options.scopeAdd?.(requested, context);
  return refusal("repository-outside-scope", scopeAdd === undefined ? {} : { scopeAdd });
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
): Promise<ManagedMcpToolResult> {
  const verified = argumentsFor(input, operation);
  if (verified === undefined) return refusal("invalid-arguments");
  const args = options.selectArguments?.(verified, context) ?? verified;
  const binding = options.binding(context);
  if (binding === undefined) return refusal("connector-scope-missing");
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return outsideScope(options, args.repository, context);
  const request = githubOperationRequest(operation, repository, args);
  if (request === undefined) return refusal("invalid-arguments");
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return refusal("authorization-changed");
  const response = await requestEffect(() => options.request(binding, request, context));
  return operationResult(operation, response, {
    repository,
    accountId: binding.accountId,
    baseURL: binding.endpoints.webUrl,
    arguments: args,
    maxTextBytes: budget(options.maxTextBytes(context)),
  });
}

function observeResult(result: ManagedMcpToolResult): GitHubReadObservation {
  const { hiddenContentCount, truncated, reason } = result.data;
  const facts = {
    hiddenContentCount: typeof hiddenContentCount === "number" ? hiddenContentCount : 0,
    trimmed: truncated === true,
  };
  return result.isError === true
    ? { ...facts, outcome: "refused", reason: isGitHubReadRefusal(reason) ? reason : "internal" }
    : { ...facts, outcome: "completed" };
}

export async function observeRead<Result extends ManagedMcpToolResult>(
  activity: GitHubReadActivity,
  operation: GitHubReadTool,
  context: ManagedMcpInvocationContext,
  run: (requestEffect: GitHubRequestEffect) => Promise<Result>,
): Promise<Result> {
  let observation: GitHubReadObservation | undefined;
  let thrownReason: GitHubReadFailure = "internal";
  const requestEffect: GitHubRequestEffect = async (send) => {
    try {
      return await send();
    } catch (error) {
      thrownReason = "transport";
      throw error;
    }
  };
  try {
    const result = await run(requestEffect);
    observation = observeResult(result);
    return { ...result, data: { ...result.data, operation } };
  } catch (error) {
    if (error instanceof GitHubConnectionStorageError) thrownReason = "storage-unavailable";
    throw error;
  } finally {
    activity.recordRead(
      context.correlationId,
      operation,
      observation ?? {
        outcome: "refused",
        reason: context.signal.aborted ? "aborted" : thrownReason,
        hiddenContentCount: 0,
        trimmed: false,
      },
    );
  }
}

/** Stable managed declarations without a server or a configured connection at startup. */
export function createGitHubReadProvider<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpProvider<Context> {
  const tools = Object.freeze(
    githubPodReadOperations().map((operation) =>
      Object.freeze({
        ...operation.declaration,
        execute(args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> {
          return observeRead(options.activity, operation.tool, context, (requestEffect) =>
            execute(options, operation, args, context, requestEffect),
          );
        },
      }),
    ),
  );
  return Object.freeze({ id: "github", tools: () => tools });
}
