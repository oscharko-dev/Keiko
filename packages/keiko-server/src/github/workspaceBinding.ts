import {
  resolveGitHubRepository,
  type GitHubRepository,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type {
  GitHubConnectionIdentity,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import type { UiHandlerDeps } from "../deps.js";
import type { GitHubPodRuntime } from "./podRuntime.js";
import { githubWorkspaceRepository } from "./workspaceRemote.js";

type PodReader = Pick<GitHubPodRuntime, "list" | "resolve" | "isCurrent">;

type Deps = Pick<UiHandlerDeps, "serverPrincipal"> & {
  readonly githubPods?: PodReader | undefined;
};

export interface GitHubWorkspaceBinding {
  readonly connection: GitHubConnectionIdentity;
  readonly repository: GitHubRepository;
  readonly current: () => boolean;
}

function repositoryOnRemote(
  pods: PodReader,
  owner: string,
  pod: GitHubPodView,
  remote: string,
): GitHubRepository | undefined {
  if (!pod.connectionCurrent) return undefined;
  const resolved = pods.resolve(owner, pod.id, pod.generation);
  if (resolved === undefined) return undefined;
  const slug = githubWorkspaceRepository(remote, resolved.binding.endpoints.webUrl);
  return slug === undefined ? undefined : resolveGitHubRepository(resolved.binding.scope, slug);
}

function sameTarget(left: GitHubWorkspaceBinding, right: GitHubWorkspaceBinding): boolean {
  return (
    left.connection.id === right.connection.id &&
    left.connection.generation === right.connection.generation &&
    left.repository.id === right.repository.id
  );
}

/** Find the one verified credential and immutable repository that match a workspace remote. */
export function bindGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): GitHubWorkspaceBinding | undefined {
  const owner = localConnectorPodOwnerDigest(deps);
  const pods = deps.githubPods;
  if (owner === undefined || pods === undefined) return undefined;
  let binding: GitHubWorkspaceBinding | undefined;
  for (const pod of pods.list(owner)) {
    const repository = repositoryOnRemote(pods, owner, pod, remote);
    if (repository === undefined) continue;
    const candidate = {
      connection: pod.connection,
      repository,
      current: (): boolean =>
        localConnectorPodOwnerDigest(deps) === owner &&
        pods.isCurrent(owner, pod.id, pod.generation),
    };
    if (binding !== undefined && !sameTarget(binding, candidate)) return undefined;
    binding ??= candidate;
  }
  return binding;
}
