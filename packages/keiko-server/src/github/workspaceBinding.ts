import {
  resolveGitHubRepository,
  type GitHubRepository,
  type GitHubRepositoryScope,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import type {
  GitHubConnectionIdentity,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import type { UiHandlerDeps } from "../deps.js";
import type { GitHubPodRuntime } from "./podRuntime.js";
import { classifyWorkspaceRemoteHost, githubWorkspaceRepository } from "./workspaceRemote.js";

type PodReader = Pick<GitHubPodRuntime, "list" | "resolve" | "isCurrent">;

type Deps = Pick<UiHandlerDeps, "serverPrincipal"> & {
  readonly githubPods?: PodReader | undefined;
};

export interface GitHubWorkspaceBinding {
  readonly connection: GitHubConnectionIdentity;
  readonly repository: GitHubRepository;
  readonly repositoryScope: GitHubRepositoryScope;
  readonly endpoints: GitHubConnectionEndpoints;
  readonly current: () => boolean;
}

interface PodTarget {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly repository: GitHubRepository | undefined;
  readonly repositoryScope: GitHubRepositoryScope;
  readonly slug: string | undefined;
}

function podBindingOnRemote(
  pods: PodReader,
  owner: string,
  pod: GitHubPodView,
  remote: string,
  hostname: string,
): PodTarget | undefined {
  if (!pod.connectionCurrent) return undefined;
  const resolved = pods.resolve(owner, pod.id, pod.generation);
  if (resolved === undefined) return undefined;
  const { endpoints, scope } = resolved.binding;
  const endpoint = classifyWorkspaceRemoteHost(endpoints.webUrl);
  if (endpoint.kind !== "host" || endpoint.hostname !== hostname) return undefined;
  const slug = githubWorkspaceRepository(remote, endpoints.webUrl);
  return {
    endpoints,
    slug,
    repositoryScope: scope,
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

type UnboundReason = "no-pod" | "ambiguous" | "not-in-scope" | "url-mismatch";

type WorkspaceRemoteInspection =
  | { readonly kind: "bound"; readonly binding: GitHubWorkspaceBinding }
  | { readonly kind: "unbound"; readonly reason: UnboundReason };

/** Find the one verified credential and immutable repository that match a workspace remote. */
export function inspectGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): WorkspaceRemoteInspection {
  const owner = localConnectorPodOwnerDigest(deps);
  const pods = deps.githubPods;
  const host = classifyWorkspaceRemoteHost(remote);
  if (owner === undefined || pods === undefined || host.kind !== "host")
    return { kind: "unbound", reason: "no-pod" };
  return chooseWorkspaceBinding(deps, pods, owner, remote, host.hostname);
}

function chooseWorkspaceBinding(
  deps: Deps,
  pods: PodReader,
  owner: string,
  remote: string,
  hostname: string,
): WorkspaceRemoteInspection {
  let binding: GitHubWorkspaceBinding | undefined;
  let reason: UnboundReason = "no-pod";
  for (const pod of pods.list(owner)) {
    const target = podBindingOnRemote(pods, owner, pod, remote, hostname);
    if (target === undefined) continue;
    if (target.repository === undefined) {
      if (target.slug !== undefined) reason = "not-in-scope";
      else if (reason === "no-pod") reason = "url-mismatch";
      continue;
    }
    const candidate = {
      connection: pod.connection,
      repository: target.repository,
      repositoryScope: target.repositoryScope,
      endpoints: target.endpoints,
      current: (): boolean =>
        localConnectorPodOwnerDigest(deps) === owner &&
        pods.isCurrent(owner, pod.id, pod.generation),
    };
    if (binding !== undefined && !sameTarget(binding, candidate))
      return { kind: "unbound", reason: "ambiguous" };
    binding ??= candidate;
  }
  return binding === undefined ? { kind: "unbound", reason } : { kind: "bound", binding };
}

export function bindGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): GitHubWorkspaceBinding | undefined {
  const result = inspectGitHubWorkspaceRemote(deps, remote);
  return result.kind === "bound" ? result.binding : undefined;
}
