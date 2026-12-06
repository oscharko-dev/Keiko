import { execFileSync } from "node:child_process";
import type {
  GitHubHttpReadResult,
  GitHubOperationRequest,
  GitHubReviewWriteRequest,
  GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { UiHandlerDeps } from "../../../packages/keiko-server/src/deps.js";
import type { GitHubConnectionRuntime } from "../../../packages/keiko-server/src/github/wiring.js";
import {
  GIT_CHANGE_CHAT_REPOSITORY,
  readGitChangeChatProviderState,
  writeGitChangeChatProviderState,
  type GitChangeChatProviderState,
} from "../support/git-change-chat-3400-provider.js";
import { bindGitHubDeliveryFixturePod } from "./github-delivery-fixture-pod.mjs";

const REPOSITORY = { id: 3_400, owner: "fixture", name: "git-change-chat-fork" };
const PR_NUMBER = 42;
const PULLS = `/repositories/${String(REPOSITORY.id)}/pulls`;
const PULL = `${PULLS}/${String(PR_NUMBER)}`;
const WEB_URL = "https://github.com";
const POD: GitHubPodView = {
  id: "34003400-1111-4111-8111-111111111111",
  displayName: "Git change Chat fixture",
  connection: { id: "git-change-chat-fixture-connection", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: REPOSITORY.id,
  templateSource: { kind: "repository" },
};

function response(
  status: number,
  body?: unknown,
): Extract<GitHubHttpReadResult, { kind: "response" }> {
  return { kind: "response", status, headers: new Headers(), body };
}

function gitSha(repositoryPath: string, branch: string): string {
  return execFileSync("git", ["rev-parse", "--verify", branch], {
    cwd: repositoryPath,
    encoding: "utf8",
    timeout: 10_000,
  }).trim();
}

function nativePull(state: GitChangeChatProviderState): unknown {
  const repo = { id: REPOSITORY.id, full_name: GIT_CHANGE_CHAT_REPOSITORY };
  return {
    number: PR_NUMBER,
    node_id: "PR_fixture_42",
    html_url: `${WEB_URL}/${GIT_CHANGE_CHAT_REPOSITORY}/pull/${String(PR_NUMBER)}`,
    head: { ref: "feature/x", sha: gitSha(state.repositoryPath, "feature/x"), repo },
    base: { ref: "main", sha: gitSha(state.repositoryPath, "main"), repo },
    state: "open",
    draft: false,
    body: state.body,
    updated_at: state.updatedAt,
  };
}

function matchesOpenPullQuery(query: URLSearchParams): boolean {
  return (
    query.size === 4 &&
    query.get("state") === "open" &&
    query.get("head") === `${REPOSITORY.owner}:feature/x` &&
    query.get("per_page") === "2" &&
    query.get("page") === "1"
  );
}

function read(operation: GitHubOperationRequest): GitHubHttpReadResult {
  if (operation.kind !== "rest" || operation.accept !== "json") return response(403);
  if (operation.path === PULL && operation.query.size === 0)
    return response(200, nativePull(readGitChangeChatProviderState()));
  if (operation.path === PULLS && matchesOpenPullQuery(operation.query))
    return response(200, [nativePull(readGitChangeChatProviderState())]);
  return response(403);
}

function write(operation: GitHubReviewWriteRequest): GitHubReviewWriteResult {
  if (
    operation.kind !== "everyday" ||
    operation.repositoryId !== REPOSITORY.id ||
    operation.tool !== "github.update-pull-request" ||
    Object.keys(operation.args).length !== 2 ||
    operation.args.number !== PR_NUMBER ||
    typeof operation.args.body !== "string"
  )
    return response(403);
  const previous = readGitChangeChatProviderState();
  writeGitChangeChatProviderState({
    ...previous,
    body: operation.args.body,
    updatedAt: "2026-09-06T00:00:01.000Z",
    updates: previous.updates + 1,
  });
  return response(200, { number: PR_NUMBER });
}

function currentConnection(
  connection: GitHubPodView["connection"],
  context: { readonly current: () => boolean; readonly signal: AbortSignal },
): boolean {
  return (
    connection.id === POD.connection.id &&
    connection.generation === POD.connection.generation &&
    context.current() &&
    !context.signal.aborted
  );
}

/** Mount the native provider response behind the real repository and description routes. */
export function bindGitChangeChatFixtureConnector(deps: UiHandlerDeps): void {
  if (deps.githubConnections === undefined) throw new Error("Git change Chat connector missing");
  bindGitHubDeliveryFixturePod(deps, POD, REPOSITORY, WEB_URL);
  const calls: Pick<GitHubConnectionRuntime, "request" | "write"> = {
    request: (connection, operation, context) =>
      Promise.resolve(currentConnection(connection, context) ? read(operation) : response(403)),
    write: (connection, operation, context) =>
      Promise.resolve(currentConnection(connection, context) ? write(operation) : response(403)),
  };
  Object.assign(deps.githubConnections, calls);
}
