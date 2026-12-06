import {
  type GitHubHttpReadResult,
  type GitHubOperationRequest,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import type { UiHandlerDeps } from "../../../packages/keiko-server/src/deps.js";
import {
  createGitHubPushCredentialChannel,
  type GitHubPushCredentialChannel,
} from "../../../packages/keiko-server/src/github/pushCredentialChannel.js";
import type { GitHubConnectionRuntime } from "../../../packages/keiko-server/src/github/wiring.js";
import { bindGitHubDeliveryFixturePod } from "./github-delivery-fixture-pod.mjs";
import { DELIVERY_REPOSITORY, DELIVERY_URL } from "../support/coding-issue-delivery.js";
import {
  deliveryJourneyBody,
  deliveryRemoteSha,
  readState,
  recordDraftPullRequest,
  REPOSITORY_DATABASE_ID,
  type DeliveryProviderState,
} from "./coding-issue-delivery-transport.mjs";

const REPOSITORY = { id: REPOSITORY_DATABASE_ID, owner: "fixture", name: "issue-delivery" };
const REPO_PATH = `/repositories/${String(REPOSITORY.id)}`;
const WEB_URL = "https://github.com";
const POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Delivery fixture",
  connection: { id: "delivery-fixture-connection", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: REPOSITORY.id,
  templateSource: { kind: "repository" },
};

export interface DeliveryConnectorOverrides {
  readonly read?: (operation: GitHubOperationRequest) => GitHubHttpReadResult | undefined;
  readonly write?: (operation: GitHubReviewWriteRequest) => GitHubReviewWriteResult | undefined;
}

function response(
  status: number,
  body?: unknown,
): Extract<GitHubHttpReadResult, { kind: "response" }> {
  return { kind: "response", status, headers: new Headers(), body };
}

interface Fixture {
  readonly stateDir: string;
  readonly realGit: string;
  readonly defaultCiFacts: boolean;
  readonly overrides?: DeliveryConnectorOverrides | undefined;
}

function nativePull(state: DeliveryProviderState, pr: GitPullRequestIdentity): unknown {
  const repo = { id: REPOSITORY.id, full_name: DELIVERY_REPOSITORY };
  const draft = state.pullRequestBodies[String(pr.number)];
  return {
    number: pr.number,
    node_id: pr.externalId,
    html_url: pr.url,
    base: { ref: pr.baseRef, sha: pr.baseSha, repo },
    head: { ref: pr.headRef, sha: pr.headSha, repo },
    state: pr.state,
    draft: pr.isDraft,
    body: draft?.body,
    updated_at: draft?.updatedAt,
    mergeable: true,
    mergeable_state: "clean",
    merged: false,
  };
}

function readBranch(
  fixture: Fixture,
  path: string,
  state: DeliveryProviderState,
): GitHubHttpReadResult {
  const branch = decodeURIComponent(path.slice("/git/ref/heads/".length));
  if (branch !== "main" && branch !== state.headRef) return response(403);
  const sha = deliveryRemoteSha(fixture.stateDir, fixture.realGit, branch);
  return sha === undefined
    ? response(404)
    : response(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
}

function readPullList(query: URLSearchParams, state: DeliveryProviderState): GitHubHttpReadResult {
  const expected = new URLSearchParams({
    state: "open",
    head: `${REPOSITORY.owner}:${state.headRef}`,
    per_page: "2",
    page: "1",
  });
  if (query.toString() !== expected.toString()) return response(403);
  return response(
    200,
    state.pullRequests
      .filter((pr) => pr.headRef === state.headRef)
      .map((pr) => nativePull(state, pr)),
  );
}

function readCi(
  path: string,
  query: URLSearchParams,
  pr: GitPullRequestIdentity,
): GitHubHttpReadResult {
  const branch = encodeURIComponent(pr.baseRef);
  if (path === `/branches/${branch}`)
    return response(200, { name: pr.baseRef, protected: false, commit: { sha: pr.baseSha } });
  if (path === `/branches/${branch}/protection`) return response(404);
  if (query.get("page") !== "1" || query.get("per_page") !== "100") return response(403);
  if (path === `/commits/${pr.headSha}/check-runs` && query.get("filter") === "all")
    return response(200, { total_count: 0, check_runs: [] });
  if (path === "/actions/runs" && query.get("head_sha") === pr.headSha)
    return response(200, { total_count: 0, workflow_runs: [] });
  const uncounted = [
    `/rules/branches/${branch}`,
    `/commits/${pr.headSha}/statuses`,
    `/pulls/${String(pr.number)}/reviews`,
  ];
  return uncounted.includes(path) ? response(200, []) : response(403);
}

function restRead(
  fixture: Fixture,
  operation: Extract<GitHubOperationRequest, { kind: "rest" }>,
  state: DeliveryProviderState,
): GitHubHttpReadResult {
  if (!operation.path.startsWith(REPO_PATH + "/") || operation.accept !== "json")
    return response(403);
  const path = operation.path.slice(REPO_PATH.length);
  if (path.startsWith("/git/ref/heads/") && operation.query.size === 0)
    return readBranch(fixture, path, state);
  if (path === "/pulls") return readPullList(operation.query, state);
  const pull = state.pullRequests.find((pr) => path === `/pulls/${String(pr.number)}`);
  if (pull !== undefined) return response(200, nativePull(state, pull));
  // The CI suite owns its controlled observation. Its separate journey refresh must not
  // substitute the clean defaults used only by the publish and handoff fixtures.
  if (!fixture.defaultCiFacts) return response(403);
  const current = state.pullRequests.find((pr) => pr.headRef === state.headRef);
  return current === undefined ? response(403) : readCi(path, operation.query, current);
}

function journeyRead(
  operation: Extract<GitHubOperationRequest, { kind: "delivery-journey" }>,
  state: DeliveryProviderState,
): GitHubHttpReadResult {
  const { owner, name, pr: number, issue, cursor } = operation.variables;
  const pr = state.pullRequests.find((candidate) => candidate.number === number);
  if (
    owner !== REPOSITORY.owner ||
    name !== REPOSITORY.name ||
    cursor !== undefined ||
    pr === undefined
  )
    return response(403);
  if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 42 || issue > 52)
    return response(403);
  return response(200, deliveryJourneyBody(issue, pr));
}

function request(fixture: Fixture, operation: GitHubOperationRequest): GitHubHttpReadResult {
  const result = fixture.overrides?.read?.(operation);
  if (result !== undefined) return result;
  const state = readState(fixture.stateDir);
  if (state.mode === "read-failure") return response(503);
  if (operation.kind === "rest") return restRead(fixture, operation, state);
  if (operation.kind === "delivery-journey") return journeyRead(operation, state);
  return response(403);
}

interface DraftFields {
  readonly title: string;
  readonly body: string;
}

function draftFields(
  operation: GitHubReviewWriteRequest,
  headRef: string,
): DraftFields | undefined {
  if (
    operation.kind !== "everyday" ||
    operation.repositoryId !== REPOSITORY.id ||
    operation.tool !== "github.create-pull-request"
  )
    return undefined;
  const { base, head, draft, title, body } = operation.args;
  return Object.keys(operation.args).length === 5 &&
    base === "main" &&
    head === headRef &&
    draft === true &&
    typeof title === "string" &&
    typeof body === "string"
    ? { title, body }
    : undefined;
}

function write(fixture: Fixture, operation: GitHubReviewWriteRequest): GitHubReviewWriteResult {
  const result = fixture.overrides?.write?.(operation);
  if (result !== undefined) return result;
  const state = readState(fixture.stateDir);
  const fields = draftFields(operation, state.headRef);
  if (fields === undefined) return response(403);
  const identity = recordDraftPullRequest(fixture.stateDir, fixture.realGit, fields);
  if (identity === undefined) return response(404);
  if (state.mode === "create-response-loss") return response(503);
  return response(201, nativePull(readState(fixture.stateDir), identity));
}

function connectionMatches(connection: GitHubPodView["connection"]): boolean {
  return connection.id === POD.connection.id && connection.generation === POD.connection.generation;
}

function connectorCalls(
  fixture: Fixture,
): Pick<
  GitHubConnectionRuntime,
  "request" | "write" | "preparePushCredential" | "listNativeSyncWebUrls"
> {
  return {
    request: (connection, operation, context) =>
      Promise.resolve(
        connectionMatches(connection) && context.current() && !context.signal.aborted
          ? request(fixture, operation)
          : response(403),
      ),
    write: (connection, operation, context) =>
      Promise.resolve(
        connectionMatches(connection) && context.current() && !context.signal.aborted
          ? write(fixture, operation)
          : response(403),
      ),
    preparePushCredential: (binding, context): GitHubPushCredentialChannel => {
      if (
        !connectionMatches(binding.connection) ||
        binding.repository.id !== REPOSITORY.id ||
        binding.endpoints.webUrl !== WEB_URL ||
        !context.current()
      )
        throw new Error("Unbound delivery fixture credential");
      return createGitHubPushCredentialChannel({
        destination: new URL(DELIVERY_URL),
        current: context.current,
        resolve: () => "synthetic-delivery-credential",
        record: () => undefined,
      });
    },
    listNativeSyncWebUrls: () => [WEB_URL],
  };
}

/** Keep the composed runtime owners intact and replace only their synthetic provider ports. */
export function createDeliveryFixtureConnector(fixture: Fixture): (deps: UiHandlerDeps) => void {
  return (deps): void => {
    if (deps.githubConnections === undefined) throw new Error("Composed GitHub owners missing");
    Object.assign(deps.githubConnections, connectorCalls(fixture));
    bindGitHubDeliveryFixturePod(deps, POD, REPOSITORY, WEB_URL);
  };
}
