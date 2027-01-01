// What became of a new or changed pull request, as the answer the pull request view shows
// (design-system/git-window.html#pull-request): its number, or the reason and the next step.

import type { GitPullRequestRejectionReason } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import type { GitDeliveryPrExecuteResponse, GitDeliveryPrInput } from "@/lib/api";
import type { PersonSendReason } from "./git-client/person-send-notice";
import {
  formatGovernedDeliveryError,
  governedDeliveryOutcomeDetails,
} from "./governed-delivery-shared";

export type PullRequestAnswer =
  | { readonly kind: "created" | "updated"; readonly number: string }
  | {
      readonly kind: "stopped";
      readonly reason: PersonSendReason;
      /** What the server or Keiko reported, for the technical details. */
      readonly codes?: readonly string[] | undefined;
      readonly number?: string;
    };

const CREATE_REJECTIONS: Readonly<Record<string, PersonSendReason>> = {
  "already-exists": "pr-exists",
  "base-missing": "base-not-allowed",
  "head-unpublished": "branch-not-sent",
  "branch-unreadable": "branch-unreadable",
  "validation-error": "pr-refused",
  "permission-denied": "pr-refused",
  "not-found": "pr-refused",
  "rate-limited": "server-busy",
  // The request may have arrived before the server stopped answering.
  "provider-unavailable": "no-answer",
} satisfies Record<
  Exclude<GitPullRequestRejectionReason, "unknown"> | "branch-unreadable",
  PersonSendReason
>;

/** Where the server gave no reason, how Keiko's own request ended. */
const CREATE_ERRORS: Readonly<Record<string, PersonSendReason>> = {
  "provider-rejected": "pr-refused",
  // The server may hold no such branch, an older commit or a newer one.
  "precondition-failed": "branch-differs",
  "network-failure": "no-answer",
  timeout: "no-answer",
  "internal-error": "no-answer",
};

function codesOf(outcome: GitDeliveryPrExecuteResponse): readonly string[] {
  return [
    `status: ${outcome.status}`,
    ...(outcome.blockReason === undefined ? [] : [`reason: ${outcome.blockReason}`]),
    ...governedDeliveryOutcomeDetails(outcome, outcome.prRejectionReason),
  ];
}

/** What was reported; a stop without any report leaves open what the server did. */
function reportedReason({
  prRejectionReason: rejection = "unknown",
  executionErrorCode: error,
}: GitDeliveryPrExecuteResponse): PersonSendReason | undefined {
  // The branch is looked up before anything is sent, so an unreachable server got nothing.
  if (error === "precondition-failed") {
    if (rejection === "provider-unavailable") return "server-unreachable";
    if (rejection === "not-found" || rejection === "permission-denied") return "branch-unreadable";
  }
  if (rejection !== "unknown") return CREATE_REJECTIONS[rejection];
  return error === undefined ? "no-answer" : CREATE_ERRORS[error];
}

function createStopped(outcome: GitDeliveryPrExecuteResponse): PersonSendReason {
  if (outcome.status === "blocked") return "not-allowed";
  if (outcome.status === "approval-required") return "confirmation-required";
  return reportedReason(outcome) ?? "not-created";
}

function updateStopped(outcome: GitDeliveryPrExecuteResponse): PersonSendReason {
  if (outcome.status === "blocked" || outcome.status === "approval-required") return "not-updated";
  // The number comes back once the change was taken: only what followed it went wrong.
  if (outcome.createdPrExternalId !== undefined) return "unconfirmed";
  const reason = reportedReason(outcome);
  if (reason === "branch-not-sent") return "branch-differs";
  return reason === "no-answer" ||
    reason === "server-unreachable" ||
    reason === "branch-differs" ||
    reason === "branch-unreadable" ||
    reason === "server-busy"
    ? reason
    : "not-updated";
}

/** Keep the provider's number even when Keiko could not verify the new pull request. */
export function pullRequestAnswer(
  input: GitDeliveryPrInput,
  outcome: GitDeliveryPrExecuteResponse,
): PullRequestAnswer {
  const codes = codesOf(outcome);
  if (input.kind === "pr-create") {
    const number = outcome.createdPrExternalId;
    if (number !== undefined) {
      return outcome.status === "succeeded"
        ? { kind: "created", number }
        : { kind: "stopped", reason: "created-unconfirmed", codes, number };
    }
    return { kind: "stopped", reason: createStopped(outcome), codes };
  }
  if (outcome.status === "succeeded" && input.prExternalId !== undefined)
    return { kind: "updated", number: input.prExternalId };
  return { kind: "stopped", reason: updateStopped(outcome), codes };
}

/** Why a request failed before it could send anything. */
export function failedAnswer(
  error: unknown,
  reason: "not-created" | "not-updated" | "no-preview",
): PullRequestAnswer {
  if (isBrowserSessionWait(error)) return { kind: "stopped", reason: "session-ended" };
  return { kind: "stopped", reason, codes: [formatGovernedDeliveryError(error)] };
}
