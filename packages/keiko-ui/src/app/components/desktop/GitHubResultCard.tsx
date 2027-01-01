"use client";
import { useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "@/lib/api-shared-primitives";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  addGitHubPodRepository,
  listGitHubPods,
  notifyGitHubConnectorsChanged,
} from "@/lib/github-pods-api";
import { requestCodingAppSessionReinspection } from "@/lib/coding-app-session-client";
import { bffRequestErrorKind } from "@/lib/http";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import {
  gitHubPullRequestHref,
  gitHubResultCount,
  gitHubResultText,
  type GitHubAuditSummary,
  type GitHubResultRecord,
  type GitHubResultView,
  type GitHubReadContinuation,
  type GitHubScopeAdd,
} from "./github-result-view";
import { formatGitHubResetTime } from "./widgets/panels/githubFailureMessage";
import { CopyFrame } from "./copy/CopyButton";
import styles from "./JiraChatTools.module.css";
import githubStyles from "./GitHubResults.module.css";
import {
  useOptionalChatSessionActions,
  useOptionalChatSessionCatalog,
} from "./context/ChatSessionContext";
import { GitHubDiffDialog, type GitHubDiffSubject } from "./GitHubDiffDialog";

const ITEM_COUNTS: readonly (readonly [string, WidgetMessageKey])[] = [
  ["fileCount", "githubResults.fileCount"],
  ["commentCount", "githubResults.commentCount"],
  ["reviewCommentCount", "githubResults.reviewCommentCount"],
  ["commitCount", "githubResults.commitCount"],
  ["additions", "githubResults.additions"],
  ["deletions", "githubResults.deletions"],
  ["byteCount", "githubResults.byteCount"],
  ["line", "githubResults.line"],
];

const STATES = new Map<string, WidgetMessageKey>([
  ["open", "githubResults.open"],
  ["closed", "githubResults.closed"],
  ["success", "githubResults.passed"],
  ["failure", "githubResults.failed"],
  ["error", "githubResults.failed"],
  ["cancelled", "githubResults.cancelled"],
  ["timed_out", "githubResults.timedOut"],
  ["pending", "githubResults.pending"],
  ["queued", "githubResults.pending"],
  ["in_progress", "githubResults.inProgress"],
  ["completed", "githubResults.completed"],
  ["skipped", "githubResults.skipped"],
  ["neutral", "githubResults.neutral"],
  ["approved", "githubResults.approved"],
  ["changes_requested", "githubResults.changesRequested"],
  ["commented", "githubResults.commented"],
  ["dismissed", "githubResults.dismissed"],
  ["prerelease", "githubResults.prerelease"],
  ["published", "githubResults.published"],
]);

type Translate = ReturnType<typeof useOptionalWidgetTranslate>;

/** Counts whose phrase changes for exactly one: the singular wording, by the plural key. */
const SINGULAR_PHRASES = {
  "githubResults.byteCount": "githubResults.byteCountOne",
  "githubResults.auditSummaryPulls": "githubResults.auditSummaryPullsOne",
  "githubResults.auditReviewer": "githubResults.auditReviewerOne",
  "githubResults.auditReviewersMore": "githubResults.auditReviewersMoreOne",
  "githubResults.auditPartial": "githubResults.auditPartialOne",
  "githubResults.auditReviewsIncomplete": "githubResults.auditReviewsIncompleteOne",
  "githubResults.auditReviewerUnknown": "githubResults.auditReviewerUnknownOne",
  "githubResults.auditOutsideDecisions": "githubResults.auditOutsideDecisionsOne",
  "githubResults.rateLimitRetry": "githubResults.rateLimitRetryOne",
  "githubResults.searchWait": "githubResults.searchWaitOne",
  "githubResults.searchCoverage": "githubResults.searchCoverageOne",
  "githubResults.auditTemplatesFollows": "githubResults.auditTemplatesFollowsOne",
  "githubResults.auditTemplatesLacks": "githubResults.auditTemplatesLacksOne",
  "githubResults.auditTemplatesNone": "githubResults.auditTemplatesNoneOne",
} as const satisfies Readonly<Record<string, WidgetMessageKey>>;

/** The phrase for `count`: its singular wording for one, the plural wording otherwise. */
function countPhrase(
  t: Translate,
  key: keyof typeof SINGULAR_PHRASES,
  count: number,
  values: Readonly<Record<string, string | number>>,
): string {
  return t(count === 1 ? SINGULAR_PHRASES[key] : key, values);
}

/** A release names its tag and ID, and a draft says when it is to be a pre-release. */
function releaseFacts(item: GitHubResultRecord, t: Translate): string[] {
  const tag = gitHubResultText(item.releaseTag);
  const id = gitHubResultText(item.releaseId);
  return [
    ...(tag === undefined ? [] : [t("githubResults.releaseTag", { value: tag })]),
    ...(id === undefined ? [] : [t("githubResults.releaseId", { value: id })]),
    ...(item.draft === true && item.prerelease === true ? [t("githubResults.prerelease")] : []),
  ];
}

/** The only reasons that establish that a pull request's reviews follow no review template. */
const NO_TEMPLATE_REASONS: ReadonlySet<unknown> = new Set([
  "no-template-recorded",
  "no-provenance",
]);

function noneVerdict(item: GitHubResultRecord, t: Translate): string {
  if (item.auditReason === "no-reviews") return t("githubResults.auditNoReviews");
  // Every other reason, an unknown one included, means the audit could not judge the reviews.
  return NO_TEMPLATE_REASONS.has(item.auditReason)
    ? t("githubResults.auditNone")
    : t("githubResults.auditUnjudged");
}

/** Sections only out of order leave no section name; names cut for size are not reordering. */
function lacksVerdict(item: GitHubResultRecord, template: string, t: Translate): string {
  const lacking = Array.isArray(item.auditLacking) ? item.auditLacking : [];
  const cut = item.auditLackingTruncated === true;
  if (lacking.length === 0)
    return cut
      ? t("githubResults.auditLacksUnnamed", { template })
      : t("githubResults.auditReordered", { template });
  const sections = `${lacking.join(", ")}${cut ? ", …" : ""}`;
  return t("githubResults.auditLacks", { template, sections });
}

const AUDIT_ROWS: Readonly<Record<string, WidgetMessageKey>> = {
  approved: "githubResults.auditRowApproved",
  "changes-requested": "githubResults.auditRowChanges",
  "no-approval": "githubResults.auditRowNone",
  unverified: "githubResults.auditRowUnverified",
};

/** How a pull request of an audit window stood when it was merged, or that it was not merged. */
function auditDecision(item: GitHubResultRecord, t: Translate): string | undefined {
  if (item.auditNotMerged === true) return t("githubResults.auditRowNotMerged");
  const key = typeof item.auditDecision === "string" ? AUDIT_ROWS[item.auditDecision] : undefined;
  return key === undefined ? undefined : t(key);
}

function auditVerdict(item: GitHubResultRecord, t: Translate): string {
  const template = gitHubResultText(item.auditTemplate) ?? "";
  if (item.auditStatus === "follows") return t("githubResults.auditFollows", { template });
  if (item.auditStatus === "lacks") return lacksVerdict(item, template, t);
  return noneVerdict(item, t);
}

/** The audit's verdict for one pull request, how many reviews were audited, and what was cut. */
function AuditVerdict({ item }: { readonly item: GitHubResultRecord }): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (typeof item.auditStatus !== "string") return null;
  const reviews = gitHubResultCount(item.reviewsConsidered);
  const parts = [
    auditDecision(item, t),
    auditVerdict(item, t),
    ...(reviews === undefined ? [] : [t("githubResults.auditReviews", { count: reviews })]),
    ...(item.auditTruncated === true ? [t("githubResults.auditIncomplete")] : []),
  ];
  return <p>{parts.filter((part) => part !== undefined).join(" · ")}</p>;
}

function auditFilters(audit: GitHubAuditSummary, t: Translate): string {
  return [
    audit.since === undefined
      ? undefined
      : t("githubResults.auditFilterSince", { value: audit.since }),
    audit.until === undefined
      ? undefined
      : t("githubResults.auditFilterUntil", { value: audit.until }),
    audit.mergedOnly ? t("githubResults.auditFilterMergedOnly") : undefined,
    audit.author === undefined
      ? undefined
      : t("githubResults.auditFilterAuthor", { value: audit.author }),
    audit.reviewer === undefined
      ? undefined
      : t("githubResults.auditFilterReviewer", { value: audit.reviewer }),
  ]
    .filter((part) => part !== undefined)
    .join(", ");
}

/** The template counts as one sentence; each count carries its own singular or plural verb. */
function auditTemplates(
  templates: NonNullable<GitHubAuditSummary["templates"]>,
  t: Translate,
): string {
  const parts = [
    countPhrase(t, "githubResults.auditTemplatesFollows", templates.follows, {
      count: templates.follows,
    }),
    countPhrase(t, "githubResults.auditTemplatesLacks", templates.lacks, {
      count: templates.lacks,
    }),
    countPhrase(t, "githubResults.auditTemplatesNone", templates.none, { count: templates.none }),
  ];
  return t("githubResults.auditTemplates", { parts: parts.join(", ") });
}

/** The reviewers of an audit window, each with their own pull request count, and how many more. */
function AuditReviewers({ audit }: { readonly audit: GitHubAuditSummary }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      {audit.reviewers.length === 0 ? null : (
        <ul>
          {audit.reviewers.map((reviewer) => (
            <li key={reviewer.login}>
              {countPhrase(t, "githubResults.auditReviewer", reviewer.pulls, {
                login: reviewer.login,
                pulls: reviewer.pulls,
                approved: reviewer.approved,
                changes: reviewer.changesRequested,
                dismissed: reviewer.dismissed,
                comments: reviewer.commentedOnly,
              })}
            </li>
          ))}
        </ul>
      )}
      {audit.reviewersOmitted === 0 ? null : (
        <p>
          {countPhrase(t, "githubResults.auditReviewersMore", audit.reviewersOmitted, {
            count: audit.reviewersOmitted,
          })}
        </p>
      )}
    </>
  );
}

/** Which date places a pull request in the window, and what the counts could not cover. */
function AuditCaveats({ audit }: { readonly audit: GitHubAuditSummary }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      {audit.placedBy === undefined ? null : (
        <p>
          {t(
            audit.placedBy === "merged_at"
              ? "githubResults.auditPlacedByMerged"
              : "githubResults.auditPlacedByUpdated",
          )}
        </p>
      )}
      {audit.reviewsIncomplete === 0 ? null : (
        <p>
          {countPhrase(t, "githubResults.auditReviewsIncomplete", audit.reviewsIncomplete, {
            count: audit.reviewsIncomplete,
          })}
        </p>
      )}
      {audit.reviewerUnknown === 0 ? null : (
        <p>
          {countPhrase(t, "githubResults.auditReviewerUnknown", audit.reviewerUnknown, {
            count: audit.reviewerUnknown,
          })}
        </p>
      )}
      {audit.outsideDecisions === 0 ? null : (
        <p>
          {countPhrase(t, "githubResults.auditOutsideDecisions", audit.outsideDecisions, {
            count: audit.outsideDecisions,
          })}
        </p>
      )}
    </>
  );
}

/** Keiko's counts over the whole window read so far: what the model says is checked against these. */
function AuditSummary({ audit }: { readonly audit: GitHubAuditSummary }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const filters = auditFilters(audit, t);
  const { decisions, templates } = audit;
  return (
    <div>
      {filters === "" ? null : <p>{t("githubResults.auditSummaryFilters", { filters })}</p>}
      <p>
        {countPhrase(t, "githubResults.auditSummaryPulls", audit.pulls, {
          pulls: audit.pulls,
          merged: audit.merged,
          notMerged: audit.notMerged,
        })}
      </p>
      <ul>
        <li>{t("githubResults.auditDecisionApproved", { count: decisions.approved })}</li>
        <li>{t("githubResults.auditDecisionChanges", { count: decisions.changesRequested })}</li>
        <li>{t("githubResults.auditDecisionNone", { count: decisions.noApproval })}</li>
        {decisions.unverified === 0 ? null : (
          <li>{t("githubResults.auditDecisionUnverified", { count: decisions.unverified })}</li>
        )}
      </ul>
      {templates === undefined ? null : <p>{auditTemplates(templates, t)}</p>}
      <AuditReviewers audit={audit} />
      <AuditCaveats audit={audit} />
      {audit.complete ? null : (
        <p>
          {countPhrase(t, "githubResults.auditPartial", audit.scanned, { scanned: audit.scanned })}
        </p>
      )}
    </div>
  );
}

/** The first line of the failed-check summary: a count only when the connector knows it. */
function checkOutcomeLabel(item: GitHubResultRecord, t: Translate): string | undefined {
  if (item.checkOutcome === "incomplete") return t("githubResults.checksIncomplete");
  if (item.checkOutcome === "none") return t("githubResults.noFailedChecks");
  const count = gitHubResultCount(item.checkCount);
  if (item.checkOutcome !== "failed" || count === undefined) return undefined;
  return count === 1
    ? t("githubResults.checkFailedOne")
    : t("githubResults.checksFailed", { count });
}

function stateLabel(item: GitHubResultRecord): WidgetMessageKey | undefined {
  if (item.merged === true) return "githubResults.merged";
  if (item.draft === true) return "githubResults.draft";
  if (typeof item.resolved === "boolean")
    return item.resolved ? "githubResults.resolved" : "githubResults.unresolved";
  const state = item.conclusion ?? item.state ?? item.status;
  return typeof state === "string" ? STATES.get(state.toLowerCase()) : undefined;
}

function resultItemKey(item: GitHubResultRecord): string {
  return (
    gitHubResultText(item.id ?? item.path ?? item.commit) ??
    String(gitHubResultCount(item.number) ?? "combined-patch")
  );
}

function ItemHeading({
  item,
  repository,
  issue,
}: {
  readonly item: GitHubResultRecord;
  readonly repository: string | undefined;
  readonly issue: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const number = gitHubResultCount(item.number);
  const name =
    checkOutcomeLabel(item, t) ??
    gitHubResultText(item.title ?? item.path ?? item.name ?? item.commit);
  const label = number === undefined ? name : `#${String(number)} ${name ?? ""}`.trimEnd();
  if (label === undefined) return null;
  const href = gitHubPullRequestHref(item, repository, issue);
  return (
    <strong className={styles.cmpResultTitle}>
      {href === undefined ? (
        label
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer" className="sm-link">
          {label}
          <span className="sr-only"> {t("githubResults.newTab")}</span>
        </a>
      )}
    </strong>
  );
}

const CHANGE_RELATION: Readonly<Record<string, WidgetMessageKey>> = {
  inside: "githubResults.changeInside",
  outside: "githubResults.changeOutside",
  unknown: "githubResults.changeUnknown",
};

function checkRelationLabel(item: GitHubResultRecord, t: Translate): string | undefined {
  const key = typeof item.inChange === "string" ? CHANGE_RELATION[item.inChange] : undefined;
  return key === undefined ? undefined : t(key);
}

/** Where a status's details are: plain text, never a link. */
function statusDetailsLabel(item: GitHubResultRecord, t: Translate): string | undefined {
  const place = gitHubResultText(item.details);
  return place === undefined ? undefined : t("githubResults.statusDetails", { value: place });
}

function ItemFacts({ item }: { readonly item: GitHubResultRecord }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const state = stateLabel(item);
  const author = gitHubResultText(item.author);
  const metadata = ITEM_COUNTS.flatMap(([field, key]) => {
    const count = gitHubResultCount(item[field]);
    if (count === undefined) return [];
    return [
      key === "githubResults.byteCount" ? countPhrase(t, key, count, { count }) : t(key, { count }),
    ];
  });
  const commit = gitHubResultText(item.shortCommit);
  const digest = gitHubResultText(item.assetDigest);
  const facts = [
    state === undefined ? undefined : t(state),
    author,
    commit === undefined ? undefined : t("githubResults.commitShort", { value: commit }),
    item.checkDetailIncomplete === true ? t("githubResults.checkDetailsIncomplete") : undefined,
    item.type === "log" ? t("githubResults.logExcerpt") : undefined,
    gitHubResultText(item.location),
    checkRelationLabel(item, t),
    statusDetailsLabel(item, t),
    ...releaseFacts(item, t),
    ...(digest === undefined ? [] : [t("githubResults.digest", { value: digest })]),
    ...metadata,
  ].filter((part) => part !== undefined);
  return facts.length === 0 ? null : <p>{facts.join(" · ")}</p>;
}

const CHECK_GAP_KEYS = {
  "left-out": "githubResults.checkGapLeftOut",
  status: "githubResults.checkGapStatus",
  "job-detail": "githubResults.checkGapJobDetail",
  log: "githubResults.checkGapLog",
} as const;

/** What a failed-check read could not cover, in the person's language. */
function CheckGaps({ item }: { readonly item: GitHubResultRecord }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const gaps = Array.isArray(item.checkGaps)
    ? item.checkGaps.filter((gap): gap is keyof typeof CHECK_GAP_KEYS => gap in CHECK_GAP_KEYS)
    : [];
  return gaps.length === 0 ? null : <p>{gaps.map((gap) => t(CHECK_GAP_KEYS[gap])).join(" ")}</p>;
}

function IssueFields({ item }: { readonly item: GitHubResultRecord }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const labels = Array.isArray(item.labels)
    ? item.labels.filter((entry): entry is string => typeof entry === "string")
    : [];
  const assignees = Array.isArray(item.assignees)
    ? item.assignees.filter((entry): entry is string => typeof entry === "string")
    : [];
  const milestone = gitHubResultText(item.milestone);
  return (
    <>
      {labels.length > 0 ? <p>{t("githubChange.labels", { value: labels.join(", ") })}</p> : null}
      {assignees.length > 0 ? (
        <p>{t("githubChange.assignees", { value: assignees.join(", ") })}</p>
      ) : null}
      {milestone === undefined ? null : <p>{t("githubChange.milestone", { value: milestone })}</p>}
    </>
  );
}

function AuthoredBody({ body }: { readonly body: string }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const excerpt = Array.from(body).slice(0, 240).join("");
  if (excerpt === body) return <p className={styles.cmpResultText}>{body}</p>;
  return (
    <>
      <p className={styles.cmpResultText}>{`${excerpt.trimEnd()}…`}</p>
      <details className={styles.cmpResultMore}>
        <summary>{t("githubResults.showFullText")}</summary>
        <p className={styles.cmpResultText}>{body}</p>
      </details>
    </>
  );
}

/** The lines of a log excerpt shown before it is opened: the end, where a failed step says why. */
const LOG_PREVIEW_LINES = 8;

/** A log's failure is at its end: a scrollable block starts there, not at the top. */
function showEnd(block: HTMLElement | null): void {
  if (block !== null) block.scrollTop = block.scrollHeight;
}

// A log excerpt shows its last lines, where the failure is reported, in the code font; the whole
// excerpt opens below, scrolled to its end. It is untrusted text and never a link.
function LogExcerpt({ text }: { readonly text: string }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const lines = text.split("\n");
  if (lines.length <= LOG_PREVIEW_LINES)
    return (
      <CopyFrame what="output" text={text}>
        <pre ref={showEnd} className={githubStyles.cmpLog}>
          {text}
        </pre>
      </CopyFrame>
    );
  return (
    <>
      <CopyFrame what="output" text={text}>
        <pre
          ref={showEnd}
          className={githubStyles.cmpLog}
        >{`…\n${lines.slice(-LOG_PREVIEW_LINES).join("\n")}`}</pre>
      </CopyFrame>
      <details
        className={styles.cmpResultMore}
        // A closed disclosure has no layout, so its block is scrolled when it opens.
        onToggle={(event) => {
          if (event.currentTarget.open) showEnd(event.currentTarget.querySelector("pre"));
        }}
      >
        <summary>{t("githubResults.showWholeLogExcerpt")}</summary>
        <CopyFrame what="output" text={text}>
          <pre className={githubStyles.cmpLog}>{text}</pre>
        </CopyFrame>
      </details>
    </>
  );
}

function ItemBody({
  item,
  body,
}: {
  readonly item: GitHubResultRecord;
  readonly body: string;
}): ReactNode {
  return item.type === "log" ? <LogExcerpt text={body} /> : <AuthoredBody body={body} />;
}

// The diff opens in a centred window and the Chat stays where it was; closing it returns the
// focus to this button.
function DiffAction({ subject }: { readonly subject: GitHubDiffSubject }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div className={styles.cmpActions}>
      <button
        ref={trigger}
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
        }}
      >
        {t("githubResults.showDiff")}
      </button>
      {open ? <GitHubDiffDialog subject={subject} onClose={close} /> : null}
    </div>
  );
}

// What a person can do about one file: a diff that is not on the page is asked for by file, a
// shortened one is named as shortened. The page-wide notice is not repeated on every row.
function PatchNotice({
  state,
  shown,
  paginated,
}: {
  readonly state: unknown;
  readonly shown: boolean;
  readonly paginated: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (state !== "trimmed" && state !== "left-out") return null;
  if (!shown) return <p>{t("githubResults.patchLeftOut")}</p>;
  return paginated ? <p>{t("githubResults.patchTrimmed")}</p> : null;
}

function ResultItem({
  item,
  issue,
  repository,
  paginated,
  trimmed,
}: {
  readonly item: GitHubResultRecord;
  readonly repository: string | undefined;
  readonly issue: boolean;
  readonly paginated: boolean;
  /** The whole result was cut; for a combined diff that is this one text. */
  readonly trimmed: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const body = gitHubResultText(item.text);
  const patch = gitHubResultText(item.patch);
  return (
    <li className={githubStyles.cmpEntry}>
      <ItemHeading item={item} repository={repository} issue={issue} />
      <ItemFacts item={item} />
      <CheckGaps item={item} />
      <AuditVerdict item={item} />
      <IssueFields item={item} />
      {body === undefined ? null : <ItemBody item={item} body={body} />}
      {patch === undefined ? null : (
        <DiffAction
          subject={{
            path: gitHubResultText(item.path),
            repository,
            status: gitHubResultText(item.status),
            patch,
            shortened: item.patchState === "trimmed" || (trimmed && item.path === undefined),
          }}
        />
      )}
      {item.patchState === "omitted" ? (
        <p>
          {t(item.type === "file" ? "githubResults.fileOmitted" : "githubResults.patchOmitted")}
        </p>
      ) : null}
      <PatchNotice state={item.patchState} shown={patch !== undefined} paginated={paginated} />
      {item.trimmed === true && item.patchState === undefined && body === undefined ? (
        <p>{t("githubResults.textLeftOut")}</p>
      ) : null}
    </li>
  );
}

// GitHub's own reason comes first: a search it could not finish or a comparison it capped is not
// the same as a page Keiko trimmed, and an empty list must not read as "nothing there".
function trimmedNotice(view: GitHubResultView): WidgetMessageKey {
  if (view.incompleteReason === "search-incomplete") return "githubResults.searchIncomplete";
  if (view.incompleteReason === "compare-file-cap") return "githubResults.compareFileCap";
  if (!view.more) return "githubResults.trimmed";
  // Without a button, the person is told how to get on instead of that there is more.
  return view.continuation === undefined ? "githubResults.morePagesAsk" : "githubResults.morePages";
}

// Without a button the follow-up line below the list already says how to get on.
function TrimmedNotice({
  view,
  canContinue,
}: {
  readonly view: GitHubResultView;
  readonly canContinue: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (!view.trimmed) return null;
  const notice = trimmedNotice(view);
  if (notice === "githubResults.morePages" && !canContinue) return null;
  return <p>{t(notice)}</p>;
}

/** A trimmed empty page already carries its notice; only a complete one has no results. */
function EmptyResult({ trimmed }: { readonly trimmed: boolean }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return trimmed ? null : <p>{t("githubResults.empty")}</p>;
}

/** When the limit ends: GitHub's reset instant in the person's locale, else its retry delay. */
function RateLimitTime({ view }: { readonly view: GitHubResultView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  if (view.rateLimitResetAt !== undefined)
    return (
      <p>
        {t("githubResults.rateLimitReset", {
          time: formatGitHubResetTime(view.rateLimitResetAt, locale),
        })}
      </p>
    );
  if (view.rateLimitRetrySeconds === undefined) return null;
  const seconds = view.rateLimitRetrySeconds;
  return <p>{countPhrase(t, "githubResults.rateLimitRetry", seconds, { seconds })}</p>;
}

function RefusalHint({ view }: { readonly view: GitHubResultView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (view.otherGitHubHost !== undefined)
    return (
      <p>
        {view.otherGitHubLinkHost === undefined
          ? t("githubResults.otherGitHub", { host: view.otherGitHubHost })
          : t("githubResults.otherGitHubNamed", {
              host: view.otherGitHubHost,
              linkHost: view.otherGitHubLinkHost,
            })}
      </p>
    );
  if (view.refusalHint === undefined || view.searchRetrySeconds !== undefined) return null;
  return <p>{t(view.refusalHint)}</p>;
}

function ResultNotices({
  view,
  canContinue,
}: {
  readonly view: GitHubResultView;
  readonly canContinue: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      {view.searchCoverage === undefined ? null : (
        <p>
          {countPhrase(
            t,
            "githubResults.searchCoverage",
            view.searchCoverage.total,
            view.searchCoverage,
          )}
        </p>
      )}
      {view.searchRetrySeconds === undefined ? null : (
        <p>
          {countPhrase(t, "githubResults.searchWait", view.searchRetrySeconds, {
            seconds: view.searchRetrySeconds,
          })}
        </p>
      )}
      <RefusalHint view={view} />
      <RateLimitTime view={view} />
      {view.blockers === undefined ? null : (
        <ul>
          {view.blockers.map((code) => (
            <li key={code}>{t(`githubChange.blocker.${code}`)}</li>
          ))}
        </ul>
      )}
      <TrimmedNotice view={view} canContinue={canContinue} />
      {view.nativeRefused && view.reason !== "github-diff-unavailable" ? (
        <p>{t("githubResults.nativeRefused")}</p>
      ) : null}
      {view.hiddenContentCount > 0 ? (
        <p>{t("githubResults.hidden", { count: view.hiddenContentCount })}</p>
      ) : null}
    </>
  );
}

type ScopeAddOutcome =
  | { readonly state: "added" | "missing" | "disconnected" | "failed" | "unconfirmed" }
  | { readonly state: "changed"; readonly revision: number };
type ScopeAddState = ScopeAddOutcome["state"] | "available" | "pending";

async function checkScopeAddTarget(
  target: GitHubScopeAdd,
  outcome: "conflict" | "failed" | "unacknowledged",
): Promise<ScopeAddOutcome> {
  const pods = await (outcome === "unacknowledged"
    ? listGitHubPods(undefined, { repairSession: false })
    : listGitHubPods());
  const pod = pods.find(({ id }) => id === target.podId);
  if (pod === undefined) return { state: "missing" };
  if (!pod.connectionCurrent) return { state: "disconnected" };
  const repository = target.repository.toLowerCase();
  if (pod.repositories.some(({ owner, name }) => `${owner}/${name}`.toLowerCase() === repository))
    return { state: "added" };
  if (outcome === "conflict") return { state: "changed", revision: pod.revision };
  // A lost answer says nothing: the server may store the repository after this reading.
  return { state: outcome === "unacknowledged" ? "unconfirmed" : "failed" };
}

function reportScopeAddFailure(message: string, error: unknown): void {
  reportClientDiagnostic(message, {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
  });
}

/** The server said no and stored nothing; any other failure leaves open whether it did. */
function refusedByServer(error: unknown): boolean {
  return error instanceof ApiError && (error.status < 500 || error.code === "GITHUB_PODS_BUSY");
}

async function addAtRevision(target: GitHubScopeAdd, revision: number): Promise<ScopeAddOutcome> {
  try {
    const result = await addGitHubPodRepository({ id: target.podId, revision }, target.repository);
    if (result.status === "saved") return { state: "added" };
  } catch (error) {
    if (error instanceof ApiError && error.code === "GITHUB_POD_CHANGED")
      return checkScopeAddTarget(target, "conflict");
    if (refusedByServer(error)) throw error;
    reportScopeAddFailure("GitHub repository scope addition was not acknowledged.", error);
    requestCodingAppSessionReinspection();
    // The server may have stored the change after the write settled here, so the other windows read
    // once more when this reading is done.
    return checkScopeAddTarget(target, "unacknowledged")
      .catch((readError: unknown): ScopeAddOutcome => {
        reportScopeAddFailure("GitHub Pods could not be read after a lost answer.", readError);
        return { state: "unconfirmed" };
      })
      .finally(notifyGitHubConnectorsChanged);
  }
  return checkScopeAddTarget(target, "failed");
}

function useScopeAdd(target: GitHubScopeAdd): {
  readonly state: ScopeAddState;
  readonly add: () => void;
} {
  const locked = useRef(false);
  const revision = useRef(target.expectedRevision);
  const [state, setState] = useState<ScopeAddState>("available");
  const add = (): void => {
    if (locked.current || state === "added") return;
    locked.current = true;
    setState("pending");
    void addAtRevision(target, revision.current)
      .then((next) => {
        if (next.state === "changed") revision.current = next.revision;
        setState(next.state);
      })
      .catch((error: unknown) => {
        reportScopeAddFailure("GitHub repository scope addition failed.", error);
        setState("failed");
      })
      .finally(() => {
        locked.current = false;
      });
  };
  return { state, add };
}

function AddRepository({ target }: { readonly target: GitHubScopeAdd }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { state, add } = useScopeAdd(target);
  if (state === "added") return <output>{t("githubResults.scopeAdded")}</output>;
  if (state === "missing") return <p role="alert">{t("githubResults.scopeAddMissing")}</p>;
  if (state === "disconnected")
    return <p role="alert">{t("githubResults.scopeAddDisconnected")}</p>;
  return (
    <div className={styles.cmpActions}>
      <button
        type="button"
        className="lk-btn lk-btn-primary"
        onClick={add}
        aria-disabled={state === "pending"}
        aria-busy={state === "pending"}
      >
        {t("githubResults.addRepository", { repository: target.repository })}
      </button>
      {state === "failed" ? <p role="alert">{t("githubResults.scopeAddFailed")}</p> : null}
      {state === "unconfirmed" ? (
        <p role="alert">{t("githubResults.scopeAddUnconfirmed")}</p>
      ) : null}
      {state === "changed" ? <p role="alert">{t("githubResults.scopeAddChanged")}</p> : null}
    </div>
  );
}

function continuationText(
  t: ReturnType<typeof useOptionalWidgetTranslate>,
  { operation, parameters, reference }: GitHubReadContinuation,
): string {
  const prompt = t("githubResults.followUpPrompt", {
    operation,
    parameters: JSON.stringify(parameters),
  });
  return reference === undefined ? prompt : `${prompt} ${reference}`;
}

export function GitHubNextPage({
  continuation,
  maySend,
}: {
  readonly continuation: GitHubReadContinuation;
  readonly maySend: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const actions = useOptionalChatSessionActions();
  const loading = useOptionalChatSessionCatalog()?.loading === true;
  const [state, setState] = useState<"available" | "pending" | "failed">("available");
  if (!maySend || actions === null) return <p>{t("githubResults.morePagesAsk")}</p>;
  const disabled = loading || state === "pending";
  const request = (): void => {
    if (disabled) return;
    const text = continuationText(t, continuation);
    setState("pending");
    void actions.sendMessage({ text, reportOutcome: true }).then(
      (result) => setState(result.status === "completed" ? "available" : "failed"),
      (error: unknown) => {
        reportClientDiagnostic("GitHub results continuation failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setState("failed");
      },
    );
  };
  return (
    <div className={styles.cmpActions}>
      <button
        type="button"
        className={`lk-btn lk-btn-ghost ${githubStyles.cmpResultContinuation}`}
        onClick={request}
        aria-disabled={disabled}
        aria-busy={state === "pending"}
      >
        {t("githubResults.showMore")}
      </button>
      {state === "failed" ? (
        <p role="alert">
          {t("githubResults.followUpFailed", { text: t("githubResults.showMore") })}
        </p>
      ) : null}
    </div>
  );
}

function WriteOrEmptyResult({ view }: { readonly view: GitHubResultView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const receipt = view.writeReceipt;
  if (receipt === undefined)
    // An audit states its own counts, so a last page without rows is not "no results".
    return view.items.length === 0 && view.reason === undefined && view.audit === undefined ? (
      <EmptyResult trimmed={view.trimmed} />
    ) : null;
  return (
    <p>
      {receipt.number === undefined
        ? t("githubChange.verified")
        : t("githubChange.verifiedNumber", { number: receipt.number })}{" "}
      {receipt.mergeCommit === undefined ? null : <code>{receipt.mergeCommit}</code>}
    </p>
  );
}

export function GitHubResultCard({
  view,
  currentGitHubPodId,
}: {
  readonly view: GitHubResultView;
  readonly currentGitHubPodId: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const headingId = useId();
  const actions = useOptionalChatSessionActions();
  const maySend = currentGitHubPodId !== undefined;
  return (
    <section className={styles.cmpCard} aria-labelledby={headingId}>
      <h4 id={headingId} className={githubStyles.cmpHeading}>
        {t(view.title)}
      </h4>
      {view.repository === undefined ? null : <p>{view.repository}</p>}
      <ResultNotices view={view} canContinue={maySend && actions !== null} />
      {view.audit === undefined ? null : <AuditSummary audit={view.audit} />}
      {view.notesPreview === true ? <p>{t("githubResults.releaseNotesPreview")}</p> : null}
      <WriteOrEmptyResult view={view} />
      {view.items.length === 0 ? null : (
        <ul className={styles.cmpResultItems} aria-label={t("githubResults.items")}>
          {view.items.map((row) => (
            <ResultItem
              key={resultItemKey(row)}
              item={row}
              issue={view.issue === true}
              repository={view.repository}
              paginated={view.more}
              trimmed={view.trimmed}
            />
          ))}
        </ul>
      )}
      {view.scopeAdd !== undefined && view.scopeAdd.podId === currentGitHubPodId ? (
        <AddRepository target={view.scopeAdd} />
      ) : null}
      {view.continuation === undefined ? null : (
        <GitHubNextPage continuation={view.continuation} maySend={maySend} />
      )}
    </section>
  );
}
