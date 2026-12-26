import { readFileSync } from "node:fs";
import type { CommandResult } from "@oscharko-dev/keiko-tools";
import {
  readGitCiFacts,
  type GitCiProviderReader,
  type GitCiFactsResult,
} from "../../../packages/keiko-tools/src/git-ci-facts.js";
import type {
  GitCiReadKind,
  GitCiReadTarget,
} from "../../../packages/keiko-tools/src/git-ci-read-operation.js";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { writeJsonFileAtomically } from "../support/atomic-json-file.js";
import {
  ciProviderPath,
  readCiMode,
  type CiFixtureMode,
  type CiProviderState,
} from "../support/coding-issue-ci.js";
import { deliveryProviderState, DELIVERY_REPOSITORY } from "../support/coding-issue-delivery.js";
import type { DeliveryProviderRecords } from "./coding-issue-delivery-transport.mjs";

function response(value: unknown, exitCode = 0, stderr = ""): CommandResult {
  return {
    command: "gh",
    args: [],
    exitCode,
    signal: null,
    stdout: JSON.stringify(value),
    stderr,
    durationMs: 0,
    timedOut: false,
    truncated: false,
  };
}
// The server-owned counters with the spec-owned mode read beside them.
type CiFixtureState = CiProviderState & { readonly mode: CiFixtureMode };
function readState(stateDir: string): CiFixtureState {
  const counters = JSON.parse(readFileSync(ciProviderPath(stateDir), "utf8")) as CiProviderState;
  return { ...counters, mode: readCiMode(stateDir) };
}
function writeCounters(stateDir: string, state: CiProviderState): void {
  writeJsonFileAtomically(ciProviderPath(stateDir), {
    reads: state.reads,
    rejectedTargets: state.rejectedTargets,
  });
}
function checks(pr: GitPullRequestIdentity, state: CiFixtureState): unknown {
  const common = {
    headSha: pr.headSha,
    appId: 7,
    startedAt: "2026-09-05T00:00:00.000Z",
    completedAt: "2026-09-05T00:00:01.000Z",
    suiteId: 20,
    annotationCount: 0,
  };
  return {
    total: 2,
    values: [
      {
        ...common,
        id: 10,
        name: "required-build",
        ...checkOutcome(state.mode),
      },
      { ...common, id: 11, name: "advisory-analysis", status: "completed", conclusion: "failure" },
    ],
  };
}
function checkOutcome(mode: CiFixtureMode): {
  readonly status: string;
  readonly conclusion: string | null;
} {
  if (mode === "pending") return { status: "in_progress", conclusion: null };
  return { status: "completed", conclusion: mode === "failed" ? "failure" : "success" };
}

function values(pr: GitPullRequestIdentity, state: CiFixtureState): Record<GitCiReadKind, unknown> {
  const identity = {
    ...pr,
    ...(state.mode === "wrong-pr" ? { number: pr.number + 1 } : {}),
    ...(state.mode === "wrong-head" ? { headSha: "f".repeat(40) } : {}),
  };
  return {
    "pull-request": {
      identity,
      repositoryId: 41,
      mergeable: true,
      mergeState: "clean",
      merged: false,
    },
    branch: { name: pr.baseRef, protected: true, sha: pr.baseSha },
    "branch-protection": {
      checks: { checks: [{ context: "required-build", app_id: 7 }], contexts: [] },
      reviewCount: 1,
      strict: false,
    },
    "branch-rules": [],
    "check-runs": checks(pr, state),
    "commit-statuses": [],
    "workflow-runs": { total: 0, values: [] },
    reviews: [],
  };
}
function exactTarget(pr: GitPullRequestIdentity, target: GitCiReadTarget): boolean {
  return (
    target.ownerAndRepo === DELIVERY_REPOSITORY &&
    target.prExternalId === String(pr.number) &&
    target.headSha === pr.headSha &&
    target.baseBranchName === pr.baseRef
  );
}
/** Only deterministic upstream JSON is substituted; the production page reader and evaluator run unchanged. */
export function createCiFixtureReader(stateDir: string): GitCiProviderReader {
  return {
    readFacts: async (target): Promise<GitCiFactsResult> => {
      const state = readState(stateDir);
      const provider = JSON.parse(
        readFileSync(deliveryProviderState(stateDir), "utf8"),
      ) as DeliveryProviderRecords;
      const pr = provider.pullRequests.find(
        (candidate) => String(candidate.number) === target.prExternalId,
      );
      if (pr === undefined || !exactTarget(pr, target)) {
        writeCounters(stateDir, { ...state, rejectedTargets: state.rejectedTargets + 1 });
        throw new Error("ci-fixture-target-denied");
      }
      writeCounters(stateDir, { ...state, reads: state.reads + 1 });
      const payloads = values(pr, state);
      return readGitCiFacts({
        target,
        run: (operation): Promise<CommandResult> => {
          if (
            operation.kind !== "ci" ||
            operation.repository !== target.ownerAndRepo ||
            operation.pull !== target.prExternalId ||
            operation.branch !== target.baseBranchName ||
            operation.head !== target.headSha ||
            operation.page !== 1
          )
            return Promise.resolve(response(null, 73, "fixture-target-denied"));
          const kind = operation.view;
          if (kind === "branch-protection" && state.mode === "visibility-unknown")
            return Promise.resolve(response(null, 1, "gh: Not Found (HTTP 404)"));
          return Promise.resolve(response(payloads[kind]));
        },
      });
    },
  };
}
