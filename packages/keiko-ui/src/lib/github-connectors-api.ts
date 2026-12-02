import type {
  GitHubConnectionListResponse,
  GitHubConnectionSaveResponse,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { bffFetchJson } from "./http";

type Identity = Pick<GitHubConnectionView, "id" | "generation">;
const BASE = "/api/github-connectors/connections";

export function listGitHubConnections(signal?: AbortSignal): Promise<GitHubConnectionListResponse> {
  return bffFetchJson(BASE, signal === undefined ? undefined : { signal });
}

function mutate<T>(route: string, method: "POST" | "PATCH" | "DELETE", input: object): Promise<T> {
  return bffFetchJson(route, { method, body: JSON.stringify(input) }, { repairSession: false });
}

function route(identity: Identity): string {
  return `${BASE}/${encodeURIComponent(identity.id)}`;
}

export function saveGitHubConnection(
  baseUrl: string,
  token: string,
  identity?: Identity,
): Promise<GitHubConnectionSaveResponse> {
  if (identity === undefined) return mutate(BASE, "POST", { baseUrl, token });
  return mutate(route(identity), "PATCH", { baseUrl, token, generation: identity.generation });
}

export function verifyGitHubConnection(identity: Identity): Promise<GitHubConnectionSaveResponse> {
  return mutate(`${route(identity)}/verify`, "POST", { generation: identity.generation });
}

export function removeGitHubConnection(identity: Identity): Promise<{ readonly ok: true }> {
  return mutate(route(identity), "DELETE", { generation: identity.generation });
}
