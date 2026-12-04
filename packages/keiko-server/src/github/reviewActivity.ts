import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  GitHubPersonalTemplate,
  GitHubReviewFactsObservation,
  GitHubTemplateObservation,
  GitHubTemplateSourceOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodTemplateSource } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

const TEMPLATE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.review.template",
  category: "gateway",
  owner: "keiko-server",
  emitter: "github.reviewActivity.recordGitHubReviewTemplate",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["read", "parse", "select"],
    },
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["repository", "organization-repository", "personal", "none"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "unavailable", "refused", "advisory"],
    },
    count: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "access-forbidden",
        "authorization-changed",
        "connection-changed",
        "connector-scope-missing",
        "credential-reflected",
        "github-diff-unavailable",
        "github-response-unavailable",
        "invalid-arguments",
        "invalid-or-expired-token",
        "missing-permission",
        "not-github-api",
        "primary-rate-limit",
        "pull-request-changed",
        "redirect-refused",
        "repository-outside-scope",
        "repository-unavailable",
        "secondary-rate-limit",
        "sso-authorization-required",
        "target-refused",
        "tls-untrusted",
        "unreachable",
        "unsupported-enterprise-server",
        "unknown-operation",
        "not-a-template",
        "front-matter-unterminated",
        "malformed-line",
        "unknown-key",
        "duplicate-key",
        "missing-key",
        "invalid-value",
        "limit-exceeded",
        "unsafe-pattern",
        "no-rules",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["unavailable", "refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-review-template"],
  proofIds: ["github.review.template.body-free"],
  releaseImpact: "minor",
});

const SUMMARY = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.review.facts",
  category: "gateway",
  owner: "keiko-server",
  emitter: "github.reviewActivity.recordGitHubReviewFacts",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "incomplete", "refused"],
    },
    unavailable: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["incomplete", "refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-operation-read"],
  proofIds: ["github.review.facts.body-free"],
  releaseImpact: "minor",
});

export function recordGitHubReviewFacts(
  log: ServerLogSink,
  correlationId: string,
  facts: GitHubReviewFactsObservation,
): void {
  log.write(
    activityLogEvent(
      SUMMARY,
      { correlationId, level: facts.outcome === "completed" ? "info" : "warn" },
      { ...facts },
    ),
  );
}

export function recordGitHubReviewTemplate(
  log: ServerLogSink,
  correlationId: string,
  facts: GitHubTemplateObservation,
): void {
  const level = facts.outcome === "refused" || facts.outcome === "unavailable" ? "warn" : "info";
  log.write(activityLogEvent(TEMPLATE, { correlationId, level }, { ...facts }));
}

export function gitHubTemplateOptions(
  source: GitHubPodTemplateSource,
  log: ServerLogSink,
  correlationId: string,
  personal?: () => readonly GitHubPersonalTemplate[],
): GitHubTemplateSourceOptions {
  return {
    ...(source.directory === undefined ? {} : { directory: source.directory }),
    ...(source.kind === "organization-repository"
      ? { organizationRepositoryId: source.repositoryId }
      : {}),
    ...(personal === undefined ? {} : { personal }),
    observe: (facts) => recordGitHubReviewTemplate(log, correlationId, facts),
  };
}
