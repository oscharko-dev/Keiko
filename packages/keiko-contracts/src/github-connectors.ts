import type { ToolResultEnvelope } from "./governed-tool-catalog.js";
import { isSafeGitRefName } from "./git-repository.js";
import { isRecord } from "./contract-validation-primitives.js";
import { stripUnsafeFormatChars } from "./text-safety.js";
export { MARKDOWN_TEMPLATE_PARSE_ERROR_CODES } from "./markdown-template-format.js";
export {
  githubConnectionEndpoints,
  githubConnectionInputUrl,
  type GitHubConnectionEndpoints,
} from "./github-connection-url.js";
export {
  GIT_DELIVERY_JOURNEY_QUERY,
  type GitDeliveryObservationRead,
} from "./github-delivery-observation.js";

export {
  GITHUB_PULL_REQUEST_TEMPLATE_DEFAULT_NAME,
  GITHUB_PULL_REQUEST_TEMPLATE_DIRECTORIES,
  GITHUB_PULL_REQUEST_TEMPLATE_MAX_BYTES,
  GITHUB_PULL_REQUEST_TEMPLATE_SUPPORTED_NAME,
  assessPullRequestBodyAgainstTemplate,
  isGitHubPullTemplateAdvisory,
  type GitHubPullTemplateAdvisory,
} from "./github-pull-request-template.js";
import {
  isGitHubPullTemplateAdvisory,
  type GitHubPullTemplateAdvisory,
} from "./github-pull-request-template.js";

export {
  GITHUB_REVIEW_LANGUAGES,
  GITHUB_REVIEW_TEMPLATE_DIRECTORY,
  GITHUB_REVIEW_TEMPLATE_BYTES_MAX,
  GITHUB_REVIEW_TEMPLATE_MARKER,
  describeGitHubTemplateParseErrors,
  isGitHubReviewTemplateDocument,
  isGitHubReviewTemplateDirectory,
  mentionsGitHubReviewTemplateMarker,
  normalizeGitHubReviewHeading,
  parseGitHubReviewTemplate,
  readMarkdownH2Sections,
  type GitHubReviewLanguage,
  type GitHubReviewTemplate,
  type GitHubReviewTemplateParseResult,
  type GitHubReviewTemplateSection,
  type GitHubTemplateParseError,
} from "./github-review-template.js";
export {
  GITHUB_REVIEW_PROVENANCE_LINE_MAX,
  GITHUB_REVIEW_PROVENANCE_PREFIX,
  gitHubReviewLines,
  readGitHubReviewProvenance,
  type GitHubReviewProvenance,
} from "./github-review-provenance.js";

export type GitHubDeployment = "github-com" | "enterprise-cloud" | "enterprise-server";
export const MAX_GITHUB_POD_REPOSITORIES = 50;

export const GITHUB_REVIEW_EVENTS = ["COMMENT", "APPROVE", "REQUEST_CHANGES"] as const;
export type GitHubReviewEvent = (typeof GITHUB_REVIEW_EVENTS)[number];
/** The explicit verdict chosen on a staged draft card. The server still requires confirmation. */
export interface GitHubReviewPublicationChoice {
  readonly draftId: string;
  readonly digest: string;
  readonly event: GitHubReviewEvent;
}

export function isGitHubReviewPublicationChoice(
  value: unknown,
): value is GitHubReviewPublicationChoice {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false;
  const { draftId, digest, event } = value;
  return (
    typeof draftId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/u.test(draftId) &&
    typeof digest === "string" &&
    /^[a-f0-9]{64}$/u.test(digest) &&
    REVIEW_EVENTS.has(event)
  );
}

export const GITHUB_REVIEW_BODY_MAX = 65_536;
/**
 * A runaway-loop backstop, not a GitHub limit: GitHub's "Create a review for a pull request"
 * documents no maximum for the `comments` array. The count stays bounded only because every
 * comment is verified against the diff, listed in the exact confirmation document and read back
 * in pages of at most 100 (one sequential request each, under GitHub's secondary rate limit), so
 * a loop that keeps adding anchors must end. It is far above any review a person can read; memory
 * is bounded separately by the per-comment body bound. The former 512 ended healthy reviews.
 */
export const GITHUB_REVIEW_INLINE_MAX = 4096;

export interface GitHubReviewInlineComment {
  readonly path: string;
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
  readonly body: string;
  /** First line of a multi-line comment; `line` is its last. Present only together with `startSide`. */
  readonly startLine?: number;
  readonly startSide?: "LEFT" | "RIGHT";
}

export interface GitHubReviewReplyTarget {
  readonly id: number;
  readonly author: string;
  readonly path: string;
  readonly line: number | null;
  readonly excerpt: string;
  readonly excerptTruncated?: true;
  readonly bodyDigest?: string;
}

export interface GitHubReviewBase {
  readonly sha: string;
  readonly ref: string;
}

export interface GitHubReviewConfirmation {
  readonly repository: string;
  readonly repositoryId: number;
  readonly number: number;
  readonly head: string;
  readonly base?: GitHubReviewBase;
  readonly event: GitHubReviewEvent;
  readonly body: string;
  readonly comments: readonly GitHubReviewInlineComment[];
  readonly digest: string;
  readonly replyTo?: GitHubReviewReplyTarget;
}

export const GITHUB_EVERYDAY_WRITE_OPERATIONS = [
  "github.create-issue",
  "github.update-issue",
  "github.comment-issue",
  "github.create-pull-request",
  "github.update-pull-request",
  "github.mark-ready",
  "github.request-reviewers",
  "github.remove-reviewers",
  "github.create-branch",
  "github.delete-branch",
  "github.resolve-thread",
  "github.reopen-thread",
  "github.merge-pull-request",
  "github.create-release",
  "github.publish-release",
  "github.rerun-failed-jobs",
] as const;
export type GitHubEverydayWriteOperation = (typeof GITHUB_EVERYDAY_WRITE_OPERATIONS)[number];

/** GitHub atomically checks headSha during dispatch. The host re-reads baseRef, baseSha and
 * readiness immediately before merging, and verifies the native merged PR and commit afterward. */
export interface GitHubMergeConfirmation {
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRef: string;
  readonly strategy: "merge-commit" | "squash" | "rebase";
}
/**
 * What a re-run starts, as GitHub reports the run just before the card: the workflow's name, the
 * event that started it, the attempt it is on and the commit it ran at. The run id itself is an
 * argument of the action, so the card can say which workflow it names.
 */
export interface GitHubRerunConfirmation {
  readonly workflow: string;
  readonly event: string;
  readonly attempt: number;
  readonly head: string;
}
export const GITHUB_RERUN_WORKFLOW_MAX = 200;
const POD_SEARCH_OPERATIONS: ReadonlySet<unknown> = new Set([
  "github.search-issues",
  "github.search-pulls",
  "github.search-code",
]);
/** The sole failed GitHub read with a resumable cursor. The provider rechecks the fingerprint against the current Pod and saved query. */
export function isGitHubPausedSearchPage(result: ToolResultEnvelope | undefined): boolean {
  if (
    result?.status !== "failed" ||
    result.reason !== "provider-reported-error" ||
    result.toolRef?.canonicalId !== "keiko.github.read"
  )
    return false;
  return isResumablePodSearch(result.data);
}

function isResumablePodSearch(value: unknown): boolean {
  if (!isRecord(value) || !POD_SEARCH_OPERATIONS.has(value.operation)) return false;
  return (
    value.reason === "search-window-limit" &&
    value.truncated === true &&
    typeof value.nextCursor === "string" &&
    /^pod-[a-f0-9]{32}-\d{1,4}-[1-9]\d{0,2}$/u.test(value.nextCursor)
  );
}

/** Private identity used to recheck a confirmed GitHub creation without dispatching it twice. */
export interface GitHubCreationReceipt {
  readonly id: number;
  readonly number: number;
}

export interface GitHubIssueRemovals {
  readonly removedLabels?: readonly string[];
  readonly removedAssignees?: readonly string[];
  readonly removedMilestone?: number;
  readonly removedMilestoneTitle?: string;
}

function removedNames(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every((name: unknown) => typeof name === "string" && reviewTextFits(name, 100))
  );
}

export function isGitHubIssueRemovals(value: unknown): value is GitHubIssueRemovals {
  if (!isRecord(value)) return false;
  if (value.removedMilestoneTitle !== undefined && !positiveReviewCount(value.removedMilestone))
    return false;
  return Object.entries(value).every(([key, field]) => {
    if (key === "removedMilestoneTitle") return reviewTextFits(field, 100);
    if (key === "removedMilestone") return positiveReviewCount(field);
    return (key === "removedLabels" || key === "removedAssignees") && removedNames(field);
  });
}

/** The most release-note characters a publish card shows; longer notes are marked as shortened. */
export const GITHUB_RELEASE_NOTES_PREVIEW_MAX = 8000;
const GITHUB_RELEASE_TITLE_MAX = 1000;
/** The most attached files a publish card names; it counts the rest. */
export const GITHUB_RELEASE_ASSETS_PREVIEW_MAX = 20;
const GITHUB_RELEASE_ASSET_NAME_MAX = 255;

/** A file publishing makes downloadable, as the card names it. */
export interface GitHubReleaseAssetPreview {
  readonly name: string;
  readonly size: number;
}

/**
 * The draft release a person approves publishing, as it becomes public: identity, tag, the commit
 * the tag names, title, pre-release flag and notes as read.
 */
export interface GitHubReleaseConfirmation {
  readonly id: number;
  readonly tag: string;
  readonly target: string;
  /** The commit the published tag names: where the tag already is, or the target's head now. */
  readonly commit: string;
  readonly tagExists: boolean;
  readonly title: string;
  readonly prerelease: boolean;
  /** The release notes, at most `GITHUB_RELEASE_NOTES_PREVIEW_MAX` characters of them. */
  readonly body: string;
  readonly bodyTruncated: boolean;
  /** The files publishing makes downloadable, at most `GITHUB_RELEASE_ASSETS_PREVIEW_MAX` of them. */
  readonly assets: readonly GitHubReleaseAssetPreview[];
  /** How many files the draft carries in all. */
  readonly assetCount: number;
  /** GitHub makes a published release that is not a pre-release the repository's latest one. */
  readonly becomesLatest: boolean;
}

/** The files a publish card names: the first ones by ID up to the bound, and how many there are. */
export function gitHubReleaseAssetsPreview(
  assets: readonly { readonly name: string; readonly size: number }[],
): { readonly assets: readonly GitHubReleaseAssetPreview[]; readonly assetCount: number } {
  return {
    assets: assets
      .slice(0, GITHUB_RELEASE_ASSETS_PREVIEW_MAX)
      .map(({ name, size }) => ({ name, size })),
    assetCount: assets.length,
  };
}

/** The notes a publish card shows: whole, or cut at the bound without splitting a character. */
export function gitHubReleaseNotesPreview(body: string): {
  readonly body: string;
  readonly bodyTruncated: boolean;
} {
  if (body.length <= GITHUB_RELEASE_NOTES_PREVIEW_MAX) return { body, bodyTruncated: false };
  // A code point above U+FFFF here starts at the last kept unit, so its second unit would be cut;
  // a lone high surrogate is dropped the same way.
  const last = body.codePointAt(GITHUB_RELEASE_NOTES_PREVIEW_MAX - 1) ?? 0;
  const end =
    GITHUB_RELEASE_NOTES_PREVIEW_MAX - Number(last > 0xffff || (last >= 0xd800 && last <= 0xdbff));
  return { body: body.slice(0, end), bodyTruncated: true };
}

/** The transcript carries the exact action arguments. This preview adds the server-resolved target. */
export interface GitHubMutationConfirmation {
  readonly operation: GitHubEverydayWriteOperation;
  readonly repository: string;
  readonly repositoryId: number;
  readonly merge?: GitHubMergeConfirmation;
  readonly branchDeletion?: { readonly headSha: string; readonly openPullCount: number };
  readonly release?: GitHubReleaseConfirmation;
  /** A draft release whose notes are the notes Keiko generated and showed (a computed fact). */
  readonly notesGenerated?: true;
  readonly issueRemovals?: GitHubIssueRemovals;
  /** Only a re-run of failed jobs: the run it starts, read from GitHub for the card. */
  readonly rerun?: GitHubRerunConfirmation;
  /** Only a pull request creation: whether its body keeps the repository template's headings. */
  readonly pullTemplate?: GitHubPullTemplateAdvisory;
}

const WRITE_OPERATIONS: ReadonlySet<unknown> = new Set(GITHUB_EVERYDAY_WRITE_OPERATIONS);
const MERGE_STRATEGIES: ReadonlySet<unknown> = new Set(["merge-commit", "squash", "rebase"]);

/** Connector deployments include enterprise-managed owners containing an underscore. */
export function isGitHubConnectorRepositorySlug(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 164) return false;
  const match = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\/([A-Za-z0-9._-]{1,100})$/u.exec(value);
  const name = match?.[1];
  return (
    name !== undefined && name !== "." && name !== ".." && !name.toLowerCase().endsWith(".git")
  );
}

export function isGitHubBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "HEAD" &&
    !value.startsWith("refs/") &&
    isSafeGitRefName(value)
  );
}

export function isGitHubEverydayWriteOperation(
  value: unknown,
): value is GitHubEverydayWriteOperation {
  return WRITE_OPERATIONS.has(value);
}

function isMergeConfirmation(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 5) return false;
  return (
    positiveReviewCount(value.number) &&
    typeof value.headSha === "string" &&
    /^[a-f0-9]{40}$/u.test(value.headSha) &&
    typeof value.baseSha === "string" &&
    /^[a-f0-9]{40}$/u.test(value.baseSha) &&
    isGitHubBranchName(value.baseRef) &&
    MERGE_STRATEGIES.has(value.strategy)
  );
}

function isRerunWorkflowName(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= GITHUB_RERUN_WORKFLOW_MAX &&
    // Any pull request author names a workflow: no control or format character (bidi, zero-width)
    // may reach the approval card.
    !/[\p{Cc}\p{Cf}]/u.test(value) &&
    stripUnsafeFormatChars(value) === value
  );
}

function isRerunConfirmation(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 &&
    isRerunWorkflowName(value.workflow) &&
    typeof value.event === "string" &&
    /^[a-z_]{1,64}$/u.test(value.event) &&
    positiveReviewCount(value.attempt) &&
    typeof value.head === "string" &&
    /^[a-f0-9]{40}$/u.test(value.head)
  );
}

function isBranchDeletionConfirmation(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    typeof value.headSha === "string" &&
    /^[a-f0-9]{40}$/u.test(value.headSha) &&
    typeof value.openPullCount === "number" &&
    Number.isSafeInteger(value.openPullCount) &&
    value.openPullCount >= 0
  );
}
function textWithin(value: unknown, limit: number): boolean {
  return typeof value === "string" && value.length <= limit;
}

/** Which release is published, at which commit. */
function releaseIdentityFits(value: Record<string, unknown>): boolean {
  return (
    positiveReviewCount(value.id) &&
    isGitHubBranchName(value.tag) &&
    reviewTextFits(value.target, 255) &&
    typeof value.commit === "string" &&
    /^[a-f0-9]{40}$/u.test(value.commit) &&
    typeof value.tagExists === "boolean"
  );
}

/** What the published release says. */
function releaseTextFits(value: Record<string, unknown>): boolean {
  return (
    textWithin(value.title, GITHUB_RELEASE_TITLE_MAX) &&
    typeof value.prerelease === "boolean" &&
    textWithin(value.body, GITHUB_RELEASE_NOTES_PREVIEW_MAX) &&
    typeof value.bodyTruncated === "boolean"
  );
}

function isReleaseAssetPreview(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    reviewTextFits(value.name, GITHUB_RELEASE_ASSET_NAME_MAX) &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0
  );
}

/** The files the card names are the first of all of them, up to the bound. */
function releaseAssetsFit(value: Record<string, unknown>): boolean {
  const { assets, assetCount } = value;
  if (typeof assetCount !== "number" || !Number.isSafeInteger(assetCount) || assetCount < 0)
    return false;
  return (
    Array.isArray(assets) &&
    assets.length === Math.min(assetCount, GITHUB_RELEASE_ASSETS_PREVIEW_MAX) &&
    assets.every(isReleaseAssetPreview) &&
    value.becomesLatest === (value.prerelease === false)
  );
}

function isReleaseConfirmation(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 12 &&
    releaseIdentityFits(value) &&
    releaseTextFits(value) &&
    releaseAssetsFit(value)
  );
}
function validIssueRemovalPreview(value: Record<string, unknown>): boolean {
  return (
    value.issueRemovals === undefined ||
    (value.operation === "github.update-issue" && isGitHubIssueRemovals(value.issueRemovals))
  );
}

function validPullTemplatePreview(value: Record<string, unknown>): boolean {
  return (
    value.pullTemplate === undefined ||
    (value.operation === "github.create-pull-request" &&
      isGitHubPullTemplateAdvisory(value.pullTemplate))
  );
}

export function isGitHubMutationConfirmation(value: unknown): value is GitHubMutationConfirmation {
  if (!isRecord(value) || !isGitHubEverydayWriteOperation(value.operation)) return false;
  if (
    !isGitHubConnectorRepositorySlug(value.repository) ||
    !positiveReviewCount(value.repositoryId)
  )
    return false;
  if (!validIssueRemovalPreview(value) || !validPullTemplatePreview(value)) return false;
  return hasExactPreview(value);
}

const KEYED_PREVIEWS: Readonly<
  Record<string, { readonly key: string; readonly valid: (value: unknown) => boolean }>
> = {
  "github.merge-pull-request": { key: "merge", valid: isMergeConfirmation },
  "github.delete-branch": { key: "branchDeletion", valid: isBranchDeletionConfirmation },
  "github.publish-release": { key: "release", valid: isReleaseConfirmation },
  "github.rerun-failed-jobs": { key: "rerun", valid: isRerunConfirmation },
};

/** Each operation with a server-resolved target carries exactly that preview and no other. */
function hasExactPreview(value: Record<string, unknown>): boolean {
  const count = Object.keys(value).length;
  const operation = String(value.operation);
  if (Object.hasOwn(KEYED_PREVIEWS, operation)) {
    const keyed = KEYED_PREVIEWS[operation];
    return count === 4 && keyed?.valid(value[keyed.key]) === true;
  }
  if (value.operation === "github.create-release")
    return (
      count === 3 + Number(value.notesGenerated !== undefined) &&
      (value.notesGenerated === undefined || value.notesGenerated === true)
    );
  return hasOptionalPreviewCount(value, count);
}

function hasOptionalPreviewCount(value: Record<string, unknown>, count: number): boolean {
  return (
    count ===
    3 + Number(value.issueRemovals !== undefined) + Number(value.pullTemplate !== undefined)
  );
}

const REVIEW_EVENTS: ReadonlySet<unknown> = new Set(GITHUB_REVIEW_EVENTS);

function positiveReviewCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function reviewTextFits(value: unknown, limit: number): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

export function isGitHubReviewBody(value: unknown): value is string {
  if (typeof value !== "string" || !reviewTextFits(value, GITHUB_REVIEW_BODY_MAX * 2)) return false;
  return (
    value.length <= GITHUB_REVIEW_BODY_MAX || Array.from(value).length <= GITHUB_REVIEW_BODY_MAX
  );
}

function validReviewReplyTarget(value: unknown): boolean {
  if (!isRecord(value) || !validReplyExcerptShape(value)) return false;
  return (
    positiveReviewCount(value.id) &&
    reviewTextFits(value.author, 128) &&
    reviewTextFits(value.path, 1024) &&
    (value.line === null || positiveReviewCount(value.line))
  );
}

function validReplyExcerptShape(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value).length;
  const truncated = value.excerptTruncated;
  const digest = value.bodyDigest;
  return (
    keys === 5 + Number(truncated !== undefined) + Number(digest !== undefined) &&
    (truncated === undefined || truncated === true) &&
    (digest === undefined || (typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest))) &&
    typeof value.excerpt === "string" &&
    value.excerpt.length <= 640
  );
}

function validInlineRange(value: Record<string, unknown>): boolean {
  const { startLine, startSide } = value;
  if (startLine === undefined || startSide === undefined)
    return startLine === undefined && startSide === undefined;
  return (
    positiveReviewCount(startLine) &&
    (startSide === "LEFT" || startSide === "RIGHT") &&
    (startSide !== value.side || Number(startLine) < Number(value.line))
  );
}

function validInlineComment(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 + (value.startLine === undefined ? 0 : 2) &&
    reviewTextFits(value.path, 1024) &&
    positiveReviewCount(value.line) &&
    (value.side === "LEFT" || value.side === "RIGHT") &&
    isGitHubReviewBody(value.body) &&
    validInlineRange(value)
  );
}

function reviewTargetValid(value: Record<string, unknown>): boolean {
  return (
    (value.replyTo === undefined ||
      (value.event === "COMMENT" && validReviewReplyTarget(value.replyTo))) &&
    isGitHubConnectorRepositorySlug(value.repository) &&
    positiveReviewCount(value.repositoryId) &&
    positiveReviewCount(value.number) &&
    typeof value.head === "string" &&
    /^[a-f0-9]{40}$/u.test(value.head) &&
    REVIEW_EVENTS.has(value.event)
  );
}

function reviewBaseValid(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      Object.keys(value).length === 2 &&
      typeof value.sha === "string" &&
      /^[a-f0-9]{40}$/u.test(value.sha) &&
      reviewTextFits(value.ref, 1024))
  );
}

export function isGitHubReviewConfirmation(value: unknown): value is GitHubReviewConfirmation {
  return (
    isRecord(value) &&
    Object.keys(value).length ===
      8 + Number(value.replyTo !== undefined) + Number(value.base !== undefined) &&
    reviewTargetValid(value) &&
    reviewBaseValid(value.base) &&
    isGitHubReviewBody(value.body) &&
    typeof value.digest === "string" &&
    /^[a-f0-9]{64}$/u.test(value.digest) &&
    Array.isArray(value.comments) &&
    value.comments.length <= GITHUB_REVIEW_INLINE_MAX &&
    value.comments.every(validInlineComment)
  );
}

export const GITHUB_CONNECTION_FAILURE_REASONS = [
  "access-forbidden",
  "credential-reflected",
  "github-unavailable",
  "invalid-or-expired-token",
  "ip-allow-list-blocked",
  "missing-permission",
  "not-github-api",
  "primary-rate-limit",
  "redirect-refused",
  "repository-unavailable",
  "secondary-rate-limit",
  "sso-authorization-required",
  "target-refused",
  "tls-untrusted",
  "unreachable",
  "unsupported-enterprise-server",
] as const;
export type GitHubConnectionFailureReason = (typeof GITHUB_CONNECTION_FAILURE_REASONS)[number];
export const GITHUB_REPOSITORY_PERMISSIONS = [
  "actions",
  "checks",
  "contents",
  "issues",
  "metadata",
  "pull_requests",
  "statuses",
] as const;
export type GitHubRepositoryPermission = (typeof GITHUB_REPOSITORY_PERMISSIONS)[number];

export type GitHubConnectionVerificationFailure =
  | {
      readonly status: "failed";
      readonly reason: Exclude<
        GitHubConnectionFailureReason,
        | "missing-permission"
        | "primary-rate-limit"
        | "secondary-rate-limit"
        | "repository-unavailable"
      >;
    }
  | {
      readonly status: "failed";
      readonly reason: "missing-permission";
      readonly permissions: readonly GitHubRepositoryPermission[];
    }
  | {
      readonly status: "failed";
      readonly reason: "primary-rate-limit";
      readonly resetAt?: number;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly status: "failed";
      readonly reason: "secondary-rate-limit";
      readonly retryAfterSeconds?: number;
    };

export type GitHubConnectionFailure =
  | GitHubConnectionVerificationFailure
  | { readonly status: "failed"; readonly reason: "repository-unavailable" };

export type GitHubPermissionObservation =
  | { readonly state: "not-yet-verified" }
  | { readonly state: "classic-scopes-observed"; readonly scopes: readonly string[] };

export interface GitHubConnectionView {
  readonly id: string;
  readonly generation: number;
  readonly baseUrl: string;
  readonly deployment: GitHubDeployment;
  readonly accountLogin: string;
  readonly permissions: GitHubPermissionObservation;
  readonly verifiedAt: number;
  readonly expiresAt?: string;
  readonly serverVersion?: string;
}

export interface GitHubConnectionListResponse {
  readonly connections: readonly GitHubConnectionView[];
}

export type GitHubConnectionSaveResponse =
  | GitHubConnectionVerificationFailure
  | { readonly status: "saved"; readonly connection: GitHubConnectionView };

export function isGitHubPodId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  );
}

export interface GitHubConnectionIdentity {
  readonly id: string;
  readonly generation: number;
}

export interface GitHubRepositoryIdentity {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubPodRepository extends GitHubRepositoryIdentity {
  readonly permissions: {
    readonly metadata: "verified-read";
    readonly pull_requests: "verified-read";
    readonly contents: "not-yet-verified";
    readonly checks: "not-yet-verified";
    readonly statuses: "not-yet-verified";
    readonly pullRequestWrite: "not-yet-verified";
  };
}

export type GitHubPodTemplateSource = { readonly directory?: string } & (
  | { readonly kind: "repository" }
  | { readonly kind: "organization-repository"; readonly repositoryId: number }
);

export interface GitHubPodSelection {
  readonly connection: GitHubConnectionIdentity;
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly defaultRepositoryId: number;
  readonly templateSource?: GitHubPodTemplateSource;
}

export interface GitHubPodCreateRequest extends GitHubPodSelection {
  readonly displayName: string;
}

export type GitHubPodUpdateRequest = {
  readonly expectedRevision: number;
  readonly displayName?: string;
} & (GitHubPodSelection | { readonly connection?: never });

export interface GitHubPodView {
  readonly id: string;
  readonly displayName: string;
  /** Advances for every saved change, including a rename. */
  readonly revision: number;
  /** Advances when the selected connection, repositories, default or template source changes. */
  readonly generation: number;
  readonly connection: GitHubConnectionIdentity;
  readonly connectionCurrent: boolean;
  readonly repositories: readonly GitHubPodRepository[];
  readonly defaultRepositoryId: number;
  readonly templateSource: GitHubPodTemplateSource;
  /**
   * A token replacement of this Pod's connection paused before every Pod was decided. It can go
   * on without the token being entered again.
   */
  readonly rotation?: {
    readonly moved: number;
    readonly total: number;
    /** The durable replacement this is: going on with it or ending it names it. */
    readonly operation: string;
  };
}

export interface GitHubPodListResponse {
  readonly pods: readonly GitHubPodView[];
}

export type GitHubPodSaveResponse =
  GitHubConnectionFailure | { readonly status: "saved"; readonly pod: GitHubPodView };

/** Replaces the token of every Pod of one connection in a single server-owned step. */
export interface GitHubTokenRotationRequest {
  /** The generation of the connection whose token is replaced. */
  readonly generation: number;
  readonly token: string;
  /**
   * Names one attempt. A repeat with the same key resumes that attempt or returns its outcome and
   * never stores a second token for it.
   */
  readonly key: string;
}

export type GitHubTokenRotationResponse =
  /** Nothing was stored: the new token itself was refused. */
  | GitHubConnectionFailure
  /**
   * Nothing is kept: the new token belongs to another GitHub account than the one it would
   * replace. A Pod keeps the account it reads as.
   */
  | { readonly status: "refused"; readonly reason: "different-account" }
  | {
      /**
       * `finished` is terminal: a repeat is answered with the same result and changes nothing.
       * `paused` stopped before every Pod was decided, for instance at GitHub's request limit,
       * and can go on with the token it stored.
       */
      readonly status: "finished" | "paused";
      /** The Pods that now use the new token. */
      readonly moved: number;
      /** The Pods that used the replaced connection when the rotation started. */
      readonly total: number;
      /** Why the rotation paused, or why a Pod stayed on the previous token. */
      readonly refusal?: GitHubConnectionFailure;
      /** A stored token no Pod uses any more could not be deleted and is left behind. */
      readonly unusedConnectionKept: boolean;
    };

export interface GitHubPodAddRepositoryRequest {
  readonly expectedRevision: number;
  readonly repository: string;
}

export type GitHubRepositoryPageRefusal =
  "authorization-changed" | "connection-changed" | "invalid-arguments";

export type GitHubRepositoryPageFailure =
  | GitHubConnectionFailure
  | { readonly status: "failed"; readonly reason: GitHubRepositoryPageRefusal };

export type GitHubRepositoryPageResponse =
  | GitHubRepositoryPageFailure
  | {
      readonly status: "listed";
      readonly repositories: readonly GitHubRepositoryIdentity[];
      readonly nextPage?: number;
    };

/**
 * One repository a person named by `owner/name`, proven with the connection's token: it exists,
 * the token reads it and its pull requests. A Pod form selects it without paging the account.
 */
export type GitHubRepositoryLookupResponse =
  | GitHubRepositoryPageFailure
  | { readonly status: "found"; readonly repository: GitHubRepositoryIdentity };
