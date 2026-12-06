import type { CommandResult } from "@oscharko-dev/keiko-contracts";
import {
  githubDeliveryObservationRequest,
  projectGitHubDeliveryObservation,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitDeliveryObservationPort } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

/** CI, diagnostics and the delivery journey share the checked workspace repository. */
export function createGitHubObservationProvider(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
): GitDeliveryObservationPort {
  const acquire = createGitHubDeliveryScope(deps, options);
  return async (operation, signal): Promise<CommandResult> => {
    const started = performance.now();
    const scope = await acquire(operation.repository, signal);
    const connections = deps.githubConnections;
    if (scope === undefined || connections === undefined)
      return gitHubDeliveryCallResult(403, started);
    const request = githubDeliveryObservationRequest(scope.binding.repository, operation);
    if (request === undefined) return gitHubDeliveryCallResult(403, started);
    const response = await connections.request(scope.binding.connection, request, scope.context);
    if (!scope.context.current()) return gitHubDeliveryCallResult(403, started);
    return gitHubDeliveryCallResult(response, started, (body) =>
      projectGitHubDeliveryObservation(operation, body),
    );
  };
}
