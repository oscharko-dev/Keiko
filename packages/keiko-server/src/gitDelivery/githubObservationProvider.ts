import type { CommandResult } from "@oscharko-dev/keiko-contracts";
import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  githubDeliveryObservationRequest,
  projectGitHubDeliveryObservation,
  type GitHubRepository,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitDeliveryObservationPort } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryScope,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

function observationRepository(
  operation: GitDeliveryObservationRead,
  { binding }: GitHubDeliveryScope,
): GitHubRepository | undefined {
  const { repository, repositoryScope } = binding;
  if (operation.kind === "workflow-repository")
    return repositoryScope.repositories.find(({ id }) => id === operation.id);
  if (operation.kind === "workflow-revision")
    return repositoryScope.repositories.find(({ id }) => id === operation.repositoryId);
  return repository;
}

function observationResult(
  operation: GitDeliveryObservationRead,
  response: GitHubHttpReadResult,
  started: number,
  repositoryId: number,
): CommandResult {
  const project = (body: unknown): unknown =>
    projectGitHubDeliveryObservation(operation, body, repositoryId);
  if (operation.kind === "failure")
    return gitHubDeliveryCallResult(response, started, project, "diagnostic-text");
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
    const workspaceRepository =
      operation.kind === "workflow-revision" ? operation.workspaceRepository : operation.repository;
    const scope = await acquire(workspaceRepository, signal);
    const connections = deps.githubConnections;
    if (scope === undefined || connections === undefined)
      return gitHubDeliveryCallResult(403, started);
    const repository = observationRepository(operation, scope);
    if (repository === undefined) return gitHubDeliveryCallResult(403, started);
    const request = githubDeliveryObservationRequest(repository, operation);
    if (request === undefined) return gitHubDeliveryCallResult(403, started);
    const response = await connections.request(scope.binding.connection, request, scope.context);
    if (!scope.context.current()) return gitHubDeliveryCallResult(403, started);
    return observationResult(operation, response, started, repository.id);
  };
}
