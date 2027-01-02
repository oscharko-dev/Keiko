import {
  isGitMergeReadinessBlockerCode,
  type GitMergeReadinessBlockerCode,
} from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  GITHUB_REVIEW_INLINE_MAX,
  type GitHubEverydayWriteOperation,
  isGitHubPodId,
  isGitHubPausedSearchPage,
  isGitHubReviewPublicationChoice,
  type GitHubReviewPublicationChoice,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";

export type GitHubResultRecord = Readonly<Record<string, unknown>>;

/** Each hint lists the space-separated refusal reasons that show it. */
function hintTable(
  hints: Readonly<Partial<Record<WidgetMessageKey, string>>>,
): ReadonlyMap<string, WidgetMessageKey> {
  const table = new Map<string, WidgetMessageKey>();
  for (const [hint, reasons] of Object.entries(hints) as [WidgetMessageKey, string][])
    for (const reason of reasons.split(" ")) table.set(reason, hint);
  return table;
}

const READ_REFUSALS = hintTable({
  "githubResults.outsideScope": "repository-outside-scope",
  "githubResults.scopeMissing": "connector-scope-missing",
  "githubResults.diffRefused": "github-diff-unavailable",
  "githubResults.listChanged": "pull-request-changed",
  "githubResults.tokenExpired": "invalid-or-expired-token",
  "githubResults.permissionMissing": "missing-permission",
  "githubResults.searchWindow": "search-window-limit",
  "githubResults.rateLimit": "primary-rate-limit secondary-rate-limit",
  "githubResults.repositoryUnavailable": "repository-unavailable",
  "githubResults.targetNotFound": "github-target-not-found",
  "githubReview.pageExpired": "review-page-expired",
  "githubResults.ssoRequired": "sso-authorization-required",
  "githubResults.unreachable": "unreachable",
  "githubResults.githubUnavailable": "github-unavailable",
  "githubResults.ipAllowList": "ip-allow-list-blocked",
});

const WRITE_REFUSALS = hintTable({
  "githubChange.unsafeConnection":
    "credential-reflected redirect-refused target-refused tls-untrusted",
  "githubChange.apiUnavailable":
    "not-github-api unsupported-enterprise-server unreachable github-response-unavailable transport",
  "githubChange.turnBusy": "turn-blocked turn-capacity",
  "githubChange.repeatBlocked": "identity-conflict reply-already-attempted",
  "githubChange.interrupted": "internal aborted",
  "githubChange.invalidRequest": "unknown-operation invalid-arguments",
  "githubChange.issueStatePresent": "issue-state-present",
  "githubChange.unknown": "outcome-unknown",
  "githubChange.mergeBlocked": "merge-blocked",
  "githubChange.requireConfirmation": "confirmation-required",
  "githubChange.declined": "confirmation-declined confirmation-declined-earlier",
  "githubChange.removalSensitive": "removal-preview-sensitive",
  "githubChange.incompletePreflight": "page-limit",
  "githubChange.branchDefault": "branch-default",
  "githubChange.branchProtected": "branch-protected",
  "githubChange.branchOpenBase": "branch-open-base",
  "githubChange.branchChanged": "branch-changed",
  "githubChange.approvalInvalid": "approval-expired approval-stale",
  "githubChange.confirmationUnavailable": "confirmation-conflict confirmation-unavailable",
  "githubChange.nativeRejection": "merge-rejected review-rejected",
  "githubChange.storageUnavailable": "storage-unavailable",
  "githubChange.connectionChanged": "connection-changed authorization-changed",
  "githubChange.accessDenied": "access-forbidden missing-permission",
  "githubChange.targetChanged": "pull-request-changed",
  "githubChange.sendingOff": "sending-switched-off",
  "githubChange.runInProgress": "run-in-progress",
  // Like run-in-progress, only a re-run meets it; its sentence names the run, never the change.
  "githubChange.rerunNotCurrent": "run-not-current",
});

function resultRefusalHint(
  exchange: ChatToolExchange,
  reason: string | undefined,
): WidgetMessageKey | undefined {
  if (reason === undefined) return undefined;
  if (exchange.result?.toolRef?.canonicalId !== "keiko.github.write")
    return READ_REFUSALS.get(reason) ?? "githubResults.refused";
  return WRITE_REFUSALS.get(reason) ?? READ_REFUSALS.get(reason) ?? "githubChange.cannotVerify";
}

function gitHubReadRefusalHint(reason: string | undefined): WidgetMessageKey | undefined {
  return reason === undefined ? undefined : READ_REFUSALS.get(reason);
}

export const GITHUB_WRITE_LABELS = {
  "github.create-issue": "githubChange.create-issue",
  "github.update-issue": "githubChange.update-issue",
  "github.comment-issue": "githubChange.comment-issue",
  "github.create-pull-request": "githubChange.create-pull-request",
  "github.update-pull-request": "githubChange.update-pull-request",
  "github.mark-ready": "githubChange.mark-ready",
  "github.request-reviewers": "githubChange.request-reviewers",
  "github.remove-reviewers": "githubChange.remove-reviewers",
  "github.create-branch": "githubChange.create-branch",
  "github.delete-branch": "githubChange.delete-branch",
  "github.resolve-thread": "githubChange.resolve-thread",
  "github.reopen-thread": "githubChange.reopen-thread",
  "github.merge-pull-request": "githubChange.merge-pull-request",
  "github.create-release": "githubChange.create-release",
  "github.publish-release": "githubChange.publish-release",
  "github.rerun-failed-jobs": "githubChange.rerun-failed-jobs",
} as const satisfies Record<GitHubEverydayWriteOperation, WidgetMessageKey>;
const WRITE_LABELS: ReadonlyMap<string, WidgetMessageKey> = new Map(
  Object.entries(GITHUB_WRITE_LABELS),
);
/** Reads whose label is the change catalog's own entry of the same name. */
const CHANGE_READS = [
  "issue",
  "search-issues",
  "search-pulls",
  "search-code",
  "branches",
  "commits",
] as const;
const RESULT_READS: Readonly<Record<string, WidgetMessageKey>> = {
  "github.pull-request": "githubResults.pullRequest",
  "github.pull-requests": "githubResults.pullRequests",
  "github.review-queue": "githubResults.reviewQueue",
  "github.pull-request-diff": "githubResults.diff",
  "github.pull-request-commits": "githubResults.commits",
  "github.pull-request-files": "githubResults.files",
  "github.content": "githubResults.content",
  "github.compare": "githubResults.compare",
  "github.check-runs": "githubResults.checks",
  "github.commit-status": "githubResults.statuses",
  "github.reviews": "githubResults.reviews",
  "github.pending-review": "githubResults.pendingReview",
  "github.review-comments": "githubResults.reviewComments",
  "github.issue-comments": "githubResults.comments",
  "github.review-threads": "githubResults.reviewThreads",
  "github.releases": "githubResults.releases",
  "github.release": "githubResults.release",
  "github.release-by-tag": "githubResults.releaseByTag",
  "github.release-assets": "githubResults.releaseAssets",
  "github.release-notes": "githubResults.releaseNotes",
  "github.check-failures": "githubResults.checkFailures",
  "github.review-audit": "githubReview.audit",
  "github.review-templates": "githubReview.templates",
  "github.review-summary": "githubReview.summary",
  "github.stage-review": "githubReview.draft",
  "github.submit-review": "githubReview.published",
  "github.reply-to-review-comment": "githubReview.replyPublished",
};
const OPERATIONS: ReadonlyMap<string, WidgetMessageKey> = new Map([
  ...CHANGE_READS.map((name) => [`github.${name}`, `githubChange.${name}` as const] as const),
  ...Object.entries(RESULT_READS),
]);

const OPERATION_BY_ALIAS = new Map(
  [...OPERATIONS.keys()].map((operation) => [foldToolOperationName(operation), operation]),
);

type ToolSource = {
  readonly call: Pick<ChatToolExchange["call"], "name">;
  readonly result?: ChatToolExchange["result"];
};

export function isGitHubToolExchange(exchange: ToolSource): boolean {
  const ref = exchange.result?.toolRef;
  if (ref !== undefined && ref !== null) return ref.canonicalId.startsWith("keiko.github.");
  const name = foldToolOperationName(exchange.call.name);
  return (
    name === "github_read" ||
    name === "github_write" ||
    name === "github_discover" ||
    name === "github_describe" ||
    OPERATION_BY_ALIAS.has(name)
  );
}

export function isGitHubCatalogLookup(exchange: ToolSource): boolean {
  const ref = exchange.result?.toolRef;
  if (ref !== undefined && ref !== null)
    return (
      ref.canonicalId === "keiko.github.discover" || ref.canonicalId === "keiko.github.describe"
    );
  const name = foldToolOperationName(exchange.call.name);
  return name === "github_discover" || name === "github_describe";
}

function record(value: unknown): GitHubResultRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as GitHubResultRecord)
    : undefined;
}

export function gitHubResultText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function gitHubResultCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function gitHubRepositoryName(value: unknown): string | undefined {
  const slug = gitHubResultText(value);
  return slug !== undefined &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\/[A-Za-z0-9._-]{1,100}$/u.test(slug) &&
    !slug.endsWith("/.") &&
    !slug.endsWith("/..")
    ? slug
    : undefined;
}

export interface GitHubScopeAdd {
  readonly podId: string;
  readonly expectedRevision: number;
  readonly repository: string;
}

type GitHubIncompleteReason = "compare-file-cap" | "search-incomplete";

function incompleteReason(value: unknown): GitHubIncompleteReason | undefined {
  return value === "compare-file-cap" || value === "search-incomplete" ? value : undefined;
}

/** Keiko's own counts over an audit window: read from the result, never typed by the model. */
export interface GitHubAuditSummary {
  readonly pulls: number;
  readonly merged: number;
  readonly notMerged: number;
  readonly scanned: number;
  readonly complete: boolean;
  readonly decisions: {
    readonly approved: number;
    readonly changesRequested: number;
    readonly noApproval: number;
    readonly unverified: number;
  };
  readonly reviewers: readonly {
    readonly login: string;
    readonly pulls: number;
    readonly approved: number;
    readonly changesRequested: number;
    /** Pull requests whose reviewer's last decisive review was dismissed. */
    readonly dismissed: number;
    readonly commentedOnly: number;
  }[];
  readonly reviewersOmitted: number;
  /** Which date places a pull request in the window; bare days are read as UTC days. */
  readonly placedBy?: "merged_at" | "updated_at";
  /**
   * Pull requests whose reviews were read only in part, and of those, the ones a reviewer filter
   * could not place.
   */
  readonly reviewsIncomplete: number;
  readonly reviewerUnknown: number;
  /** Merged pull requests with a decision by an account GitHub does not show as a writer. */
  readonly outsideDecisions: number;
  readonly since?: string;
  readonly until?: string;
  readonly mergedOnly: boolean;
  readonly author?: string;
  readonly reviewer?: string;
  readonly templates?: { readonly follows: number; readonly lacks: number; readonly none: number };
}

export interface GitHubResultView {
  readonly title: WidgetMessageKey;
  readonly items: readonly GitHubResultRecord[];
  readonly repository: string | undefined;
  readonly reason: string | undefined;
  readonly searchCoverage?: { readonly searched: number; readonly total: number };
  readonly searchRetrySeconds?: number;
  /** When GitHub's request limit resets, in epoch seconds, as the connector observed it. */
  readonly rateLimitResetAt?: number;
  readonly rateLimitRetrySeconds?: number;
  readonly refusalHint?: WidgetMessageKey | undefined;
  /** The host of the GitHub the Pod is bound to, for a link that belongs to another GitHub. */
  readonly otherGitHubHost?: string;
  /** The host the linked pull request is on, when the Pod is bound to another GitHub. */
  readonly otherGitHubLinkHost?: string;
  readonly issue?: boolean;
  readonly blockers?: readonly GitMergeReadinessBlockerCode[];
  readonly writeReceipt?: { readonly number?: number; readonly mergeCommit?: string };
  readonly trimmed: boolean;
  /** Why GitHub itself returned less than everything; absent when only Keiko's size bound trimmed. */
  readonly incompleteReason: GitHubIncompleteReason | undefined;
  readonly nativeRefused: boolean;
  readonly hiddenContentCount: number;
  readonly more: boolean;
  readonly continuation: GitHubReadContinuation | undefined;
  readonly scopeAdd: GitHubScopeAdd | undefined;
  readonly review?: GitHubReviewResult | undefined;
  /** The text is generated notes Keiko shows as a preview: nothing was created on GitHub. */
  readonly notesPreview?: true;
  /** A review audit over a time window. */
  readonly audit?: GitHubAuditSummary;
}

interface GitHubReviewRiskView {
  readonly text: string;
  readonly evidence: readonly GitHubReviewEvidenceView[];
}

export type GitHubReviewResult =
  | {
      readonly kind: "summary";
      readonly block: string;
      readonly url?: string;
      readonly missing: number;
      readonly evidence: readonly GitHubReviewEvidenceView[];
      readonly risks: readonly GitHubReviewRiskView[];
      readonly omittedRisks: number;
    }
  | {
      readonly kind: "templates";
      readonly templates: readonly GitHubReviewTemplateView[];
      readonly total: number;
      readonly unavailable: readonly WidgetMessageKey[];
      readonly errors: readonly string[];
      readonly diagnosticsTruncated: boolean;
    }
  | {
      readonly kind: "draft";
      readonly body: string;
      readonly binding?: Omit<GitHubReviewPublicationChoice, "event">;
      readonly replacesEarlierDraft: boolean;
      readonly findings: readonly string[];
      readonly omissions: readonly { label: WidgetMessageKey; count: number }[];
    }
  | {
      readonly kind: "published";
      readonly url?: string;
      readonly revisionUnverified: boolean;
      readonly revisionChanged: boolean;
      readonly journalUnavailable: boolean;
    }
  | {
      readonly kind: "refused";
      readonly message: WidgetMessageKey;
      readonly maximum?: number;
      readonly matchingEffectObserved?: true;
      readonly movedHead?: GitHubReviewMovedHead;
      readonly url?: string;
    };

/**
 * What Keiko found since the staged revision when a review was refused for a moved head: the
 * counted change, a rewritten branch that dropped part of the reviewed line, or a change too large
 * to count. The server gives counts only in the first case.
 */
export type GitHubReviewMovedHead =
  | {
      readonly kind: "counted";
      readonly commits: number;
      readonly files: number;
      readonly filesAtLeast: boolean;
    }
  | { readonly kind: "rewritten"; readonly behindBy: number }
  | { readonly kind: "too-large" };

interface GitHubReviewEvidenceView {
  readonly id: string;
  readonly label: string;
  readonly href: string;
}

interface GitHubReviewTemplateView {
  readonly name: string;
  readonly source?: WidgetMessageKey;
}

const TEMPLATE_SOURCES = new Map<unknown, WidgetMessageKey>([
  ["repository", "githubReview.sourceRepository"],
  ["organization-repository", "githubReview.sourceOrganization"],
  ["personal", "githubReview.sourcePersonal"],
]);

function templateView(value: unknown): readonly GitHubReviewTemplateView[] {
  const entry = record(value);
  const name = gitHubResultText(entry?.name);
  if (name === undefined) return [];
  const source = TEMPLATE_SOURCES.get(entry?.source);
  return [{ name, ...(source === undefined ? {} : { source }) }];
}

function templateResult(data: GitHubResultRecord): GitHubReviewResult {
  const templates = Array.isArray(data.templates) ? data.templates.flatMap(templateView) : [];
  const errors = Array.isArray(data.errors) ? data.errors.flatMap(templateError) : [];
  const unavailable = Array.isArray(data.unavailable)
    ? data.unavailable.map(
        (reason: unknown) =>
          gitHubReadRefusalHint(gitHubResultText(reason)) ?? "githubReview.templateUnavailable",
      )
    : [];
  return {
    kind: "templates",
    templates,
    errors,
    total: gitHubResultCount(data.templateCount) ?? templates.length,
    unavailable: [...new Set(unavailable)],
    diagnosticsTruncated: data.diagnosticsTruncated === true,
  };
}

function templateError(entry: unknown): readonly string[] {
  const error = record(entry);
  const code = gitHubResultText(error?.code);
  const key = gitHubResultText(error?.key);
  const line = gitHubResultCount(error?.line);
  return code === undefined
    ? []
    : [[code, key, line].filter((part) => part !== undefined).join(" · ")];
}

function summaryRisks(values: unknown, url: string | undefined): readonly GitHubReviewRiskView[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value: unknown) => {
    const row = record(value);
    const text = gitHubResultText(row?.text);
    const evidence = summaryEvidence(row?.links, url);
    return text !== undefined &&
      Array.isArray(row?.links) &&
      evidence.length > 0 &&
      evidence.length === row.links.length
      ? [{ text, evidence }]
      : [];
  });
}

function summaryCardSnapshot(
  exchange: ChatToolExchange,
): { readonly key: string; readonly annotated: boolean } | undefined {
  if (!isGitHubToolExchange(exchange) || exchange.result?.status !== "completed") return undefined;
  const data = record(exchange.result.data);
  if (data?.operation !== "github.review-summary" || data.outcome !== "succeeded") return undefined;
  if (typeof data.revision !== "string" || typeof data.factBlock !== "string") return undefined;
  return {
    key: JSON.stringify([
      data.repository,
      data.number,
      data.revision,
      data.summaryPage,
      data.factBlock,
    ]),
    annotated: Array.isArray(data.riskStatements),
  };
}

/** Fold earlier copies of the facts an annotation carries. Later reads remain visible. */
export function annotatedGitHubSummaryCards(
  exchanges: readonly ChatToolExchange[],
): ReadonlySet<string> {
  const annotated = new Set<string>();
  const folded = new Set<string>();
  for (const exchange of exchanges.toReversed()) {
    const snapshot = summaryCardSnapshot(exchange);
    if (snapshot === undefined) continue;
    if (annotated.has(snapshot.key)) folded.add(exchange.call.id);
    if (snapshot.annotated) annotated.add(snapshot.key);
  }
  return folded;
}

function reviewResult(
  data: GitHubResultRecord,
  repository: string | undefined,
): GitHubReviewResult | undefined {
  const workflow = workflowResult(data);
  if (workflow !== undefined) return workflow;
  if (data.outcome !== "succeeded") return undefined;
  if (data.operation === "github.review-summary" && typeof data.factBlock === "string") {
    const url = gitHubPullRequestHref({ url: data.summaryUrl, number: data.number }, repository);
    const risks = summaryRisks(data.riskStatements, url);
    const retained = Array.isArray(data.riskStatements) ? data.riskStatements.length : 0;
    return {
      kind: "summary",
      block: data.factBlock,
      missing: gitHubResultCount(data.factSourcesMissing) ?? 0,
      evidence: summaryEvidence(data.evidence, url),
      risks,
      omittedRisks: (gitHubResultCount(data.omittedRisks) ?? 0) + retained - risks.length,
      ...(url === undefined ? {} : { url }),
    };
  }
  if (data.operation !== "github.review-templates") return undefined;
  return templateResult(data);
}

function evidenceTarget(id: string, pullUrl: string): string | undefined {
  const file = /^file-([0-9a-f]{64})$/u.exec(id)?.[1];
  if (file !== undefined) return `${pullUrl}/files#diff-${file}`;
  const run = /^run-([1-9]\d{0,15})$/u.exec(id)?.[1];
  if (run !== undefined) return `${pullUrl}/checks?check_run_id=${run}`;
  return /^status-[1-9]\d{0,15}$/u.test(id) ? `${pullUrl}/checks` : undefined;
}

function summaryEvidence(
  evidence: unknown,
  pullUrl: string | undefined,
): readonly GitHubReviewEvidenceView[] {
  if (!Array.isArray(evidence) || pullUrl === undefined) return [];
  return evidence.flatMap((entry: unknown) => {
    const row = record(entry);
    const id = gitHubResultText(row?.id);
    const label = gitHubResultText(row?.label);
    if (id === undefined || label === undefined) return [];
    const href = evidenceTarget(id, pullUrl);
    return href !== undefined && href === row?.href ? [{ id, label, href }] : [];
  });
}

const REVIEW_WORKFLOW = new Set([
  "github.stage-review",
  "github.submit-review",
  "github.reply-to-review-comment",
]);

const REVIEW_REFUSAL_GROUPS = [
  ["githubReview.confirmBeforePublishing", ["confirmation-required"]],
  ["githubReview.publicationDeclined", ["confirmation-declined", "confirmation-declined-earlier"]],
  ["githubReview.approvalExpired", ["approval-expired"]],
  [
    "githubReview.confirmAgain",
    ["approval-stale", "confirmation-unavailable", "confirmation-conflict", "identity-conflict"],
  ],
  ["githubReview.permissionToPublish", ["missing-permission", "access-forbidden"]],
  ["githubReview.providerRejected", ["review-rejected"]],
  ["githubReview.pendingReview", ["review-already-pending"]],
  ["githubReview.ownReview", ["own-pull-request"]],
  ["githubReview.closedPull", ["closed-pull-request"]],
  ["githubReview.adjustInlineAnchor", ["inline-anchor-invalid"]],
  ["githubReview.inlineFileWithoutDiff", ["inline-file-without-diff"]],
  ["githubReview.movedHead", ["pull-request-changed"]],
  ["githubReview.publicationOutcomeUnknown", ["outcome-unknown"]],
  ["githubReview.alreadyPublished", ["review-already-published", "reply-already-published"]],
  ["githubReview.turnBlocked", ["reply-already-attempted", "turn-blocked"]],
  ["githubReview.turnCapacity", ["turn-capacity"]],
  ["githubReview.storageUnavailable", ["storage-unavailable"]],
  ["githubReview.templateRetry", ["template-not-selected"]],
  ["githubReview.needsSummary", ["empty-summary"]],
  ["githubReview.lineBreaks", ["escaped-line-breaks"]],
  ["githubReview.shorterDraft", ["too-long"]],
  ["githubReview.adjustDraft", ["invalid-arguments"]],
  ["githubReview.replyTargetUnavailable", ["reply-target-unavailable"]],
] as const satisfies readonly (readonly [WidgetMessageKey, readonly string[]])[];

const REVIEW_REFUSALS = new Map<unknown, WidgetMessageKey>(
  REVIEW_REFUSAL_GROUPS.flatMap(([label, reasons]) =>
    reasons.map((reason) => [reason, label] as const),
  ),
);

function movedHeadOf(data: GitHubResultRecord): GitHubReviewMovedHead | undefined {
  if (data.reason !== "pull-request-changed") return undefined;
  if (data.changedHistoryRewritten === true) {
    const behindBy = gitHubResultCount(data.changedBehindBy);
    return behindBy === undefined ? undefined : { kind: "rewritten", behindBy };
  }
  if (data.changedTooLarge === true) return { kind: "too-large" };
  const commits = gitHubResultCount(data.changedCommits);
  const files = gitHubResultCount(data.changedFiles);
  if (commits === undefined || files === undefined) return undefined;
  return { kind: "counted", commits, files, filesAtLeast: data.changedFilesAtLeast === true };
}

function workflowRefusal(data: GitHubResultRecord): GitHubReviewResult {
  if (data.reason === "keiko-limit")
    return {
      kind: "refused",
      message: "githubReview.inlineLimit",
      maximum: gitHubResultCount(data.maximum) ?? GITHUB_REVIEW_INLINE_MAX,
    };
  const message =
    REVIEW_REFUSALS.get(data.reason) ?? gitHubReadRefusalHint(gitHubResultText(data.reason));
  const url = uncertainPullHref(data.url);
  const movedHead = movedHeadOf(data);
  return {
    kind: "refused",
    message: message ?? "githubReview.refusedNextStep",
    ...(movedHead === undefined ? {} : { movedHead }),
    ...(url === undefined ? {} : { url }),
    ...(data.reason === "outcome-unknown" && data.matchingEffectObserved === true
      ? { matchingEffectObserved: true as const }
      : {}),
  };
}

const DRAFT_OMISSION_LABELS = {
  untemplatedSections: "githubReview.omittedUntemplatedSections",
  templatedDetails: "githubReview.omittedTemplatedDetails",
  unknownSections: "githubReview.omittedUnknownSections",
  duplicateSections: "githubReview.omittedDuplicateSections",
} as const satisfies Readonly<Record<string, WidgetMessageKey>>;

function draftOmissions(data: unknown): readonly { label: WidgetMessageKey; count: number }[] {
  const row = record(data);
  return Object.entries(DRAFT_OMISSION_LABELS).flatMap(([key, label]) => {
    const count = gitHubResultCount(row?.[key]) ?? 0;
    return count > 0 ? [{ label, count }] : [];
  });
}

function workflowResult(data: GitHubResultRecord): GitHubReviewResult | undefined {
  if (typeof data.operation !== "string" || !REVIEW_WORKFLOW.has(data.operation)) return undefined;
  if (data.outcome === "refused") return workflowRefusal(data);
  if (data.outcome === "published" || data.outcome === "observed") return publishedReview(data);
  if (data.outcome !== "staged" || typeof data.body !== "string") return undefined;
  const findings = Array.isArray(data.findings) ? data.findings.flatMap(reviewFinding) : [];
  const binding = { draftId: data.draftId, digest: data.digest, event: "COMMENT" };
  return {
    kind: "draft",
    body: data.body,
    ...(isGitHubReviewPublicationChoice(binding)
      ? { binding: { draftId: binding.draftId, digest: binding.digest } }
      : {}),
    replacesEarlierDraft: typeof data.replacedDraftId === "string",
    findings,
    omissions: draftOmissions(data.omitted),
  };
}

function publishedReview(data: GitHubResultRecord): GitHubReviewResult {
  const url = publicationHref(data.url);
  return {
    kind: "published",
    ...(url === undefined ? {} : { url }),
    revisionUnverified: data.revisionState === "unverified",
    revisionChanged: data.revisionState === "superseded",
    journalUnavailable: data.journalStatus === "unavailable",
  };
}

function reviewFinding(value: unknown): readonly string[] {
  const finding = record(value);
  const kind = gitHubResultText(finding?.kind);
  return kind === undefined
    ? []
    : [[kind, gitHubResultText(finding?.heading)].filter(Boolean).join(" · ")];
}

function uncertainPullHref(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = safeGitHubUrl(value);
  return url !== undefined && /\/(?:[A-Za-z0-9._-]+\/){2}pull\/[1-9]\d*$/u.test(url.pathname)
    ? url.toString()
    : undefined;
}

/** The fixed final provenance line remains available apart from the readable review. */
export function splitGitHubReviewProvenance(text: string): {
  readonly body: string;
  readonly provenance?: string;
} {
  const end = text.lastIndexOf("\n\nReview provenance | ");
  return end < 0 || text.includes("\n", end + 2)
    ? { body: text }
    : { body: text.slice(0, end), provenance: text.slice(end + 2) };
}

function publicationHref(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const anchor = url.hash;
  url.hash = "";
  if (
    safeGitHubUrl(url.toString()) === undefined ||
    !/\/(?:[A-Za-z0-9._-]+\/){2}pull\/[1-9]\d*$/u.test(url.pathname)
  )
    return undefined;
  return /^#(?:pullrequestreview-|discussion_r)[1-9]\d*$/u.test(anchor) ? value : undefined;
}

export interface GitHubReadContinuation {
  readonly operation: string;
  readonly parameters: Readonly<Record<string, string | number>>;
  /**
   * Names the stored call and the page it continues. The server restores that call's exact
   * arguments from it, so a path or a check name never has to be written into the message.
   */
  readonly reference: string | undefined;
}

const PAGED_READS = new Set([
  "github.commits",
  "github.branches",
  "github.search-issues",
  "github.search-pulls",
  "github.search-code",
  "github.pull-requests",
  "github.review-queue",
  "github.pull-request-commits",
  "github.pull-request-files",
  "github.compare",
  "github.check-runs",
  "github.commit-status",
  "github.reviews",
  "github.pending-review",
  "github.review-comments",
  "github.issue-comments",
  "github.releases",
  "github.release-assets",
  "github.review-audit",
]);

/** A read that continues by a cursor: review threads always, searches and audit windows when offered. */
function continuesByCursor(operation: string, data: GitHubResultRecord): boolean {
  if (operation === "github.review-threads") return true;
  const cursorRead = operation === "github.review-audit" || operation.startsWith("github.search-");
  return cursorRead && data.nextCursor !== undefined;
}

function continuationPointer(
  operation: string,
  data: GitHubResultRecord,
): Readonly<Record<string, string | number>> | undefined {
  if (continuesByCursor(operation, data)) return threadContinuationPointer(data);
  if (isReviewPage(operation)) return reviewContinuationPointer(data);
  const page = gitHubResultCount(data.nextPage);
  // GitHub lists up to 3,000 changed files, 150 pages; every other paged read ends at page 100.
  const last = operation === "github.pull-request-files" ? 150 : 100;
  return PAGED_READS.has(operation) && page !== undefined && page > 1 && page <= last
    ? { page }
    : undefined;
}

function threadContinuationPointer(
  data: GitHubResultRecord,
): { readonly cursor: string } | undefined {
  const cursor = gitHubResultText(data.nextCursor);
  return cursor !== undefined && /^[A-Za-z0-9_+/=-]{1,512}$/u.test(cursor) ? { cursor } : undefined;
}

function reviewContinuationPointer(
  data: GitHubResultRecord,
): { readonly page: number } | undefined {
  const page = gitHubResultCount(data.nextPage);
  return typeof data.pageReference === "string" && page !== undefined && page > 1 && page <= 1000
    ? { page }
    : undefined;
}

function isReviewPage(operation: string): boolean {
  return operation === "github.review-summary" || operation === "github.review-templates";
}

function isPullRequestNumber(value: number | undefined): value is number {
  return value !== undefined && value >= 1 && value <= 2_147_483_647;
}

// A path and a check name are authored text. They are never written into a user-role message; a
// read that used one is continued only through its reference.
function usesAuthoredFilter(args: GitHubResultRecord): boolean {
  const { path, checkName, query } = args;
  return (path !== undefined && path !== "") || checkName !== undefined || query !== undefined;
}

/** These reads are continued only through the stored read: their filters are never retyped. */
function needsReference(operation: string, args: GitHubResultRecord): boolean {
  return isReviewPage(operation) || operation === "github.review-audit" || usesAuthoredFilter(args);
}

function continuationReference(
  exchange: ChatToolExchange,
  pointer: Readonly<Record<string, string | number>>,
): string | undefined {
  // The server-minted invocation names exactly one stored read; a provider's call id may repeat.
  const id = exchange.result?.invocationId;
  const [target] = Object.entries(pointer);
  if (target === undefined || id === undefined || !/^[A-Za-z0-9-]{1,64}$/u.test(id))
    return undefined;
  return `[github-continue:${id}:${target[0]}=${String(target[1])}]`;
}

function retainedFilters(args: GitHubResultRecord): Readonly<Record<string, string | number>> {
  const filters: Record<string, string | number> = {};
  const number = gitHubResultCount(args.number);
  if (isPullRequestNumber(number)) filters.number = number;
  for (const key of ["commit", "base", "head"]) {
    const sha = gitHubResultText(args[key]);
    if (sha !== undefined && /^[a-f0-9]{40}$/iu.test(sha)) filters[key] = sha;
  }
  const state = args.state;
  if (state === "open" || state === "closed" || state === "all") filters.state = state;
  return filters;
}

function readContinuation(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
  repository: string | undefined,
): GitHubReadContinuation | undefined {
  if (repository === undefined) return undefined;
  if (exchange.result?.status !== "completed" && !isGitHubPausedSearchPage(exchange.result))
    return undefined;
  const operation = gitHubResultText(data.operation);
  if (operation === undefined) return undefined;
  const pointer = continuationPointer(operation, data);
  if (pointer === undefined) return undefined;
  const reference = continuationReference(exchange, pointer);
  if (reference === undefined && needsReference(operation, exchange.call.arguments))
    return undefined;
  return {
    operation,
    parameters: { repository, ...retainedFilters(exchange.call.arguments), ...pointer },
    reference,
  };
}

function scopeAddOf(data: GitHubResultRecord): GitHubScopeAdd | undefined {
  if (data.reason !== "repository-outside-scope") return undefined;
  const offered = record(data.scopeAdd);
  const expectedRevision = gitHubResultCount(offered?.expectedRevision);
  const repository = gitHubRepositoryName(offered?.repository);
  if (
    !isGitHubPodId(offered?.podId) ||
    expectedRevision === undefined ||
    expectedRevision === 0 ||
    repository === undefined
  )
    return undefined;
  return { podId: offered.podId, expectedRevision, repository };
}

function matchesReadOperation(
  alias: string,
  canonicalId: string | undefined,
  operation: string,
): boolean {
  const fromDispatcher = alias === "github_read" && canonicalId === "keiko.github.read";
  const direct =
    OPERATION_BY_ALIAS.get(alias) === operation &&
    canonicalId === `keiko.${operation.replaceAll("-", ".")}`;
  return fromDispatcher || direct;
}

/** What a not-supported answer says, by the ledger's grade: when, if ever, Keiko could run it. */
const NOT_SUPPORTED_HINTS: Readonly<Record<string, WidgetMessageKey>> = {
  deferred: "githubResults.notSupportedDeferred",
  "not-planned": "githubResults.notSupportedNotPlanned",
  unavailable: "githubResults.notSupportedUnavailable",
};

function notSupportedHint(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
): WidgetMessageKey | undefined {
  if (data.reason !== "operation-not-supported" || !isGitHubToolExchange(exchange))
    return undefined;
  const grade = gitHubResultText(data.grade);
  return (
    (grade === undefined ? undefined : NOT_SUPPORTED_HINTS[grade]) ??
    "githubResults.notSupportedDeferred"
  );
}

/** What a refused re-run says: access needs the Actions permission, the others are about the run. */
const RERUN_REFUSALS = hintTable({
  "githubChange.rerunPermission": "access-forbidden missing-permission",
  "githubChange.rerunChanged": "pull-request-changed",
  "githubChange.rerunNotCurrent": "run-not-current",
  "githubChange.rerunNotFailed": "invalid-arguments",
  "githubChange.rerunUnknown": "outcome-unknown",
});

/** A re-run asked for no merge: its refusals name the run, never the merge sentence. */
function rerunRefusalHint(data: GitHubResultRecord): WidgetMessageKey | undefined {
  return data.operation === "github.rerun-failed-jobs" && typeof data.reason === "string"
    ? RERUN_REFUSALS.get(data.reason)
    : undefined;
}

function operationTitle(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
): WidgetMessageKey | undefined {
  if (notSupportedHint(exchange, data) !== undefined) return "githubResults.notSupported";
  const operation = data.operation;
  if (typeof operation !== "string") return undefined;
  const canonicalId = exchange.result?.toolRef?.canonicalId;
  const alias = foldToolOperationName(exchange.call.name);
  if (alias === "github_write" && canonicalId === "keiko.github.write")
    return WRITE_LABELS.get(operation);
  if (!matchesReadOperation(alias, canonicalId, operation)) return undefined;
  if (REVIEW_WORKFLOW.has(operation)) return workflowTitle(operation, data);
  return OPERATIONS.get(operation);
}

function workflowTitle(operation: string, data: GitHubResultRecord): WidgetMessageKey | undefined {
  if (data.outcome === "refused") return "githubReview.refused";
  if (data.outcome === "staged") return "githubReview.draft";
  if (data.outcome === "observed") {
    return operation === "github.reply-to-review-comment"
      ? "githubReview.verifiedPreviousReply"
      : "githubReview.verifiedPrevious";
  }
  return OPERATIONS.get(operation);
}

export function gitHubResultTitle(exchange: ChatToolExchange): WidgetMessageKey | undefined {
  const data = record(exchange.result?.data);
  return data === undefined ? undefined : operationTitle(exchange, data);
}

function writeReceipt(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
): Pick<GitHubResultView, "writeReceipt"> {
  if (
    exchange.result?.toolRef?.canonicalId !== "keiko.github.write" ||
    exchange.result.status !== "completed" ||
    data.outcome !== "completed"
  )
    return {};
  const number = gitHubResultCount(data.number);
  const mergeCommit = gitHubResultText(data.sha);
  return {
    writeReceipt: {
      ...(number === undefined ? {} : { number }),
      ...(mergeCommit !== undefined && /^[a-f0-9]{40}$/u.test(mergeCommit) ? { mergeCommit } : {}),
    },
  };
}

function mergeBlockers(data: GitHubResultRecord): Pick<GitHubResultView, "blockers"> {
  if (
    data.operation !== "github.merge-pull-request" ||
    data.reason !== "merge-blocked" ||
    !Array.isArray(data.blockers)
  )
    return {};
  return { blockers: data.blockers.filter(isGitMergeReadinessBlockerCode) };
}

const SEARCH_READS: ReadonlySet<unknown> = new Set([
  "github.search-code",
  "github.search-issues",
  "github.search-pulls",
]);

function searchStatus(
  data: GitHubResultRecord,
): Pick<GitHubResultView, "searchCoverage" | "searchRetrySeconds"> {
  if (!SEARCH_READS.has(data.operation)) return {};
  const searched = gitHubResultCount(data.searchedRepositories);
  const total = gitHubResultCount(data.totalRepositories);
  const wait =
    data.reason === "search-window-limit" ? gitHubResultCount(data.retryAfterSeconds) : undefined;
  return {
    ...(searched !== undefined && total !== undefined && searched <= total
      ? { searchCoverage: { searched, total } }
      : {}),
    ...(wait === undefined ? {} : { searchRetrySeconds: wait }),
  };
}

const ISSUE_READS: ReadonlySet<unknown> = new Set(["github.issue", "github.search-issues"]);
const RELEASE_READS: ReadonlySet<unknown> = new Set([
  "github.release",
  "github.releases",
  "github.release-by-tag",
]);

function counts<Key extends string>(
  source: GitHubResultRecord | undefined,
  keys: readonly Key[],
): Record<Key, number> | undefined {
  const found: Partial<Record<Key, number>> = {};
  for (const key of keys) {
    const value = gitHubResultCount(source?.[key]);
    if (value === undefined) return undefined;
    found[key] = value;
  }
  return found as Record<Key, number>;
}

function reviewerRows(value: unknown): GitHubAuditSummary["reviewers"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = record(entry);
    const login = gitHubResultText(row?.login);
    const numbers = counts(row, ["pulls", "approved", "changesRequested", "commentedOnly"]);
    const dismissed = gitHubResultCount(row?.dismissed) ?? 0;
    return login === undefined || numbers === undefined ? [] : [{ login, ...numbers, dismissed }];
  });
}

function auditTemplates(totals: unknown): GitHubAuditSummary["templates"] {
  return counts(record(totals), ["follows", "lacks", "none"]);
}

/** The window's filters as the audit echoed them. */
function auditFilters(window: GitHubResultRecord): Partial<GitHubAuditSummary> {
  const text = (key: string): { readonly [name: string]: string } => {
    const value = gitHubResultText(window[key]);
    return value === undefined ? {} : { [key]: value };
  };
  return {
    mergedOnly: window.mergedOnly === true,
    ...text("since"),
    ...text("until"),
    ...text("author"),
    ...text("reviewer"),
  };
}

/** The window's counts as the audit computed them, or nothing when the result carries no window. */
function placedByOf(window: GitHubResultRecord): Pick<GitHubAuditSummary, "placedBy"> {
  const placedBy = record(window.dateBasis)?.placedBy;
  return placedBy === "merged_at" || placedBy === "updated_at" ? { placedBy } : {};
}

/** What the counts could not cover: pull requests read in part, not placed, or set aside. */
function auditCaveatCounts(
  window: GitHubResultRecord,
): Pick<GitHubAuditSummary, "reviewsIncomplete" | "reviewerUnknown" | "outsideDecisions"> {
  return {
    reviewsIncomplete: gitHubResultCount(window.reviewsIncomplete) ?? 0,
    reviewerUnknown: gitHubResultCount(window.reviewerUnknown) ?? 0,
    outsideDecisions: gitHubResultCount(window.outsideDecisions) ?? 0,
  };
}

function auditSummary(data: GitHubResultRecord): GitHubAuditSummary | undefined {
  if (data.operation !== "github.review-audit") return undefined;
  const window = record(data.window);
  const base = counts(window, ["pulls", "merged", "notMerged", "scanned"]);
  const decisions = counts(record(window?.decisions), [
    "approved",
    "changesRequested",
    "noApproval",
    "unverified",
  ]);
  if (window === undefined || base === undefined || decisions === undefined) return undefined;
  const templates = auditTemplates(data.totals);
  return {
    ...base,
    complete: window.complete === true,
    decisions,
    reviewers: reviewerRows(window.reviewers),
    reviewersOmitted: gitHubResultCount(window.reviewersOmitted) ?? 0,
    ...placedByOf(window),
    ...auditCaveatCounts(window),
    mergedOnly: false,
    ...auditFilters(window),
    ...(templates === undefined ? {} : { templates }),
  };
}

/** One audited pull request as a card row: its verdict, the template and the sections it lacks. */
function auditItem(pull: GitHubResultRecord): GitHubResultRecord {
  const template = record(pull.template);
  const name = gitHubResultText(template?.name);
  const version = gitHubResultCount(template?.version);
  const lacking = Array.isArray(pull.lacking)
    ? pull.lacking.filter((section): section is string => typeof section === "string")
    : [];
  return {
    number: pull.number,
    auditStatus: pull.status,
    auditLacking: lacking,
    // A windowed audit also says whether the pull request was merged and how it stood then.
    ...(pull.merged === false ? { auditNotMerged: true } : {}),
    ...(typeof pull.decision === "string" ? { auditDecision: pull.decision } : {}),
    // Why a pull request has no verdict, and whether its section names or reviews were cut: the
    // card must not say "follows no template" about a review it could not judge.
    ...(typeof pull.reason === "string" ? { auditReason: pull.reason } : {}),
    auditLackingTruncated: pull.lackingTruncated === true,
    auditTruncated: pull.truncated === true,
    reviewsConsidered: pull.reviewsConsidered,
    ...(name === undefined
      ? {}
      : { auditTemplate: version === undefined ? name : `${name} v${String(version)}` }),
  };
}

/** A release row names its tag and its ID, which a person uses to ask for its publication. */
function releaseItem(item: GitHubResultRecord): GitHubResultRecord {
  return { ...item, releaseTag: item.name, releaseId: item.id };
}

type GitHubCheckOutcome = "failed" | "none" | "incomplete";

/**
 * The connector states `checkCount` only when the count is exact; an incomplete read with a count
 * has lost detail, not failures, so the count stays and the missing detail is named beside it.
 */
function checkOutcome(item: GitHubResultRecord): {
  readonly outcome: GitHubCheckOutcome;
  readonly count?: number;
  readonly detailIncomplete?: true;
} {
  const count = gitHubResultCount(item.checkCount);
  if (count === undefined) return { outcome: "incomplete" };
  return {
    outcome: count > 0 ? "failed" : "none",
    count,
    ...(item.status === "complete" ? {} : { detailIncomplete: true }),
  };
}

function checkLocation(path: unknown, line: unknown): string | undefined {
  const file = gitHubResultText(path);
  const row = gitHubResultCount(line);
  if (file === undefined) return undefined;
  return row === undefined ? file : `${file}:${String(row)}`;
}

/** A row's key parts joined, with the line appended only when the row has one. */
function checkRowId(parts: readonly unknown[], line: unknown): string {
  return (line === undefined ? parts : [...parts, line]).join(":");
}

const CHECK_GAPS = ["left-out", "status", "job-detail", "log"] as const;

function closedGaps(value: unknown): readonly (typeof CHECK_GAPS)[number][] {
  return Array.isArray(value) ? CHECK_GAPS.filter((gap) => value.includes(gap)) : [];
}

/**
 * The failed-check read's own rows: the summary row states the outcome (a count only when the
 * connector knows it exactly), whether detail is missing, and the short commit; an annotation names its file as `path:line`.
 */
function checkFailureItem(item: GitHubResultRecord): GitHubResultRecord {
  if (item.type === "summary") {
    const { outcome, count, detailIncomplete } = checkOutcome(item);
    const sha = gitHubResultText(item.commit);
    // The model's English instruction in `text` is not shown; the closed `gaps` flags are localised.
    return {
      id: "summary",
      checkGaps: closedGaps(item.gaps),
      checkOutcome: outcome,
      ...(count === undefined ? {} : { checkCount: count }),
      ...(detailIncomplete === undefined ? {} : { checkDetailIncomplete: true }),
      ...(sha === undefined ? {} : { shortCommit: sha.slice(0, 7) }),
    };
  }
  const { path, line, ...fields } = item;
  const location = checkLocation(path, line);
  // The row's key: what it is, which run or check run it belongs to, its title, its file and its
  // line: two annotations with one title in one file are told apart by where they point.
  const source = gitHubResultCount(fields.runId) ?? gitHubResultCount(fields.checkRunId);
  const rest =
    fields.id === undefined && source !== undefined
      ? { ...fields, id: checkRowId([fields.type, source, fields.title, path], line) }
      : fields;
  return location === undefined ? rest : { ...rest, location };
}

/** An audit reports its verdicts per pull request rather than as items; each becomes one row. */
function resultItems(data: GitHubResultRecord): GitHubResultRecord[] {
  const audit = data.operation === "github.review-audit";
  const rows = audit ? data.pulls : data.items;
  const items = Array.isArray(rows) ? rows.map(record).filter((item) => item !== undefined) : [];
  if (audit) return items.map(auditItem);
  if (data.operation === "github.check-failures") return items.map(checkFailureItem);
  if (data.operation === "github.release-assets") return items.map(assetItem);
  return RELEASE_READS.has(data.operation) ? items.map(releaseItem) : items;
}

const RATE_LIMITS: ReadonlySet<unknown> = new Set(["primary-rate-limit", "secondary-rate-limit"]);

function rateLimitStatus(
  data: GitHubResultRecord,
): Pick<GitHubResultView, "rateLimitResetAt" | "rateLimitRetrySeconds"> {
  if (!RATE_LIMITS.has(data.reason)) return {};
  const resetAt = gitHubResultCount(data.resetAt);
  const wait = gitHubResultCount(data.retryAfterSeconds);
  return {
    ...(resetAt === undefined ? {} : { rateLimitResetAt: resetAt }),
    ...(wait === undefined ? {} : { rateLimitRetrySeconds: wait }),
  };
}

const HOST_TEXT = /^[\w.:-]{1,255}$/u;

function otherGitHub(
  data: GitHubResultRecord,
  reason: string | undefined,
): Pick<GitHubResultView, "otherGitHubHost" | "otherGitHubLinkHost"> | undefined {
  const host = gitHubResultText(data.podHost);
  if (reason !== "repository-outside-scope" || host === undefined || !HOST_TEXT.test(host))
    return undefined;
  const linkHost = gitHubResultText(data.linkHost);
  return linkHost !== undefined && HOST_TEXT.test(linkHost)
    ? { otherGitHubHost: host, otherGitHubLinkHost: linkHost }
    : { otherGitHubHost: host };
}

/** A release file shows the start of its checksum: enough to compare, short enough to read. */
function assetItem(item: GitHubResultRecord): GitHubResultRecord {
  const digest = gitHubResultText(item.digest);
  if (digest === undefined) return item;
  const shown = digest.length > 19 ? `${digest.slice(0, 19)}…` : digest;
  return { ...item, assetDigest: shown };
}

/** The further pages, the scope a failed read could add, and the release and audit extras. */
function resultExtras(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
): Pick<GitHubResultView, "more" | "scopeAdd" | "notesPreview" | "audit"> {
  const audit = auditSummary(data);
  return {
    more:
      gitHubResultCount(data.nextPage) !== undefined ||
      gitHubResultText(data.nextCursor) !== undefined,
    scopeAdd: exchange.result?.status === "failed" ? scopeAddOf(data) : undefined,
    // Only notes that were generated are a preview; a refused read has nothing to preview.
    ...(data.operation === "github.release-notes" &&
    data.outcome === "succeeded" &&
    exchange.result?.status !== "failed"
      ? { notesPreview: true }
      : {}),
    ...(audit === undefined ? {} : { audit }),
  };
}

function refusalHintOf(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
  reason: string | undefined,
): WidgetMessageKey | undefined {
  return (
    notSupportedHint(exchange, data) ??
    rerunRefusalHint(data) ??
    resultRefusalHint(exchange, reason)
  );
}

/** The read the result really is, when the number asked for named the other kind. */
function foundOperation(data: GitHubResultRecord): unknown {
  if (data.outcome !== "succeeded") return data.operation;
  if (data.numberIs === "issue") return "github.issue";
  return data.numberIs === "pull-request" ? "github.pull-request" : data.operation;
}

export function gitHubResultView(exchange: ChatToolExchange): GitHubResultView | undefined {
  const data = record(exchange.result?.data);
  if (data === undefined) return undefined;
  const asked = operationTitle(exchange, data);
  if (asked === undefined) return undefined;
  const found = foundOperation(data);
  const title = found === data.operation ? asked : (OPERATIONS.get(String(found)) ?? asked);
  const items = resultItems(data);
  const repository = gitHubRepositoryName(data.repository);
  const reason = gitHubResultText(data.reason);
  return {
    title,
    items,
    repository,
    reason,
    refusalHint: refusalHintOf(exchange, data, reason),
    ...otherGitHub(data, reason),
    issue: ISSUE_READS.has(found),
    ...searchStatus(data),
    ...rateLimitStatus(data),
    ...mergeBlockers(data),
    ...writeReceipt(exchange, data),
    trimmed: data.truncated === true,
    incompleteReason: incompleteReason(data.incompleteReason),
    nativeRefused: data.nativeRefused === true,
    hiddenContentCount: gitHubResultCount(data.hiddenContentCount) ?? 0,
    continuation: readContinuation(exchange, data, repository),
    review: reviewResult(data, repository),
    ...resultExtras(exchange, data),
  };
}

function safeGitHubUrl(link: string): URL | undefined {
  if (!URL.canParse(link)) return undefined;
  const url = new URL(link);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    ? url
    : undefined;
}

export function gitHubPullRequestHref(
  item: GitHubResultRecord,
  repository: string | undefined,
  issue = false,
): string | undefined {
  const link = gitHubResultText(item.url);
  const number = gitHubResultCount(item.number);
  if (repository === undefined || link === undefined || number === undefined) return undefined;
  const url = safeGitHubUrl(link);
  const suffix = `/${repository}/${issue ? "issues" : "pull"}/${String(number)}`.toLowerCase();
  return url?.pathname.toLowerCase().endsWith(suffix) === true ? url.toString() : undefined;
}
