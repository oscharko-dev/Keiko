import type {
  GitHubConnectionView,
  GitHubPodCreateRequest,
  GitHubPodSaveResponse,
  GitHubPodUpdateRequest,
  GitHubPodView,
  GitHubRepositoryPageResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { bffFetchJson } from "./http";

const CONNECTORS = "/api/github-connectors";
const PODS = `${CONNECTORS}/pods`;
export const GITHUB_CONNECTORS_CHANGED_EVENT = "keiko:github-connectors-changed";

export async function listGitHubPods(signal?: AbortSignal): Promise<readonly GitHubPodView[]> {
  const { pods } = await bffFetchJson<{ readonly pods: readonly GitHubPodView[] }>(
    PODS,
    signal === undefined ? undefined : { signal },
  );
  return pods;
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

function podRoute(id: string): string {
  return `${PODS}/${encodeURIComponent(id)}`;
}

function mutate<T>(route: string, method: "POST" | "PATCH" | "DELETE", input: object): Promise<T> {
  return bffFetchJson(route, { method, body: JSON.stringify(input) }, { repairSession: false });
}

export function createGitHubPod(input: GitHubPodCreateRequest): Promise<GitHubPodSaveResponse> {
  return mutate(PODS, "POST", input);
}

export function updateGitHubPod(
  id: string,
  input: GitHubPodUpdateRequest,
): Promise<GitHubPodSaveResponse> {
  return mutate(podRoute(id), "PATCH", input);
}

export function removeGitHubPod(
  pod: Pick<GitHubPodView, "id" | "revision">,
): Promise<{ readonly ok: true }> {
  return mutate(podRoute(pod.id), "DELETE", { expectedRevision: pod.revision });
}

export function addGitHubPodRepository(
  pod: Pick<GitHubPodView, "id" | "revision">,
  repository: string,
): Promise<GitHubPodSaveResponse> {
  return mutate(`${podRoute(pod.id)}/repositories`, "POST", {
    repository,
    expectedRevision: pod.revision,
  });
}

export function notifyGitHubConnectorsChanged(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT));
}
