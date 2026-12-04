import { errorKindOf, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  activityLogErrorKindOr,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GITHUB_READ_REFUSAL_REASONS,
  type GitHubPersonalTemplate,
  type GitHubReviewFactsObservation,
  type GitHubReviewSubmitResult,
  type GitHubReviewToolSession,
  type GitHubTemplateObservation,
  type GitHubTemplateSourceOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  GITHUB_REVIEW_LANGUAGES,
  MARKDOWN_TEMPLATE_PARSE_ERROR_CODES,
  type GitHubPodTemplateSource,
  type GitHubReviewLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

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
        ...GITHUB_READ_REFUSAL_REASONS,
        ...MARKDOWN_TEMPLATE_PARSE_ERROR_CODES,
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
    page: { type: "integer", dataClass: "count", required: false },
    evidenceOffset: { type: "integer", dataClass: "count", required: false },
    pageEvidence: { type: "integer", dataClass: "count", required: false },
    evidenceCount: { type: "integer", dataClass: "count", required: false },
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["files", "runs", "statuses", "reviews", "threads"],
    },
    language: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: GITHUB_REVIEW_LANGUAGES,
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...GITHUB_READ_REFUSAL_REASONS, "internal", "page-limit", "page-out-of-range"],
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

export interface GitHubReviewAnswerObservation {
  readonly outcome: "linked" | "facts-only" | "facts-unavailable";
  readonly language: GitHubReviewLanguage;
  readonly accepted: number;
  readonly omitted: number;
  readonly independent: number;
}

const SUMMARY_ANSWER = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.review.summary-answer",
  category: "gateway",
  owner: "keiko-server",
  emitter: "github.reviewActivity.recordGitHubReviewAnswer",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["linked", "facts-only", "facts-unavailable"],
    },
    language: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: GITHUB_REVIEW_LANGUAGES,
    },
    accepted: { type: "integer", dataClass: "count", required: true },
    omitted: { type: "integer", dataClass: "count", required: true },
    independent: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["facts-unavailable"] }],
  analyzerProjection: "timeline",
  failureClasses: ["github-operation-read"],
  proofIds: ["github.review.summary-answer.body-free"],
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
    reconciled: { type: "boolean", dataClass: "closed-enum", required: false },
    omitted: { type: "integer", dataClass: "count", required: false },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "confirmation-required",
        "confirmation-declined",
        "confirmation-unavailable",
        "confirmation-conflict",
        "approval-expired",
        "approval-stale",
        "review-already-pending",
        "review-already-published",
        "reply-already-published",
        "reply-already-attempted",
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
        "secondary-rate-limit",
        "own-pull-request",
        "closed-pull-request",
        "inline-anchor-invalid",
        "outcome-unknown",
        "review-rejected",
        "reply-target-unavailable",
        "pull-request-changed",
        "redirect-refused",
        "repository-outside-scope",
        "repository-unavailable",
        "sso-authorization-required",
        "target-refused",
        "tls-untrusted",
        "unreachable",
        "unsupported-enterprise-server",
        "unknown-operation",
        "review-revision-superseded",
        "review-current-revision-unavailable",
        "review-page-expired",
        "storage-unavailable",
        "turn-blocked",
        "turn-capacity",
        "identity-conflict",
        "keiko-limit",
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
  readonly reconciled?: boolean;
  readonly omitted?: number;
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

export function recordGitHubReviewInlineLimit(
  log: ServerLogSink,
  correlationId: string,
  count: number,
): void {
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "stage",
    outcome: "refused",
    count,
    reason: "keiko-limit",
  });
}

export function recordGitHubReviewStage(
  log: ServerLogSink,
  correlationId: string,
  stored: boolean,
  body: Pick<
    Parameters<GitHubReviewToolSession["stage"]>[1],
    "findings" | "omitted" | "omittedRisks"
  >,
): void {
  const { untemplatedSections, templatedDetails, unknownSections, duplicateSections } =
    body.omitted;
  const omitted =
    untemplatedSections +
    templatedDetails +
    unknownSections +
    duplicateSections +
    body.omittedRisks;
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "stage",
    outcome: stored ? "completed" : "refused",
    count: stored ? 1 : 0,
    omitted,
  });
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "check",
    outcome: body.findings.length > 0 ? "advisory" : "completed",
    count: body.findings.length,
  });
}

export function recordGitHubReviewWorkflowOutcome(
  log: ServerLogSink,
  correlationId: string,
  phase: WorkflowFacts["phase"],
  result: GitHubReviewSubmitResult,
): void {
  if (result.outcome !== "refused") {
    recordVerifiedEffect(log, correlationId, phase, result);
    return;
  }
  const { reason } = result;
  recordGitHubReviewWorkflow(log, correlationId, {
    phase,
    count: result.matchingEffectObserved === true ? 1 : 0,
    outcome: reason === "outcome-unknown" ? "uncertain" : "refused",
    reason,
  });
}

const REVISION_NOTICES = {
  current: undefined,
  superseded: "review-revision-superseded",
  unverified: "review-current-revision-unavailable",
} as const;

function recordVerifiedEffect(
  log: ServerLogSink,
  correlationId: string,
  phase: WorkflowFacts["phase"],
  result: Extract<GitHubReviewSubmitResult, { outcome: "published" | "observed" }>,
): void {
  const { revisionState, reconciled } = result;
  if (result.outcome === "published" && phase !== "readback")
    recordGitHubReviewWorkflow(log, correlationId, {
      phase,
      outcome: "completed",
      count: 1,
      reconciled,
    });
  const reason = REVISION_NOTICES[revisionState ?? "current"];
  recordGitHubReviewWorkflow(log, correlationId, {
    phase: "readback",
    outcome: reason === undefined ? "completed" : "advisory",
    count: 1,
    reconciled,
    ...(reason === undefined ? {} : { reason }),
  });
  if (result.journalStatus === "unavailable")
    recordGitHubReviewWorkflow(log, correlationId, {
      phase: "readback",
      outcome: "advisory",
      reason: "storage-unavailable",
      count: 1,
    });
}

export function recordGitHubReviewAnswer(
  log: ServerLogSink,
  correlationId: string,
  observation: GitHubReviewAnswerObservation,
): void {
  log.write(
    activityLogEvent(
      SUMMARY_ANSWER,
      { correlationId, level: observation.outcome === "facts-unavailable" ? "warn" : "info" },
      { ...observation },
    ),
  );
}

export function recordGitHubReviewFacts(
  log: ServerLogSink,
  correlationId: string,
  facts: GitHubReviewFactsObservation,
): void {
  const { outcome, unavailable, reason, error, language } = facts;
  log.write(
    activityLogEvent(
      SUMMARY,
      {
        correlationId,
        level: outcome === "completed" ? "info" : "warn",
        ...(error === undefined
          ? {}
          : { errorKind: activityLogErrorKindOr(errorKindOf(error), "internal") }),
      },
      {
        outcome,
        unavailable,
        ...facts.pagination,
        ...(reason === undefined ? {} : { reason }),
        ...(language === undefined ? {} : { language }),
      },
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
