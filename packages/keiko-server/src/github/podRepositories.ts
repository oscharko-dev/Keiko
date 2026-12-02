import { githubResponseFailure } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryListTool,
  githubRepositorySlug,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type {
  GitHubConnectionFailure,
  GitHubConnectionIdentity,
  GitHubPodRepository,
  GitHubRepositoryIdentity,
  GitHubRepositoryPageResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { gitHubRepositoryIdentity, podRecord, VERIFIED_GITHUB_POD_PERMISSIONS } from "./podData.js";
import { recordGitHubRead } from "./readActivity.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

export { MAX_GITHUB_REPOSITORY_PAGE } from "@oscharko-dev/keiko-connectors/github-provider";

type ReadContext = Parameters<GitHubConnectionRuntime["request"]>[2];
type ProbeResponse =
  | { readonly status: "read"; readonly body: unknown; readonly more: boolean }
  | GitHubConnectionFailure;

function invalidResponse(): GitHubConnectionFailure {
  return { status: "failed", reason: "not-github-api" };
}

type Probe = (path: string, params?: Record<string, string>) => Promise<ProbeResponse>;

export function createGitHubRepositoryProbe(
  runtime: GitHubConnectionRuntime,
  identity: GitHubConnectionIdentity,
  context: ReadContext,
): Probe {
  return async (path, params) => {
    const response = await runtime.request(
      identity,
      { kind: "rest", accept: "json", path, query: new URLSearchParams(params) },
      context,
    );
    if (response.kind === "stale-connection") return { status: "failed", reason: "target-refused" };
    const failure = githubResponseFailure(response);
    if (failure !== undefined) return failure;
    if (response.kind !== "response" || response.truncated === true) return invalidResponse();
    return { status: "read", body: response.body, more: response.more === true };
  };
}

function repositoryIdentity(value: unknown): GitHubRepositoryIdentity | undefined {
  const repository = podRecord(value);
  return gitHubRepositoryIdentity(
    repository?.id,
    podRecord(repository?.owner)?.login,
    repository?.name,
  );
}

export async function listGitHubRepositoryCandidates(
  runtime: GitHubConnectionRuntime,
  connection: GitHubConnectionIdentity,
  context: ReadContext,
  page: number,
): Promise<GitHubRepositoryPageResponse> {
  const tool = createGitHubRepositoryListTool({
    request: (operation) => runtime.request(connection, operation, context),
    activity: {
      recordRead: (correlationId, operation, observation): void => {
        recordGitHubRead(runtime.activityLog, correlationId, operation, observation);
      },
    },
  });
  const { data } = await tool.execute(
    { page },
    {
      ...context,
      invocationId: context.correlationId,
      beforeEffect: context.current,
    },
  );
  if (data.status === "failed") {
    const { operation: _operation, rule: _rule, ...failure } = data;
    return failure;
  }
  const { operation: _operation, ...listed } = data;
  return listed;
}

export async function proveGitHubRepository(
  probe: Probe,
  slug: string,
  expectedId?: number,
): Promise<GitHubConnectionFailure | GitHubPodRepository> {
  const path = `/repos/${slug}`;
  const metadata = await probe(path);
  if (metadata.status === "failed") return metadata;
  const repository = repositoryIdentity(metadata.body);
  if (repository === undefined) return invalidResponse();
  if (
    githubRepositorySlug(`${repository.owner}/${repository.name}`) !== slug ||
    (expectedId !== undefined && expectedId !== repository.id)
  )
    return { status: "failed", reason: "repository-unavailable" };
  const pulls = await probe(`${path}/pulls`, { per_page: "1", state: "all" });
  if (pulls.status === "failed") return pulls;
  if (!Array.isArray(pulls.body) || pulls.body.length > 1) return invalidResponse();
  return { ...repository, permissions: VERIFIED_GITHUB_POD_PERMISSIONS };
}

export async function proveGitHubRepositories(
  probe: Probe,
  repositories: readonly GitHubRepositoryIdentity[],
): Promise<GitHubConnectionFailure | readonly GitHubPodRepository[]> {
  const proven: GitHubPodRepository[] = [];
  for (const repository of repositories) {
    const slug = githubRepositorySlug(`${repository.owner}/${repository.name}`);
    if (slug === undefined) return { status: "failed", reason: "repository-unavailable" };
    const result = await proveGitHubRepository(probe, slug, repository.id);
    if ("status" in result) return result;
    proven.push(result);
  }
  return proven;
}
