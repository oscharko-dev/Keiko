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

interface ProbeScope {
  readonly signal?: AbortSignal | undefined;
  readonly current?: (() => boolean) | undefined;
}

type Probe = ((
  path: string,
  params?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<ProbeResponse>) & { readonly scope?: ProbeScope };

export function createGitHubRepositoryProbe(
  runtime: GitHubConnectionRuntime,
  identity: GitHubConnectionIdentity,
  context: ReadContext,
): Probe {
  const probe: Probe = async (path, params, signal) => {
    const response = await runtime.request(
      identity,
      { kind: "rest", accept: "json", path, query: new URLSearchParams(params) },
      signal === undefined
        ? context
        : { ...context, signal: AbortSignal.any([context.signal, signal]) },
    );
    if (response.kind === "stale-connection") return { status: "failed", reason: "target-refused" };
    const failure = githubResponseFailure(response);
    if (failure !== undefined) return failure;
    if (response.kind !== "response" || response.truncated === true) return invalidResponse();
    return { status: "read", body: response.body, more: response.more === true };
  };
  return Object.assign(probe, { scope: { signal: context.signal, current: context.current } });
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

/** Repositories verified at once; the two requests of one repository stay serial. */
export const GITHUB_POD_VERIFICATION_CONCURRENCY = 4;

/**
 * One deadline for the whole verification. The supported maximum is 50 repositories, i.e. 100
 * requests; four at a time with a request taking 10 s on a slow VPN is about 250 s of healthy work.
 * Five minutes therefore never ends healthy work and only cuts a hung or runaway verification
 * (each transport request alone may take 30 s, renewed per request).
 */
export const GITHUB_POD_VERIFICATION_DEADLINE_MS = 300_000;

export interface ProveGitHubRepositoriesOptions {
  readonly concurrency?: number;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

const INTERRUPTED: GitHubConnectionFailure = { status: "failed", reason: "unreachable" };

function guardedProbe(probe: Probe, signal: AbortSignal): Probe {
  const interrupted = (): boolean => signal.aborted || probe.scope?.current?.() === false;
  return (path, params) =>
    interrupted() ? Promise.resolve(INTERRUPTED) : probe(path, params, signal);
}

async function proveOne(
  probe: Probe,
  repository: GitHubRepositoryIdentity,
): Promise<GitHubConnectionFailure | GitHubPodRepository> {
  const slug = githubRepositorySlug(`${repository.owner}/${repository.name}`);
  if (slug === undefined) return { status: "failed", reason: "repository-unavailable" };
  return proveGitHubRepository(probe, slug, repository.id);
}

/**
 * Proves every repository, a bounded number at a time, under one cancellation-aware deadline.
 * Results keep the input order. A failure, an abort of the caller's signal, a context that is no
 * longer current or the deadline stops further requests and yields a failure — never a partial
 * list. On a failure the lowest-index failure wins, as the former serial loop reported.
 */
export async function proveGitHubRepositories(
  probe: Probe,
  repositories: readonly GitHubRepositoryIdentity[],
  options: ProveGitHubRepositoriesOptions = {},
): Promise<GitHubConnectionFailure | readonly GitHubPodRepository[]> {
  const stop = new AbortController();
  const timer = setTimeout(() => {
    stop.abort();
  }, options.deadlineMs ?? GITHUB_POD_VERIFICATION_DEADLINE_MS);
  const caller = options.signal ?? probe.scope?.signal;
  const signal = caller === undefined ? stop.signal : AbortSignal.any([caller, stop.signal]);
  const guarded = guardedProbe(probe, signal);
  const results = new Array<GitHubConnectionFailure | GitHubPodRepository | undefined>(
    repositories.length,
  );
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < repositories.length) {
      const index = next++;
      const repository = repositories[index];
      if (repository === undefined) break;
      const result = await proveOne(guarded, repository);
      results[index] = result;
      if ("status" in result) failed = true;
    }
  };
  try {
    const width = Math.min(
      Math.max(1, options.concurrency ?? GITHUB_POD_VERIFICATION_CONCURRENCY),
      repositories.length,
    );
    await Promise.all(Array.from({ length: width }, worker));
  } finally {
    clearTimeout(timer);
  }
  const proven: GitHubPodRepository[] = [];
  for (const result of results) {
    if (result === undefined) return INTERRUPTED;
    if ("status" in result) return result;
    proven.push(result);
  }
  return proven;
}
