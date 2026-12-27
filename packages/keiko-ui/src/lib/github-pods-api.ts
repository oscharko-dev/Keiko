import type {
  GitHubConnectionView,
  GitHubPodCreateRequest,
  GitHubPodSaveResponse,
  GitHubPodUpdateRequest,
  GitHubPodView,
  GitHubRepositoryLookupResponse,
  GitHubRepositoryPageResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { bffFetchJson } from "./http";
import { withList } from "./list-answer";

const CONNECTORS = "/api/github-connectors";
const PODS = `${CONNECTORS}/pods`;
export const GITHUB_CONNECTORS_CHANGED_EVENT = "keiko:github-connectors-changed";

export async function listGitHubPods(
  signal?: AbortSignal,
  options?: { readonly repairSession: false },
): Promise<readonly GitHubPodView[]> {
  const { pods } = await bffFetchJson(PODS, signal === undefined ? undefined : { signal }, {
    ...options,
    validator: (_path, value): GitHubPodListAnswer =>
      withList<GitHubPodListAnswer>(value, "pods", "id"),
  });
  return pods;
}

interface GitHubPodListAnswer {
  readonly pods: readonly GitHubPodView[];
}

export function listGitHubRepositories(
  connection: Pick<GitHubConnectionView, "id" | "generation">,
  page: number,
  signal: AbortSignal,
): Promise<GitHubRepositoryPageResponse> {
  const query = new URLSearchParams({
    generation: String(connection.generation),
    page: String(page),
  });
  return bffFetchJson(
    `${CONNECTORS}/connections/${encodeURIComponent(connection.id)}/repositories?${query.toString()}`,
    { signal },
  );
}

/** Proves one repository a person named by `owner/name` with the connection's token. */
export function findGitHubRepository(
  connection: Pick<GitHubConnectionView, "id" | "generation">,
  repository: string,
  signal: AbortSignal,
): Promise<GitHubRepositoryLookupResponse> {
  const query = new URLSearchParams({ generation: String(connection.generation), repository });
  return bffFetchJson(
    `${CONNECTORS}/connections/${encodeURIComponent(connection.id)}/repository?${query.toString()}`,
    { signal },
  );
}

function podRoute(id: string): string {
  return `${PODS}/${encodeURIComponent(id)}`;
}

/** Body-free invalidation hint; subscribers must read the server-owned lists again. */
export function notifyGitHubConnectorsChanged(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT));
}

/**
 * The one way to change a GitHub Pod or connection. Every settled attempt tells the open windows to
 * read again, also one that failed: a lost reply says nothing about what the server stored.
 */
export async function mutateGitHubConnectors<T>(
  route: string,
  method: "POST" | "PATCH" | "DELETE",
  input: object,
): Promise<T> {
  try {
    return await bffFetchJson<T>(
      route,
      { method, body: JSON.stringify(input) },
      { repairSession: false },
    );
  } finally {
    notifyGitHubConnectorsChanged();
  }
}

export function createGitHubPod(input: GitHubPodCreateRequest): Promise<GitHubPodSaveResponse> {
  return mutateGitHubConnectors(PODS, "POST", input);
}

export function updateGitHubPod(
  id: string,
  input: GitHubPodUpdateRequest,
): Promise<GitHubPodSaveResponse> {
  return mutateGitHubConnectors(podRoute(id), "PATCH", input);
}

export function removeGitHubPod(
  pod: Pick<GitHubPodView, "id" | "revision">,
): Promise<{ readonly ok: true }> {
  return mutateGitHubConnectors(podRoute(pod.id), "DELETE", { expectedRevision: pod.revision });
}

export function addGitHubPodRepository(
  pod: Pick<GitHubPodView, "id" | "revision">,
  repository: string,
): Promise<GitHubPodSaveResponse> {
  return mutateGitHubConnectors(`${podRoute(pod.id)}/repositories`, "POST", {
    repository,
    expectedRevision: pod.revision,
  });
}
