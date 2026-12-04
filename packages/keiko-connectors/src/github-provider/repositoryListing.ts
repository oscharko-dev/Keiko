import type { GitHubRepositoryPageFailure } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubResponseFailure } from "../github-connection-verification.js";
import {
  argumentsFor,
  observeRead,
  type GitHubHttpReadResult,
  type GitHubReadActivity,
} from "./provider.js";
import { GITHUB_READ_REFUSAL_RULES } from "./refusals.js";
import {
  GITHUB_REPOSITORY_PAGE_SIZE,
  githubRepositoryListOperation,
  MAX_GITHUB_REPOSITORY_PAGE,
} from "./registry.js";
import { parseGitHubRepositoryIdentity, type GitHubRepository } from "./repositoryScope.js";
import { githubOperationRequest, type GitHubOperationRequest } from "./requests.js";

type RepositoryListData =
  | (GitHubRepositoryPageFailure & { readonly rule: string })
  | {
      readonly status: "listed";
      readonly repositories: readonly (GitHubRepository & CatalogJsonObject)[];
      readonly nextPage?: number;
    };

type RepositoryListResult = ManagedMcpToolResult & {
  readonly data: RepositoryListData & { readonly operation?: "github.repositories" };
};

interface RepositoryListOptions<Context extends ManagedMcpInvocationContext> {
  readonly request: (
    request: GitHubOperationRequest,
    context: Context,
  ) => Promise<GitHubHttpReadResult>;
  readonly activity: GitHubReadActivity;
}

function repositoryListFailure(failure: GitHubRepositoryPageFailure): RepositoryListResult {
  return { isError: true, data: { ...failure, rule: GITHUB_READ_REFUSAL_RULES[failure.reason] } };
}

function upstreamField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

function projectRepositoryList(response: GitHubHttpReadResult, page: number): RepositoryListResult {
  if (response.kind === "stale-connection")
    return repositoryListFailure({ status: "failed", reason: "connection-changed" });
  const failure = githubResponseFailure(response);
  if (failure !== undefined) return repositoryListFailure(failure);
  if (
    response.kind !== "response" ||
    response.truncated === true ||
    !Array.isArray(response.body) ||
    response.body.length > GITHUB_REPOSITORY_PAGE_SIZE
  )
    return repositoryListFailure({ status: "failed", reason: "not-github-api" });
  const repositories = response.body.flatMap((entry: unknown) => {
    const owner = upstreamField(entry, "owner");
    const repository = parseGitHubRepositoryIdentity(
      upstreamField(entry, "id"),
      upstreamField(owner, "login"),
      upstreamField(entry, "name"),
    );
    return repository === undefined ? [] : [{ ...repository }];
  });
  const next = response.more === true && page < MAX_GITHUB_REPOSITORY_PAGE;
  return { data: { status: "listed", repositories, ...(next ? { nextPage: page + 1 } : {}) } };
}

/** Settings alone can supply authority for this account-wide listing. */
export function createGitHubRepositoryListTool<Context extends ManagedMcpInvocationContext>(
  options: RepositoryListOptions<Context>,
): Omit<ManagedMcpTool<Context>, "execute"> & {
  readonly execute: (args: CatalogJsonObject, context: Context) => Promise<RepositoryListResult>;
} {
  const operation = githubRepositoryListOperation;
  return Object.freeze({
    ...operation.declaration,
    execute(input: CatalogJsonObject, context: Context): Promise<RepositoryListResult> {
      return observeRead(options.activity, operation.tool, context, async (requestEffect) => {
        const args = argumentsFor(input, operation);
        const request =
          args === undefined ? undefined : githubOperationRequest(operation, undefined, args);
        context.signal.throwIfAborted();
        if (request === undefined)
          return repositoryListFailure({ status: "failed", reason: "invalid-arguments" });
        if (!context.beforeEffect())
          return repositoryListFailure({ status: "failed", reason: "authorization-changed" });
        const response = await requestEffect(() => options.request(request, context));
        return projectRepositoryList(response, typeof args?.page === "number" ? args.page : 1);
      });
    },
  });
}
