import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubRepository,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { localConnectorPodOwnerDigest } from "../../../packages/keiko-server/src/connector-pod-lifecycle.js";
import type { UiHandlerDeps } from "../../../packages/keiko-server/src/deps.js";
import type { GitHubPodRuntime } from "../../../packages/keiko-server/src/github/podRuntime.js";

/** Qualify the fixture through the mounted Pod owner's normal repository checks. */
export function bindGitHubDeliveryFixturePod(
  deps: UiHandlerDeps,
  pod: GitHubPodView,
  repository: GitHubRepository,
  webUrl: string,
): void {
  const endpoints = githubConnectionEndpoints(webUrl);
  const owner = localConnectorPodOwnerDigest(deps);
  if (deps.githubPods === undefined || owner === undefined || endpoints === undefined)
    throw new Error("Delivery fixture Pod owner missing");
  const isCurrent = (digest: string, id: string, generation: number): boolean =>
    digest === owner && id === pod.id && generation === pod.generation;
  const binding = {
    endpoints,
    scope: createGitHubRepositoryScope([repository], repository.id, pod.generation),
    accountId: 7,
  };
  const calls: Pick<GitHubPodRuntime, "list" | "get" | "resolve" | "isCurrent"> = {
    list: (digest) => (digest === owner ? [pod] : []),
    get: (digest, id) => (isCurrent(digest, id, pod.generation) ? pod : undefined),
    resolve: (digest, id, generation) =>
      isCurrent(digest, id, generation) ? { pod, binding } : undefined,
    isCurrent,
  };
  Object.assign(deps.githubPods, calls);
}
