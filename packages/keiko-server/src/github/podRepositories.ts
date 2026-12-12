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

/** The transport's own timeout for one GitHub request; proving a repository takes two requests. */
const GITHUB_POD_REQUEST_TIMEOUT_MS = 30_000;
const REQUESTS_PER_REPOSITORY = 2;

/**
 * The longest a verification of this size can take while every request still answers within its
 * own transport timeout, plus one request of slack. It is derived from the work, not chosen: a
 * healthy maximum-size Pod on a slow link always finishes inside it, and only a verification that
 * outlives its own requests is ended.
 */
export function gitHubPodVerificationBudgetMs(repositories: number, concurrency: number): number {
  const rounds = Math.ceil(repositories / Math.max(1, concurrency));
  return (rounds * REQUESTS_PER_REPOSITORY + 1) * GITHUB_POD_REQUEST_TIMEOUT_MS;
}

export interface ProveGitHubRepositoriesOptions {
  readonly concurrency?: number;
  /** Replaces the derived budget; for tests. */
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

// What a refusal says about one repository only. Every other refusal is about the token, the
// connection or GitHub's limits, and would be the same for the next repository.
const REPOSITORY_REFUSALS: ReadonlySet<GitHubConnectionFailure["reason"]> = new Set([
  "access-forbidden",
  "ip-allow-list-blocked",
  "missing-permission",
  "repository-unavailable",
  "sso-authorization-required",
]);

/** Whether a refusal ends the whole verification or only decides the repository it was given for. */
type Terminal = (failure: GitHubConnectionFailure) => boolean;
const EVERY_REFUSAL: Terminal = () => true;
const BEYOND_ONE_REPOSITORY: Terminal = ({ reason }) => !REPOSITORY_REFUSALS.has(reason);

const INTERRUPTED: GitHubConnectionFailure = { status: "failed", reason: "unreachable" };

// The shared boundary of every provider request of one verification. A request already in flight
// runs to its own end; no further one starts after an abort, a stale context or a terminal refusal.
function guardedProbe(probe: Probe, signal: AbortSignal, refused: () => boolean): Probe {
  const stopped = (): boolean => refused() || signal.aborted || probe.scope?.current?.() === false;
  return (path, params) => (stopped() ? Promise.resolve(INTERRUPTED) : probe(path, params, signal));
}

async function proveOne(
  probe: Probe,
  repository: GitHubRepositoryIdentity,
): Promise<GitHubConnectionFailure | GitHubPodRepository> {
  const slug = githubRepositorySlug(`${repository.owner}/${repository.name}`);
  if (slug === undefined) return { status: "failed", reason: "repository-unavailable" };
  return proveGitHubRepository(probe, slug, repository.id);
}

type Proof = GitHubConnectionFailure | GitHubPodRepository;

interface Verification {
  readonly results: (Proof | undefined)[];
  next: number;
  /** The refusal that ended the verification; it stops every further provider request. */
  terminal: GitHubConnectionFailure | undefined;
}

// An interruption is not a refusal of this repository; only a real one becomes the reason.
function record(
  state: Verification,
  index: number,
  result: Proof,
  stop: { readonly signal: AbortSignal; readonly terminal: Terminal },
): void {
  state.results[index] = result;
  const ends = "status" in result && stop.terminal(result);
  if (ends && state.terminal === undefined && !stop.signal.aborted) state.terminal = result;
}

function verificationResult(
  state: Verification,
): GitHubConnectionFailure | readonly GitHubPodRepository[] {
  if (state.terminal !== undefined) return state.terminal;
  const proven: GitHubPodRepository[] = [];
  for (const result of state.results) {
    if (result === undefined || "status" in result) return INTERRUPTED;
    proven.push(result);
  }
  return proven;
}

/**
 * Proves every repository, a bounded number at a time, inside the budget its own requests allow.
 * Results keep the input order. The first refusal is terminal: it stops every further provider
 * request and is the reason returned. An abort of the caller's signal, a context that is no longer
 * current or the budget also stop further requests. None of them yields a partial list.
 */
export async function proveGitHubRepositories(
  probe: Probe,
  repositories: readonly GitHubRepositoryIdentity[],
  options: ProveGitHubRepositoriesOptions = {},
): Promise<GitHubConnectionFailure | readonly GitHubPodRepository[]> {
  return verificationResult(await verify(probe, repositories, options, EVERY_REFUSAL));
}

/** What one repository's proof came to: the repository, or the refusal that is about it alone. */
export type GitHubRepositoryProof = GitHubConnectionFailure | GitHubPodRepository;

/**
 * Proves each repository on its own, with the same bounds. A refusal that is about one repository
 * decides that repository and the others are still asked. A refusal about the token, the
 * connection or a rate limit ends the verification and is returned alone: it would repeat for
 * every further repository, and asking on would only spend the limit that was just reached.
 */
export async function proveEachGitHubRepository(
  probe: Probe,
  repositories: readonly GitHubRepositoryIdentity[],
  options: ProveGitHubRepositoriesOptions = {},
): Promise<GitHubConnectionFailure | readonly GitHubRepositoryProof[]> {
  const state = await verify(probe, repositories, options, BEYOND_ONE_REPOSITORY);
  if (state.terminal !== undefined) return state.terminal;
  const proofs: GitHubRepositoryProof[] = [];
  for (const result of state.results) {
    // A repository that was never asked, or whose request was cut off, has no proof of its own.
    if (result === undefined || ("status" in result && BEYOND_ONE_REPOSITORY(result)))
      return INTERRUPTED;
    proofs.push(result);
  }
  return proofs;
}

async function verify(
  probe: Probe,
  repositories: readonly GitHubRepositoryIdentity[],
  options: ProveGitHubRepositoriesOptions,
  terminal: Terminal,
): Promise<Verification> {
  const width = Math.min(
    Math.max(1, options.concurrency ?? GITHUB_POD_VERIFICATION_CONCURRENCY),
    Math.max(1, repositories.length),
  );
  const stop = new AbortController();
  const timer = setTimeout(
    () => {
      stop.abort();
    },
    options.deadlineMs ?? gitHubPodVerificationBudgetMs(repositories.length, width),
  );
  const caller = options.signal ?? probe.scope?.signal;
  const signal = caller === undefined ? stop.signal : AbortSignal.any([caller, stop.signal]);
  const state: Verification = {
    results: new Array<Proof | undefined>(repositories.length),
    next: 0,
    terminal: undefined,
  };
  const guarded = guardedProbe(probe, signal, () => state.terminal !== undefined);
  const work = async (): Promise<void> => {
    const index = state.next;
    const repository = repositories[index];
    if (state.terminal !== undefined || signal.aborted || repository === undefined) return;
    state.next = index + 1;
    record(state, index, await proveOne(guarded, repository), { signal, terminal });
    return work();
  };
  try {
    await Promise.all(Array.from({ length: width }, work));
  } finally {
    clearTimeout(timer);
    // A verification that ended, also by a request that threw, starts nothing further and lets
    // go of what is still in flight.
    stop.abort();
  }
  return state;
}
