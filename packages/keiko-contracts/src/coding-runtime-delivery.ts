import {
  isDraftDeliveryPullRequestBinding,
  isDraftDeliveryRecord,
  type DraftDeliveryRecord,
} from "./draft-delivery.js";
import { validateUntrustedDisplayText } from "./coding-workbench-runtime-api-validation.js";

export const CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS = [
  "authority-denied",
  "issue-unavailable",
  "verified-commit-required",
  "proposal-unavailable",
  "operation-in-flight",
  "payload-invalid",
  "provider-unavailable",
  // A run delivers by pushing its own task branch (ADR-0085 D1b) and, on a GitHub origin,
  // opening a draft pull request (ADR-0086 D13): these name why it cannot. No verified repository
  // context, no `origin` remote to push to, a pull request asked for where `origin` is not a
  // verified GitHub repository, and the CI observation of a delivered pull request, which only
  // an issue-bound run has.
  "repository-required",
  "remote-required",
  "github-origin-required",
  "issue-binding-required",
  // The run's GitHub server is no longer connected and the run has no delivery record yet that
  // could carry this reason (ADR-0085 D1b).
  "github-connection-required",
  // A pull request asked for by a run that stands on the branch it would merge into: it would have
  // nothing to compare, so it is refused before the delivery record is touched.
  "task-branch-required",
  // The administrator switched pushing and new pull requests off for this installation
  // (`KEIKO_GIT_PUSH`), so nothing is proposed that could only be refused after the approval.
  "sending-switched-off",
] as const;

export type CodingRuntimeDeliveryResult =
  | { readonly status: "recorded"; readonly record: DraftDeliveryRecord }
  | {
      readonly status: "unavailable";
      readonly reason: (typeof CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS)[number];
    };

/** Authenticated transient approval payload. Only its body-free record can enter durable state. */
export type CodingRuntimeDeliveryReview =
  | { readonly record: DraftDeliveryRecord; readonly server?: string }
  | {
      readonly record: DraftDeliveryRecord;
      readonly server?: string;
      readonly title: string;
      readonly body: string;
    };

const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set(
  CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS,
);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}
export function isCodingRuntimeDeliveryResult(
  value: unknown,
): value is CodingRuntimeDeliveryResult {
  if (!record(value)) return false;
  if (value.status === "recorded")
    return exact(value, ["status", "record"]) && isDraftDeliveryRecord(value.record);
  return (
    value.status === "unavailable" &&
    exact(value, ["status", "reason"]) &&
    typeof value.reason === "string" &&
    UNAVAILABLE_REASONS.has(value.reason)
  );
}
function validText(value: unknown, maxBytes: number): value is string {
  return (
    validateUntrustedDisplayText(value, maxBytes) &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    new TextEncoder().encode(value).length <= maxBytes
  );
}
function validReviewServer(value: unknown): boolean {
  if (!validText(value, 2048) || /[\s\\]/u.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

function reviewRecordKeys(
  value: Record<string, unknown>,
  draft: DraftDeliveryRecord,
): string[] | undefined {
  if (!Object.hasOwn(value, "server")) return ["record"];
  return isDraftDeliveryPullRequestBinding(draft.binding) && validReviewServer(value.server)
    ? ["record", "server"]
    : undefined;
}

export function isCodingRuntimeDeliveryReview(
  value: unknown,
): value is CodingRuntimeDeliveryReview {
  if (!record(value) || !isDraftDeliveryRecord(value.record)) return false;
  const place = reviewRecordKeys(value, value.record);
  if (place === undefined) return false;
  if (value.record.phase === "push-proposed") return exact(value, place);
  return (
    value.record.phase === "pr-proposed" &&
    exact(value, [...place, "title", "body"]) &&
    validText(value.title, 256) &&
    !/[\r\n]/u.test(value.title) &&
    validText(value.body, 65_536)
  );
}
