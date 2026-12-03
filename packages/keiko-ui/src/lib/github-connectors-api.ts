import type {
  GitHubConnectionListResponse,
  GitHubConnectionSaveResponse,
  GitHubConnectionView,
  GitHubTokenRotationResponse,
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

/**
 * Replaces the token of every Pod on a connection in one server-owned step. `key` names the
 * attempt: sending it again, for instance after a lost reply, resumes that attempt and stores no
 * second token.
 */
export function rotateGitHubToken(
  identity: Identity,
  token: string,
  key: string,
): Promise<GitHubTokenRotationResponse> {
  return mutate(`${route(identity)}/rotate`, "POST", {
    generation: identity.generation,
    token,
    key,
  });
}

/**
 * Goes on with the paused token replacement `operation`, named from either of its connections,
 * the old or the new one.
 */
export function resumeGitHubTokenRotation(
  identity: Identity,
  operation: string,
): Promise<GitHubTokenRotationResponse> {
  return mutate(`${route(identity)}/rotation/resume`, "POST", {
    generation: identity.generation,
    operation,
  });
}

/**
 * Ends the paused token replacement `operation` without the Pods it has not moved: they keep
 * their working token. Nothing is asked of GitHub.
 */
export function endGitHubTokenRotation(
  identity: Identity,
  operation: string,
): Promise<GitHubTokenRotationResponse> {
  return mutate(`${route(identity)}/rotation/end`, "POST", {
    generation: identity.generation,
    operation,
  });
}

export function removeGitHubConnection(identity: Identity): Promise<{ readonly ok: true }> {
  return mutate(route(identity), "DELETE", { generation: identity.generation });
}
