import {
  isGitHubConnectorRepositorySlug,
  MAX_GITHUB_POD_REPOSITORIES,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import type { GitHubConnectionEndpoints } from "../github-connection-url.js";

export interface GitHubRepository {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubRepositoryScope {
  readonly generation: number;
  readonly repositories: readonly GitHubRepository[];
  readonly defaultRepositoryId: number;
}

interface GitHubPullReference {
  readonly repository: string;
  readonly number: number;
}

const PULL_TABS = new Set(["files", "commits", "checks"]);

export function githubRepositorySlug(value: unknown): string | undefined {
  return isGitHubConnectorRepositorySlug(value) ? value.toLowerCase() : undefined;
}

function positiveIdentity(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function parseGitHubRepositoryIdentity(
  id: unknown,
  owner: unknown,
  name: unknown,
): GitHubRepository | undefined {
  if (typeof id !== "number" || !positiveIdentity(id)) return undefined;
  if (typeof owner !== "string" || typeof name !== "string") return undefined;
  const slug = `${owner}/${name}`;
  return isGitHubConnectorRepositorySlug(slug) && redactCredentialShapes(slug) === slug
    ? { id, owner, name }
    : undefined;
}

export function createGitHubRepositoryScope(
  repositories: readonly GitHubRepository[],
  defaultRepositoryId: number,
  generation: number,
): GitHubRepositoryScope {
  if (
    !positiveIdentity(generation) ||
    repositories.length === 0 ||
    repositories.length > MAX_GITHUB_POD_REPOSITORIES
  )
    throw new TypeError("Invalid GitHub repository scope");
  const identities = new Set<number>();
  const slugs = new Set<string>();
  const retained = repositories.map(({ id, owner, name }) => {
    const slug = githubRepositorySlug(`${owner}/${name}`);
    if (!positiveIdentity(id) || slug === undefined || identities.has(id) || slugs.has(slug))
      throw new TypeError("Invalid GitHub repository scope member");
    identities.add(id);
    slugs.add(slug);
    return Object.freeze({ id, owner, name });
  });
  if (!identities.has(defaultRepositoryId))
    throw new TypeError("Missing default GitHub repository");
  return Object.freeze({ generation, repositories: Object.freeze(retained), defaultRepositoryId });
}

/**
 * Why a requested repository did not resolve. A value that is not a GitHub `owner/name` slug is a
 * malformed argument, not a scope question: its refusal must not invite adding a repository.
 */
export function unresolvedGitHubRepositoryReason(
  requested: unknown,
): "invalid-arguments" | "repository-outside-scope" {
  return requested !== undefined && githubRepositorySlug(requested) === undefined
    ? "invalid-arguments"
    : "repository-outside-scope";
}
export function resolveGitHubRepository(
  scope: GitHubRepositoryScope,
  requested: unknown,
): GitHubRepository | undefined {
  if (requested === undefined) {
    return scope.repositories.find(({ id }) => id === scope.defaultRepositoryId);
  }
  const slug = githubRepositorySlug(requested);
  if (slug === undefined) return undefined;
  return scope.repositories.find(({ owner, name }) => `${owner}/${name}`.toLowerCase() === slug);
}

/** github.com also answers on these hosts, which are the same GitHub, not another one. */
const GITHUB_COM_ALIASES: ReadonlySet<string> = new Set([
  "https://www.github.com",
  "https://redirect.github.com",
]);

/**
 * Whether a link is on the bound GitHub's web origin. github.com also answers on www.github.com
 * and on redirect.github.com (the host Dependabot writes), which are the same GitHub.
 */
export function isBoundGitHubWebOrigin(link: URL, root: URL): boolean {
  if (link.origin === root.origin) return true;
  return root.origin === "https://github.com" && GITHUB_COM_ALIASES.has(link.origin);
}

/** User navigation input yields a repository selector and number. The provider never receives a URL. */
export function parseGitHubPullLink(
  value: string,
  endpoints: GitHubConnectionEndpoints,
): GitHubPullReference | undefined {
  if (value.length > 2048 || !URL.canParse(value) || /\s|\\|@/u.test(value)) return undefined;
  const link = new URL(value);
  const root = new URL(endpoints.webUrl);
  const prefix = root.pathname.replace(/\/$/u, "");
  if (!isBoundGitHubWebOrigin(link, root) || !link.pathname.startsWith(`${prefix}/`))
    return undefined;
  return parsePullPath(link.pathname.slice(prefix.length));
}

/**
 * A GitHub-shaped pull request link (`/{owner}/{repo}/pull/{n}`) on another origin than the bound
 * GitHub. Only hosts are returned: the person is told which GitHub the Pod is bound to, and no
 * number of the link is ever resolved against the Pod's repositories.
 */
export function foreignGitHubPullLink(
  value: string,
  endpoints: GitHubConnectionEndpoints,
): { readonly linkHost: string; readonly podHost: string } | undefined {
  if (value.length > 2048 || !URL.canParse(value) || /\s|\\|@/u.test(value)) return undefined;
  const link = new URL(value);
  const root = new URL(endpoints.webUrl);
  if (isBoundGitHubWebOrigin(link, root) || link.protocol !== "https:") return undefined;
  return parsePullPath(link.pathname) === undefined
    ? undefined
    : { linkHost: link.host, podHost: root.host };
}

function parsePullPath(path: string): GitHubPullReference | undefined {
  const [, owner = "", repo = "", segment, id = "", tab, extra] = path.split("/");
  if (extra !== undefined || (tab !== undefined && !PULL_TABS.has(tab))) return undefined;
  const repository = githubRepositorySlug(`${owner}/${repo}`);
  return repository !== undefined && segment === "pull" && /^[1-9]\d{0,14}$/u.test(id)
    ? { repository, number: Number(id) }
    : undefined;
}
