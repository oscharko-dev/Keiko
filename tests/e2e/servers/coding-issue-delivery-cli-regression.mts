// Historical argv assertions for the scripted GitHub CLI. Only the explicit test wrapper loads this file.
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  buildPrBodyReadArgv,
  GIT_PR_IDENTITY_JQ,
} from "../../support/github-cli-regression/pr/_support.js";
import { buildGitJourneyReadArgv } from "../../support/github-cli-regression/test-support/journey-argv.test-support.js";
import {
  buildGitCiReadArgv,
  GIT_CI_READ_KINDS,
} from "../../support/github-cli-regression/test-support/ci-argv.test-support.js";
import type { GitCiReadKind } from "../../../packages/keiko-tools/src/git-ci-read-operation.js";
import { DELIVERY_REPOSITORY } from "../support/coding-issue-delivery.js";
import {
  deliveryJourneyBody,
  deliveryRemoteSha,
  denyDeliveryTransport,
  digest,
  readState,
  recordDraftPullRequest,
  REPOSITORY_DATABASE_ID,
  type DeliveryProviderState,
  type DeliveryTransportInvocation,
} from "./coding-issue-delivery-transport.mjs";

function providerOutput(value: unknown): never {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}
function notFound(): never {
  process.stderr.write("HTTP 404: Not Found\n");
  process.exit(1);
}

function fieldValue(args: readonly string[], key: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "-f" && args[index] !== "-F") continue;
    const pair = args[index + 1] ?? "";
    const separator = pair.indexOf("=");
    if (separator !== -1 && pair.slice(0, separator) === key) return pair.slice(separator + 1);
  }
  return undefined;
}

function sameArgs(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && actual.every((value, index) => value === expected[index])
  );
}

function journeyRequest(
  args: readonly string[],
  state: DeliveryProviderState,
): { readonly issueNumber: number; readonly pr: GitPullRequestIdentity } | undefined {
  const issueNumber = Number(fieldValue(args, "issue"));
  const prNumber = Number(fieldValue(args, "pr"));
  const pr = state.pullRequests.find((candidate) => candidate.number === prNumber);
  if (!Number.isSafeInteger(issueNumber) || pr === undefined) return undefined;
  const expected = buildGitJourneyReadArgv(
    {
      repository: DELIVERY_REPOSITORY,
      prNumber,
      prNodeId: pr.externalId,
      issueNumber,
      issueIdDigest: digest(`I_fixture_${String(issueNumber)}`),
    },
    undefined,
  );
  return sameArgs(args, expected) ? { issueNumber, pr } : undefined;
}

function answerJourneyQueryWhenMatched(
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const journey = journeyRequest(args, state);
  if (journey !== undefined) providerOutput(deliveryJourneyBody(journey.issueNumber, journey.pr));
}

// The bounded, read-only CI-facts reads (`readGitCiFacts`, git-ci-facts.ts) a confirmed draft PR's
// journey refresh performs (`createProductionJourneyCiReader`), as does the handoff lane's
// mark-ready route before its mutation. Only the exact argv the production builder produces for the
// current pull request is recognised, and it is answered as an unprotected base with no required
// checks and a clean merge state; every other shape still takes the strict path below. Unanswered,
// each journey refresh was refused here as a `pull-projection` boundary rejection.
function ciFactsAnswers(pr: GitPullRequestIdentity): Readonly<Record<GitCiReadKind, () => never>> {
  return {
    "pull-request": () =>
      providerOutput({
        identity: pr,
        repositoryId: REPOSITORY_DATABASE_ID,
        mergeable: true,
        mergeState: "clean",
        merged: false,
      }),
    branch: () => providerOutput({ name: pr.baseRef, protected: false, sha: pr.baseSha }),
    "branch-protection": notFound,
    "branch-rules": () => providerOutput([]),
    "check-runs": () => providerOutput({ total: 0, values: [] }),
    "commit-statuses": () => providerOutput([]),
    "workflow-runs": () => providerOutput({ total: 0, values: [] }),
    reviews: () => providerOutput([]),
  };
}

function answerCiFactsReadWhenMatched(
  input: DeliveryTransportInvocation,
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const pr = state.pullRequests.find((candidate) => candidate.headRef === state.headRef);
  if (input.ciFacts !== true || pr === undefined) return;
  const target = {
    ownerAndRepo: DELIVERY_REPOSITORY,
    prExternalId: String(pr.number),
    baseBranchName: pr.baseRef,
    headSha: pr.headSha,
  };
  const kind = GIT_CI_READ_KINDS.find((candidate) =>
    sameArgs(args, buildGitCiReadArgv(candidate, target, 1)),
  );
  if (kind !== undefined) ciFactsAnswers(pr)[kind]();
}

export function runLegacyGitHubCli(
  input: DeliveryTransportInvocation,
  args: readonly string[],
): void {
  const state = readState(input.stateDir);
  answerJourneyQueryWhenMatched(args, state);
  answerCiFactsReadWhenMatched(input, args, state);
  const method = args[args.indexOf("--method") + 1];
  const host = args[args.indexOf("--hostname") + 1];
  const endpoint = args.find((arg) => arg.startsWith("/repos/")) ?? "";
  if (
    args[0] !== "api" ||
    host !== "github.com" ||
    !endpoint.startsWith(`/repos/${DELIVERY_REPOSITORY}/`)
  )
    denyDeliveryTransport(input.stateDir, "gh-target");
  if (method === "POST" && endpoint === `/repos/${DELIVERY_REPOSITORY}/pulls`) {
    createPullRequest(input, args, state);
    return;
  }
  if (method !== "GET") denyDeliveryTransport(input.stateDir, "gh-method");
  if (state.mode === "read-failure") {
    process.stderr.write("HTTP 503: Service Unavailable\n");
    process.exit(1);
  }
  readProvider(input, endpoint, state, args.at(-1) ?? "");
}

function readProvider(
  input: DeliveryTransportInvocation,
  endpoint: string,
  state: DeliveryProviderState,
  projection: string,
): void {
  const prefix = `/repos/${DELIVERY_REPOSITORY}`;
  if (endpoint.startsWith(`${prefix}/git/ref/heads/`)) {
    readBranch(input, endpoint, state, projection);
    return;
  }
  const url = new URL(endpoint, "https://github.com");
  if (url.pathname === `${prefix}/pulls`) {
    if (
      url.searchParams.get("head") !== `fixture:${state.headRef}` ||
      projection !== `[.[] | ${GIT_PR_IDENTITY_JQ}]`
    )
      denyDeliveryTransport(input.stateDir, "pull-list-query");
    providerOutput(state.pullRequests.filter((pr) => pr.headRef === state.headRef));
  }
  const pr = state.pullRequests.find(
    (candidate) => endpoint === `${prefix}/pulls/${String(candidate.number)}`,
  );
  if (pr === undefined) denyDeliveryTransport(input.stateDir, "pull-missing");
  const bodyProjection = buildPrBodyReadArgv({
    ownerAndRepo: DELIVERY_REPOSITORY,
    prExternalId: String(pr.number),
  }).at(-1);
  if (projection === bodyProjection) {
    const body = state.pullRequestBodies[String(pr.number)];
    if (body === undefined) denyDeliveryTransport(input.stateDir, "pull-body-missing");
    providerOutput({ identity: pr, ...body });
  }
  if (projection !== GIT_PR_IDENTITY_JQ) denyDeliveryTransport(input.stateDir, "pull-projection");
  providerOutput(pr);
}

function readBranch(
  input: DeliveryTransportInvocation,
  endpoint: string,
  state: DeliveryProviderState,
  projection: string,
): never {
  const prefix = `/repos/${DELIVERY_REPOSITORY}`;
  const ref = decodeURIComponent(endpoint.slice(`${prefix}/git/ref/heads/`.length));
  if (
    (ref !== "main" && ref !== state.headRef) ||
    projection !== "{ref,sha:.object.sha,type:.object.type}"
  )
    denyDeliveryTransport(input.stateDir, "branch-query");
  const sha = deliveryRemoteSha(input.stateDir, input.realGit, ref);
  if (sha === undefined) notFound();
  providerOutput({ ref: `refs/heads/${ref}`, sha, type: "commit" });
}

function createPullRequest(
  input: DeliveryTransportInvocation,
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const fields = createFields(input, args, state);
  const identity = recordDraftPullRequest(input.stateDir, input.realGit, {
    title: fields.get("title") ?? "",
    body: fields.get("body") ?? "",
  });
  if (identity === undefined) notFound();
  if (state.mode === "create-response-loss") {
    process.stderr.write("HTTP 503: Service Unavailable\n");
    process.exit(1);
  }
  providerOutput(identity);
}

function createFields(
  input: DeliveryTransportInvocation,
  args: readonly string[],
  state: DeliveryProviderState,
): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    if (!new Set(["-f", "-F"]).has(args[i] ?? "")) continue;
    const value = args[i + 1] ?? "";
    const key = value.slice(0, value.indexOf("="));
    if (fields.has(key)) denyDeliveryTransport(input.stateDir, "duplicate-create-field");
    fields.set(key, value.slice(key.length + 1));
  }
  assertCreateFields(input, args, state, fields);
  return fields;
}

function assertCreateFields(
  input: DeliveryTransportInvocation,
  args: readonly string[],
  state: DeliveryProviderState,
  fields: ReadonlyMap<string, string>,
): void {
  const keys = ["head", "base", "draft", "title", "body"];
  if (!keys.every((key) => fields.has(key)))
    denyDeliveryTransport(input.stateDir, "missing-create-field");
  if (
    fields.size !== 5 ||
    fields.get("head") !== state.headRef ||
    fields.get("base") !== "main" ||
    fields.get("draft") !== "true" ||
    args.at(-1) !== GIT_PR_IDENTITY_JQ
  )
    denyDeliveryTransport(input.stateDir, "create-fields");
}
