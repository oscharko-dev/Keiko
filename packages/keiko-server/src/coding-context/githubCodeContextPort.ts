import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogFieldContract,
  type ActivityLogOperationRegistration,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { errorKindOf, causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { GitHubCodeContextReadContext } from "./githubCodeContextConnector.js";

type GitHubReadOperationHeader = Pick<
  ActivityLogOperationRegistration,
  "contractKind" | "schemaVersion"
>;
type GitHubReadOperationOwnership = Pick<ActivityLogOperationRegistration, "category" | "owner">;

const GITHUB_READ_OPERATION_HEADER = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
} as const satisfies GitHubReadOperationHeader;
const GITHUB_READ_OPERATION_OWNERSHIP = {
  category: "process",
  owner: "keiko-server",
} as const satisfies GitHubReadOperationOwnership;

const GITHUB_READ_SUCCESS_OUTCOMES = ["succeeded", "cancelled"] as const;
const GITHUB_READ_GH_OUTCOMES = [
  "gh-denied",
  "gh-failed",
  "gh-transient-failure",
  "gh-output-truncated",
  "gh-invalid-json",
] as const;
const GITHUB_READ_CONNECTOR_OUTCOMES = [
  "connector-denied",
  "connector-unavailable",
  "connector-transient-failure",
  "connector-output-truncated",
  "connector-invalid-json",
] as const;
const GITHUB_READ_OUTCOME_VALUES = [
  ...GITHUB_READ_SUCCESS_OUTCOMES,
  ...GITHUB_READ_GH_OUTCOMES,
  ...GITHUB_READ_CONNECTOR_OUTCOMES,
  "failed",
] as const;

const GITHUB_READ_FRAMES_FIELD_CONTRACT = {
  type: "string-array",
  dataClass: "safe-platform-class",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const satisfies ActivityLogFieldContract;
const GITHUB_READ_CAUSE_CHAIN_FIELD_CONTRACT = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const satisfies ActivityLogFieldContract;

const GITHUB_CONTEXT_READ_OPERATION = defineActivityLogOperation({
  ...GITHUB_READ_OPERATION_HEADER,
  op: "coding-context.github.read",
  ...GITHUB_READ_OPERATION_OWNERSHIP,
  emitter: "coding-context/githubCodeContextPort.recordRead",
  fields: {
    byteCount: { type: "integer", dataClass: "count", required: true },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: GITHUB_READ_OUTCOME_VALUES,
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: GITHUB_READ_FRAMES_FIELD_CONTRACT,
    causeChain: GITHUB_READ_CAUSE_CHAIN_FIELD_CONTRACT,
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-code-context-read"],
  proofIds: ["coding-context.github.read.line"],
  releaseImpact: "patch",
});

export type GitHubCodeContextPortErrorCode =
  (typeof GITHUB_READ_GH_OUTCOMES)[number] | (typeof GITHUB_READ_CONNECTOR_OUTCOMES)[number];

export class GitHubCodeContextPortError extends Error {
  readonly code: GitHubCodeContextPortErrorCode;

  constructor(code: GitHubCodeContextPortErrorCode, cause?: unknown) {
    super(`github code context port: ${code}`, { cause });
    this.code = code;
  }
}

export function recordRead(
  log: ServerLogSink,
  context: GitHubCodeContextReadContext,
  error: unknown,
  byteCount = 0,
): void {
  const failureKind = error === undefined ? undefined : errorKindOf(error);
  log.write(
    activityLogEvent(
      GITHUB_CONTEXT_READ_OPERATION,
      {
        correlationId: context.correlationId ?? UNKNOWN_CORRELATION_ID,
        ...(failureKind === undefined
          ? {}
          : { level: "warn", errorKind: closedReadErrorKind(context, error) }),
      },
      {
        byteCount,
        outcome: readOutcome(context, error),
        ...(failureKind === undefined
          ? {}
          : {
              failureKind,
              frames: keikoStackFrames(error),
              causeChain: causeChain(error),
            }),
      },
    ),
  );
}

type GitHubContextReadOutcome =
  "succeeded" | "cancelled" | GitHubCodeContextPortErrorCode | "failed";

const GITHUB_READ_ERROR_KINDS = {
  "connector-denied": "authority-denied",
  "connector-unavailable": "unavailable",
  "connector-transient-failure": "unavailable",
  "connector-output-truncated": "read-failed",
  "connector-invalid-json": "validation-failed",
  "gh-denied": "authority-denied",
  "gh-failed": "read-failed",
  "gh-transient-failure": "unavailable",
  "gh-output-truncated": "read-failed",
  "gh-invalid-json": "validation-failed",
} as const satisfies Record<GitHubCodeContextPortErrorCode, ActivityLogErrorKind>;

function closedReadErrorKind(
  context: GitHubCodeContextReadContext,
  error: unknown,
): ActivityLogErrorKind {
  if (context.signal?.aborted === true) return "cancelled";
  return error instanceof GitHubCodeContextPortError
    ? GITHUB_READ_ERROR_KINDS[error.code]
    : "internal";
}

function readOutcome(
  context: GitHubCodeContextReadContext,
  error: unknown,
): GitHubContextReadOutcome {
  if (context.signal?.aborted === true) return "cancelled";
  if (error === undefined) return "succeeded";
  return error instanceof GitHubCodeContextPortError ? error.code : "failed";
}
