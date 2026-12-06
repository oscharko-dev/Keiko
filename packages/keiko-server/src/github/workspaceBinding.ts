import {
  resolveGitHubRepository,
  type GitHubRepository,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import type {
  GitHubConnectionIdentity,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import type { UiHandlerDeps } from "../deps.js";
import type { GitHubPodRuntime } from "./podRuntime.js";
import { githubRemoteHostname, githubWorkspaceRepository } from "./workspaceRemote.js";

type PodReader = Pick<GitHubPodRuntime, "list" | "resolve" | "isCurrent">;

type Deps = Pick<UiHandlerDeps, "serverPrincipal"> & {
  readonly githubPods?: PodReader | undefined;
};

export interface GitHubWorkspaceBinding {
  readonly connection: GitHubConnectionIdentity;
  readonly repository: GitHubRepository;
  readonly endpoints: GitHubConnectionEndpoints;
  readonly current: () => boolean;
}

function podBindingOnRemote(
  pods: PodReader,
  owner: string,
  pod: GitHubPodView,
  remote: string,
):
  | {
      readonly endpoints: GitHubConnectionEndpoints;
      readonly repository: GitHubRepository | undefined;
    }
  | undefined {
  if (!pod.connectionCurrent) return undefined;
  const resolved = pods.resolve(owner, pod.id, pod.generation);
  if (resolved === undefined) return undefined;
  const { endpoints, scope } = resolved.binding;
  if (githubRemoteHostname(remote) !== new URL(endpoints.webUrl).hostname) return undefined;
  const slug = githubWorkspaceRepository(remote, endpoints.webUrl);
  return {
    endpoints,
    repository: slug === undefined ? undefined : resolveGitHubRepository(scope, slug),
  };
}

function sameTarget(left: GitHubWorkspaceBinding, right: GitHubWorkspaceBinding): boolean {
  return (
    left.connection.id === right.connection.id &&
    left.connection.generation === right.connection.generation &&
    left.repository.id === right.repository.id
  );
}

/** Find the one verified credential and immutable repository that match a workspace remote. */
export function inspectGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): { readonly binding?: GitHubWorkspaceBinding; readonly connectedHost: boolean } {
  const owner = localConnectorPodOwnerDigest(deps);
  const pods = deps.githubPods;
  if (owner === undefined || pods === undefined) return { connectedHost: false };
  let binding: GitHubWorkspaceBinding | undefined;
  let connectedHost = false;
  for (const pod of pods.list(owner)) {
    const target = podBindingOnRemote(pods, owner, pod, remote);
    if (target === undefined) continue;
    connectedHost = true;
    if (target.repository === undefined) continue;
    const candidate = {
      connection: pod.connection,
      repository: target.repository,
      endpoints: target.endpoints,
      current: (): boolean =>
        localConnectorPodOwnerDigest(deps) === owner &&
        pods.isCurrent(owner, pod.id, pod.generation),
    };
    if (binding !== undefined && !sameTarget(binding, candidate)) return { connectedHost };
    binding ??= candidate;
  }
  return binding === undefined ? { connectedHost } : { connectedHost, binding };
}

export function bindGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): GitHubWorkspaceBinding | undefined {
  return inspectGitHubWorkspaceRemote(deps, remote).binding;
}
