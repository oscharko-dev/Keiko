import {
  GitHubConnectionStorageError,
  githubConnectionEndpoints,
} from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubRepositoryOriginDeps } from "./repositoryOrigin.js";

export interface ConnectedGitHubServer {
  readonly githubPods: NonNullable<GitHubRepositoryOriginDeps["githubPods"]>;
  readonly serverPrincipal: NonNullable<GitHubRepositoryOriginDeps["serverPrincipal"]>;
}

/** One verified connection to `webUrl` whose current GitHub Pod holds the named repositories. */
export function connectedGitHubServer(
  webUrl: string,
  slugs: readonly string[],
  options: { readonly current?: boolean } = {},
): ConnectedGitHubServer {
  const endpoints = githubConnectionEndpoints(webUrl);
  if (endpoints === undefined) throw new Error("the fixture needs a connectable address");
  const repositories = slugs.map((slug, index) => {
    const [owner = "", name = ""] = slug.split("/");
    return { id: index + 1, owner, name };
  });
  const generation = 1;
  const pod: GitHubPodView = {
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "Connected server",
    connection: { id: "connected-server", generation },
    connectionCurrent: options.current ?? true,
    revision: 1,
    generation,
    repositories: [],
    defaultRepositoryId: 1,
    templateSource: { kind: "repository" },
  };
  const binding = {
    endpoints,
    scope: createGitHubRepositoryScope(repositories, 1, generation),
    accountId: 7,
  };
  return {
    serverPrincipal: () => "local-principal",
    githubPods: {
      list: () => [pod],
      resolve: () => ({ pod, binding }),
      isCurrent: () => true,
    },
  };
}

/** The same connection while its store cannot be read. */
export function unreadableGitHubServer(webUrl: string): ConnectedGitHubServer {
  const { githubPods, serverPrincipal } = connectedGitHubServer(webUrl, ["acme/app"]);
  const list = (): never => {
    throw new GitHubConnectionStorageError("read", "read-failed", new TypeError("damaged"));
  };
  return { serverPrincipal, githubPods: { ...githubPods, list } };
}
