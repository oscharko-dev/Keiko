import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  GitHubPersonalTemplate,
  GitHubReviewFactsObservation,
  GitHubReviewSubmitResult,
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
        "template-not-selected",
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
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["files", "runs", "statuses", "reviews", "threads"],
    },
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
        "page-limit",
        "primary-rate-limit",
        "pull-request-changed",
        "redirect-refused",
        "repository-outside-scope",
        "repository-unavailable",
        "secondary-rate-limit",
        "sso-authorization-required",
        "target-refused",
        "tls-untrusted",
        "unknown-operation",
        "unreachable",
        "unsupported-enterprise-server",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["incomplete", "refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-operation-read"],
  proofIds: ["github.review.facts.body-free"],
  releaseImpact: "minor",
});

const WORKFLOW = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.review.workflow",
  category: "gateway",
  owner: "keiko-server",
  emitter: "github.reviewActivity.recordGitHubReviewWorkflow",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["stage", "name", "check", "confirm", "submit", "readback", "reply"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "advisory", "refused", "uncertain"],
    },
    count: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "confirmation-required",
        "review-already-pending",
        "review-already-published",
        "reply-already-published",
        "reply-already-attempted",
        "access-forbidden",
        "credential-reflected",
        "missing-permission",
        "primary-rate-limit",
        "secondary-rate-limit",
        "own-pull-request",
        "closed-pull-request",
        "inline-anchor-invalid",
        "outcome-unknown",
        "review-rejected",
        "reply-target-unavailable",
        "pull-request-changed",
        "review-revision-superseded",
        "review-current-revision-unavailable",
        "remote-read-refused",
        "storage-unavailable",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused", "uncertain"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-review-workflow"],
  proofIds: ["github.review.workflow.body-free"],
  releaseImpact: "minor",
});

interface WorkflowFacts {
  readonly phase: (typeof WORKFLOW.fields.phase.values)[number];
  readonly outcome: (typeof WORKFLOW.fields.outcome.values)[number];
  readonly count: number;
  readonly reason?: (typeof WORKFLOW.fields.reason.values)[number];
}

export function recordGitHubReviewWorkflow(
  log: ServerLogSink,
  correlationId: string,
  facts: WorkflowFacts,
): void {
  const level = facts.outcome === "refused" || facts.outcome === "uncertain" ? "warn" : "info";
  log.write(activityLogEvent(WORKFLOW, { correlationId, level }, { ...facts }));
}

export function recordGitHubReviewStage(
  log: ServerLogSink,
  correlationId: string,
  stored: boolean,
  findings: number,
): void {
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "stage",
    outcome: stored ? "completed" : "refused",
    count: stored ? 1 : 0,
  });
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "check",
    outcome: findings > 0 ? "advisory" : "completed",
    count: findings,
  });
}

export function recordGitHubReviewWorkflowOutcome(
  log: ServerLogSink,
  correlationId: string,
  phase: WorkflowFacts["phase"],
  result: GitHubReviewSubmitResult,
): void {
  if (result.outcome !== "refused") {
    if (result.outcome === "published")
      recordGitHubReviewWorkflow(log, correlationId, { phase, outcome: "completed", count: 1 });
    if (phase === "submit" || phase === "readback")
      recordGitHubReviewWorkflow(log, correlationId, {
        phase: "readback",
        outcome: result.revisionState === "current" ? "completed" : "advisory",
        count: 1,
        ...(result.revisionState === "current"
          ? {}
          : {
              reason:
                result.revisionState === "superseded"
                  ? "review-revision-superseded"
                  : "review-current-revision-unavailable",
            }),
      });
    return;
  }
  const reason = workflowReason(result.reason);
  recordGitHubReviewWorkflow(log, correlationId, {
    phase,
    count: 0,
    outcome: reason === "outcome-unknown" ? "uncertain" : "refused",
    reason,
  });
}

function workflowReason(
  reason: Extract<GitHubReviewSubmitResult, { outcome: "refused" }>["reason"],
): NonNullable<WorkflowFacts["reason"]> {
  return (
    WORKFLOW.fields.reason.values.find((candidate) => candidate === reason) ?? "remote-read-refused"
  );
}

export function recordGitHubReviewFacts(
  log: ServerLogSink,
  correlationId: string,
  facts: GitHubReviewFactsObservation,
): void {
  const { outcome, unavailable } = facts;
  log.write(
    activityLogEvent(
      SUMMARY,
      { correlationId, level: facts.outcome === "completed" ? "info" : "warn" },
      { outcome, unavailable },
    ),
  );
  for (const source of SUMMARY.fields.source.values) {
    const reason = facts.gaps?.[source];
    if (reason === undefined) continue;
    log.write(
      activityLogEvent(
        SUMMARY,
        { correlationId, level: "warn" },
        {
          outcome: "incomplete",
          unavailable: 1,
          source,
          reason,
        },
      ),
    );
  }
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
    observe: (facts): void => {
      recordGitHubReviewTemplate(log, correlationId, facts);
    },
  };
}
