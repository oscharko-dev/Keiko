// #3389 test-only connector operations for journey observation and the draft-to-ready transition.
// The #3387 fixture supplies other reads and writes, including the native per-PR readback.

import { readFileSync } from "node:fs";
import type {
  GitHubHttpReadResult,
  GitHubOperationRequest,
  GitHubReviewWriteRequest,
  GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { DeliveryConnectorOverrides } from "./coding-issue-delivery-connector.mjs";
import {
  REPOSITORY_DATABASE_ID,
  readState as readDeliveryState,
  updateRecords as updateDeliveryRecords,
  type DeliveryProviderState,
} from "./coding-issue-delivery-transport.mjs";
import { writeJsonFileAtomically } from "../support/atomic-json-file.js";
import { DELIVERY_REPOSITORY } from "../support/coding-issue-delivery.js";
import {
  handoffProviderPath,
  readHandoffMode,
  type HandoffFixtureMode,
  type HandoffProviderState,
} from "../support/coding-issue-handoff.js";

const [DELIVERY_OWNER, DELIVERY_NAME] = DELIVERY_REPOSITORY.split("/");

function readHandoffState(stateDir: string): HandoffProviderState {
  return JSON.parse(readFileSync(handoffProviderPath(stateDir), "utf8")) as HandoffProviderState;
}
function writeHandoffState(stateDir: string, state: HandoffProviderState): void {
  writeJsonFileAtomically(handoffProviderPath(stateDir), state);
}
function deny(stateDir: string): GitHubHttpReadResult {
  const state = readHandoffState(stateDir);
  writeHandoffState(stateDir, { ...state, deniedCalls: state.deniedCalls + 1 });
  return { kind: "transport-failure", reason: "target-refused", notDispatched: true };
}

function response(body: unknown): GitHubHttpReadResult {
  return { kind: "response", status: 200, headers: new Headers(), body };
}

function journeyPullRequest(
  mode: HandoffFixtureMode,
  pr: DeliveryProviderState["pullRequests"][number],
): unknown {
  const merged = mode === "merged-open" || mode === "merged-closed";
  const blockedReview = mode === "blocked-review";
  return {
    id: pr.externalId,
    number: pr.number,
    url: pr.url,
    state: merged ? "MERGED" : mode === "closed-unmerged" ? "CLOSED" : "OPEN",
    // #3389 (correction 7): the REAL, mutable per-PR draft flag — not a mode-derived guess — so a
    // journey re-read genuinely observes the pr-mark-ready mutation's effect once it has run.
    isDraft: merged ? false : pr.isDraft,
    baseRefName: pr.baseRef,
    baseRefOid: pr.baseSha,
    headRefName: pr.headRef,
    headRefOid: pr.headSha,
    mergedAt: merged ? "2026-09-05T00:04:00Z" : null,
    mergeCommit: merged ? { oid: "f".repeat(40) } : null,
    reviewDecision: blockedReview ? "CHANGES_REQUESTED" : "REVIEW_REQUIRED",
    repository: { nameWithOwner: DELIVERY_REPOSITORY },
    headRepository: { nameWithOwner: DELIVERY_REPOSITORY },
    reviewThreads: {
      totalCount: blockedReview ? 1 : 0,
      nodes: blockedReview ? [{ id: "PRRT_fixture_1", isResolved: false }] : [],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

function journeyResponse(
  mode: HandoffFixtureMode,
  pr: DeliveryProviderState["pullRequests"][number],
  issueNumber: number,
): unknown {
  const issueClosed = mode === "merged-closed";
  return {
    data: {
      repository: {
        nameWithOwner: DELIVERY_REPOSITORY,
        databaseId: REPOSITORY_DATABASE_ID,
        defaultBranchRef: { name: pr.baseRef },
        issue: {
          id: `I_fixture_${String(issueNumber)}`,
          number: issueNumber,
          state: issueClosed ? "CLOSED" : "OPEN",
          closedAt: issueClosed ? "2026-09-05T00:05:00Z" : null,
          repository: { nameWithOwner: DELIVERY_REPOSITORY },
        },
        pullRequest: journeyPullRequest(mode, pr),
      },
    },
  };
}

function answerJourneyQuery(
  stateDir: string,
  { variables }: Extract<GitHubOperationRequest, { kind: "delivery-journey" }>,
): GitHubHttpReadResult {
  const handoff = readHandoffState(stateDir);
  const delivery = readDeliveryState(stateDir);
  const pr = delivery.pullRequests.find((candidate) => candidate.number === variables.pr);
  const issueNumber = variables.issue;
  if (
    variables.owner !== DELIVERY_OWNER ||
    variables.name !== DELIVERY_NAME ||
    variables.cursor !== undefined ||
    typeof issueNumber !== "number" ||
    !Number.isSafeInteger(issueNumber) ||
    issueNumber < 42 ||
    issueNumber > 51 ||
    pr?.headRef !== delivery.headRef
  ) {
    return deny(stateDir);
  }
  writeHandoffState(stateDir, { ...handoff, reads: handoff.reads + 1 });
  return response(journeyResponse(readHandoffMode(stateDir), pr, issueNumber));
}

// The connector's preceding read and following verification see the same synthetic pull request.
function answerMarkReadyMutation(
  stateDir: string,
  operation: Extract<GitHubReviewWriteRequest, { kind: "everyday" }>,
): GitHubReviewWriteResult {
  const delivery = readDeliveryState(stateDir);
  const pr = delivery.pullRequests.find((candidate) => candidate.number === operation.args.number);
  if (
    operation.repositoryId !== REPOSITORY_DATABASE_ID ||
    pr === undefined ||
    pr.externalId !== operation.nodeId ||
    pr.headRef !== delivery.headRef
  ) {
    return deny(stateDir);
  }
  updateDeliveryRecords(stateDir, (records) => ({
    pullRequests: records.pullRequests.map((candidate) =>
      candidate.number === pr.number ? { ...candidate, isDraft: false } : candidate,
    ),
  }));
  return response({
    data: {
      markPullRequestReadyForReview: { pullRequest: { id: pr.externalId, isDraft: false } },
    },
  });
}

export function handoffConnectorOverrides(stateDir: string): DeliveryConnectorOverrides {
  return {
    read: (operation) =>
      operation.kind === "delivery-journey" ? answerJourneyQuery(stateDir, operation) : undefined,
    write: (operation) =>
      operation.kind === "everyday" && operation.tool === "github.mark-ready"
        ? answerMarkReadyMutation(stateDir, operation)
        : undefined,
  };
}
