import type { CommandResult } from "@oscharko-dev/keiko-contracts";
import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  githubDeliveryObservationRequest,
  projectGitHubDeliveryObservation,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitDeliveryObservationPort } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

function observationResult(
  operation: GitDeliveryObservationRead,
  response: GitHubHttpReadResult,
  started: number,
  repositoryId: number,
): CommandResult {
  const project = (body: unknown): unknown =>
    projectGitHubDeliveryObservation(operation, body, repositoryId);
  if (
    operation.kind !== "journey" ||
    response.kind !== "response" ||
    response.status !== 200 ||
    response.truncated === true
  )
    return gitHubDeliveryCallResult(response, started, project);
  const journey = project(response.body);
  return journey === undefined
    ? gitHubDeliveryCallResult(409, started)
    : gitHubDeliveryCallResult(response, started, () => journey);
}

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
    return observationResult(operation, response, started, scope.binding.repository.id);
  };
}
