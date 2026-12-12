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

// A Pod that is no longer current (its connection was replaced or removed, or its generation moved)
// cannot be resolved, so its host is unknown. It still names its repositories, and a remote whose
// owner/name one of them holds is a repository the person did put in a Pod: that Pod is outdated,
// which is a different thing to tell them than "add it to a Pod".
function staleHoldsRemote(pod: GitHubPodView, remote: string, hostname: string): boolean {
  const slug = githubWorkspaceRepository(remote, `https://${hostname}`)?.toLowerCase();
  return (
    slug !== undefined &&
    pod.repositories.some(
      (repository) => `${repository.owner}/${repository.name}`.toLowerCase() === slug,
    )
  );
}

const OUTDATED_POD = "outdated";

function podBindingOnRemote(
  pods: PodReader,
  owner: string,
  pod: GitHubPodView,
  remote: string,
  hostname: string,
): PodTarget | typeof OUTDATED_POD | undefined {
  const resolved = pod.connectionCurrent ? pods.resolve(owner, pod.id, pod.generation) : undefined;
  if (resolved === undefined)
    return staleHoldsRemote(pod, remote, hostname) ? OUTDATED_POD : undefined;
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
  | {
      readonly kind: "unbound";
      readonly reason: UnboundReason;
      /** A Pod holds this repository but is no longer current (reason stays the closed one). */
      readonly outdated?: true;
    };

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

function unmatchedReason(reason: UnboundReason, target: PodTarget): UnboundReason {
  if (target.slug !== undefined) return "not-in-scope";
  return reason === "no-pod" ? "url-mismatch" : reason;
}

function unbound(reason: UnboundReason, outdated: boolean): WorkspaceRemoteInspection {
  return outdated ? { kind: "unbound", reason, outdated: true } : { kind: "unbound", reason };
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
  let outdated = false;
  for (const pod of pods.list(owner)) {
    const target = podBindingOnRemote(pods, owner, pod, remote, hostname);
    outdated ||= target === OUTDATED_POD;
    if (target === undefined || target === OUTDATED_POD) continue;
    if (target.repository === undefined) {
      reason = unmatchedReason(reason, target);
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
  if (binding !== undefined) return { kind: "bound", binding };
  return unbound(reason, outdated);
}

export function bindGitHubWorkspaceRemote(
  deps: Deps,
  remote: string,
): GitHubWorkspaceBinding | undefined {
  const result = inspectGitHubWorkspaceRemote(deps, remote);
  return result.kind === "bound" ? result.binding : undefined;
}
