"use client";
import { useId, useRef, useState, type ReactNode } from "react";
import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import { bffRequestErrorKind } from "@/lib/http";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  GITHUB_REVIEW_EVENTS,
  type GitHubReviewEvent,
  type GitHubReviewPublicationChoice,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  useOptionalChatSessionActions,
  useOptionalChatSessionCatalog,
} from "./context/ChatSessionContext";
import {
  splitGitHubReviewProvenance,
  type GitHubResultView,
  type GitHubReviewMovedHead,
  type GitHubReviewResult,
} from "./github-result-view";
import styles from "./JiraChatTools.module.css";
import githubStyles from "./GitHubResults.module.css";
import { SafeMarkdown } from "./SafeMarkdown";
import { GitHubNextPage } from "./GitHubResultCard";
import { GitHubReviewProvenanceFields } from "./GitHubReviewConfirmation";

type SummaryReview = Extract<GitHubReviewResult, { kind: "summary" }>;

function SummaryRisks({ review }: { readonly review: SummaryReview }): ReactNode {
  const t = useTranslate();
  return (
    <section aria-label={t("githubReview.summaryRisks")}>
      <h4>{t("githubReview.summaryRisks")}</h4>
      {review.risks.length === 0 && review.omittedRisks === 0 ? (
        <p>{t("githubReview.summaryNoRisks")}</p>
      ) : null}
      {review.risks.length === 0 ? null : (
        <ul className={styles.cmpResultItems}>
          {review.risks.map(({ text, evidence }) => (
            <li key={JSON.stringify([text, evidence.map(({ id }) => id)])}>
              <p>{text}</p>
              <ul className={styles.cmpResultItems}>
                {evidence.map(({ id, label, href }) => (
                  <li key={id}>
                    <a href={href} className="sm-link" target="_blank" rel="noopener noreferrer">
                      {label}
                      <span className="sr-only"> {t("githubResults.newTab")}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {review.omittedRisks === 0 ? null : (
        <p>{t("githubReview.summaryOmittedRisks", { count: review.omittedRisks })}</p>
      )}
    </section>
  );
}

function Summary({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "summary" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      <SafeMarkdown
        source={review.block
          .split("\n")
          .map((line) => "- " + line)
          .join("\n")}
      />
      {review.missing > 0 ? <p>{t("githubReview.factsMissing")}</p> : null}
      <SummaryRisks review={review} />
      {review.evidence.length === 0 ? null : (
        <details className={styles.cmpResultMore}>
          <summary>{t("grounded.knowledge.sources")}</summary>
          <ul className={styles.cmpResultItems}>
            {review.evidence.map(({ id, label, href }) => (
              <li key={id}>
                <a
                  href={href}
                  className={`sm-link ${githubStyles.cmpEvidenceLink}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {label}
                  <span className="sr-only"> {t("githubResults.newTab")}</span>
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      {review.url === undefined ? null : (
        <a href={review.url} className="sm-link" target="_blank" rel="noopener noreferrer">
          {t("githubReview.openPullRequest")}
          <span className="sr-only"> {t("githubResults.newTab")}</span>
        </a>
      )}
    </>
  );
}

function Draft({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "draft" }>;
}): ReactNode {
  const t = useTranslate();
  const { body, provenance } = splitGitHubReviewProvenance(review.body);
  return (
    <>
      {review.replacesEarlierDraft ? <p>{t("githubReview.replacesEarlierDraft")}</p> : null}
      <SafeMarkdown source={body} />
      {provenance === undefined ? null : (
        <details className={styles.cmpResultMore}>
          <summary>{t("githubReview.details")}</summary>
          <dl className={githubStyles.cmpReviewMetadata}>
            <GitHubReviewProvenanceFields provenance={provenance} />
          </dl>
        </details>
      )}
      {review.omissions.length === 0 ? null : (
        <ul className={styles.cmpResultProblems}>
          {review.omissions.map(({ label, count }) => (
            <li key={label}>{t(label, { count: String(count) })}</li>
          ))}
        </ul>
      )}
      {review.findings.length > 0 ? (
        <details className={styles.cmpResultMore} open>
          <summary>{t("githubReview.findings")}</summary>
          <ul className={styles.cmpResultProblems}>
            {[...new Set(review.findings)].map((finding) => (
              <li key={finding}>{finding}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

const PUBLICATION_LABELS: Readonly<Record<GitHubReviewEvent, WidgetMessageKey>> = {
  COMMENT: "githubReview.comment",
  APPROVE: "githubReview.approve",
  REQUEST_CHANGES: "githubReview.requestChanges",
};

function recordPublicationStartFailure(error: unknown): void {
  reportClientDiagnostic("GitHub draft publication could not start.", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
  });
}

function DraftPublicationActions({
  binding,
}: {
  readonly binding: Omit<GitHubReviewPublicationChoice, "event">;
}): ReactNode {
  const t = useTranslate();
  const actions = useOptionalChatSessionActions();
  const loading = useOptionalChatSessionCatalog()?.loading === true;
  const busy = useRef(false);
  const [state, setState] = useState<"available" | "pending" | "failed">("available");
  if (actions === null) return null;
  const choose = (event: GitHubReviewEvent): void => {
    if (loading || busy.current) return;
    busy.current = true;
    setState("pending");
    void actions
      .sendMessage({
        text: t(PUBLICATION_LABELS[event]),
        githubReviewPublication: { ...binding, event },
        reportOutcome: true,
      })
      .then(
        (result) => setState(result.status === "completed" ? "available" : "failed"),
        (error: unknown) => {
          recordPublicationStartFailure(error);
          setState("failed");
        },
      )
      .finally(() => {
        busy.current = false;
      });
  };
  return (
    <div className={styles.cmpActions}>
      {GITHUB_REVIEW_EVENTS.map((event) => (
        <button
          key={event}
          type="button"
          className="lk-btn lk-btn-ghost"
          onClick={() => choose(event)}
          disabled={loading || state === "pending"}
        >
          {t(PUBLICATION_LABELS[event])}
        </button>
      ))}
      {state === "failed" ? <p role="alert">{t("githubReview.publishStartFailed")}</p> : null}
    </div>
  );
}

function PublishedReview({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "published" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <div role="status" aria-live="polite">
      <p>{t("githubReview.publicationVerified")}</p>
      {review.revisionChanged ? <p>{t("githubReview.revisionChangedAfterApproval")}</p> : null}
      {review.revisionUnverified ? <p>{t("githubReview.publishedRevisionUnverified")}</p> : null}
      {review.journalUnavailable ? <p>{t("githubReview.localReceiptUnavailable")}</p> : null}
      {review.url === undefined ? null : (
        <a href={review.url} className="sm-link" target="_blank" rel="noopener noreferrer">
          {t("githubReview.openPublished")}
          <span className="sr-only"> {t("githubResults.newTab")}</span>
        </a>
      )}
    </div>
  );
}

const MOVED_HEAD_FILES = {
  exact: { one: "githubReview.movedHeadFileOne", many: "githubReview.movedHeadFiles" },
  atLeast: {
    one: "githubReview.movedHeadFilesAtLeastOne",
    many: "githubReview.movedHeadFilesAtLeast",
  },
} as const satisfies Readonly<Record<string, Readonly<Record<"one" | "many", WidgetMessageKey>>>>;

/** What changed since the staged revision, as Keiko found it, in the person's language. */
function MovedHead({ movedHead }: { readonly movedHead: GitHubReviewMovedHead }): ReactNode {
  const t = useTranslate();
  if (movedHead.kind === "too-large") return <p>{t("githubReview.movedHeadTooLarge")}</p>;
  if (movedHead.kind === "rewritten") {
    const { behindBy } = movedHead;
    return (
      <p>
        {t(
          behindBy === 1 ? "githubReview.movedHeadRewrittenOne" : "githubReview.movedHeadRewritten",
          { count: String(behindBy) },
        )}
      </p>
    );
  }
  const { commits, files } = movedHead;
  const commitsText = t(
    commits === 1 ? "githubReview.movedHeadCommitOne" : "githubReview.movedHeadCommits",
    { count: String(commits) },
  );
  const fileKeys = MOVED_HEAD_FILES[movedHead.filesAtLeast ? "atLeast" : "exact"];
  const filesText = t(files === 1 ? fileKeys.one : fileKeys.many, { count: String(files) });
  return <p>{t("githubReview.movedHeadSince", { commits: commitsText, files: filesText })}</p>;
}

function ReviewContent({ review }: { readonly review: GitHubReviewResult }): ReactNode {
  const t = useTranslate();
  switch (review.kind) {
    case "summary":
      return <Summary review={review} />;
    case "templates":
      return <Templates review={review} />;
    case "draft":
      return <Draft review={review} />;
    case "refused":
      return (
        <div>
          <output aria-live="polite">
            {t(
              review.matchingEffectObserved === true
                ? "githubReview.matchFoundUnconfirmed"
                : review.message,
              { maximum: String(review.maximum ?? 0) },
            )}
          </output>
          {review.movedHead === undefined ? null : <MovedHead movedHead={review.movedHead} />}
          {review.url === undefined ? null : (
            <p>
              <a href={review.url} className="sm-link" target="_blank" rel="noopener noreferrer">
                {t("githubReview.openPullRequest")}
                <span className="sr-only"> {t("githubResults.newTab")}</span>
              </a>
            </p>
          )}
        </div>
      );
    case "published":
      return <PublishedReview review={review} />;
  }
}

function Templates({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "templates" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      {review.unavailable.length === 0 ? null : (
        <output>
          <p>{t("githubReview.templateRetry")}</p>
          {review.unavailable.map((reason) => (
            <p key={reason}>{t(reason)}</p>
          ))}
        </output>
      )}
      {review.templates.length === 0 ? null : (
        <ul className={styles.cmpResultItems}>
          {review.templates.map(({ name, source }) => (
            <li key={`${name}:${source ?? ""}`}>
              {name}
              {source === undefined ? null : <> · {t(source)}</>}
            </li>
          ))}
        </ul>
      )}
      {review.errors.length === 0 ? null : (
        <>
          <p>{t("githubReview.templateProblem")}</p>
          <details className={styles.cmpResultMore}>
            <summary>{t("githubReview.templateErrors")}</summary>
            <ul className={styles.cmpResultProblems}>
              {[...new Set(review.errors)].map((error) => (
                <li key={error}>
                  <code>{error}</code>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
      {review.diagnosticsTruncated ? <p>{t("githubReview.templateDiagnosticsShortened")}</p> : null}
    </>
  );
}

export function GitHubReviewCard({
  view,
  review,
  currentGitHubPodId,
}: {
  readonly view: GitHubResultView;
  readonly review: GitHubReviewResult;
  readonly currentGitHubPodId?: string | undefined;
}): ReactNode {
  const t = useTranslate();
  const heading = useId();
  return (
    <section
      className={styles.cmpCard + " " + githubStyles.cmpReviewCard}
      aria-labelledby={heading}
    >
      <h4 id={heading} className={githubStyles.cmpHeading}>
        {t(view.title)}
      </h4>
      <ReviewContent review={review} />
      {review.kind === "draft" &&
      review.binding !== undefined &&
      currentGitHubPodId !== undefined ? (
        <DraftPublicationActions binding={review.binding} />
      ) : null}
      <ReviewContinuation view={view} review={review} maySend={currentGitHubPodId !== undefined} />
    </section>
  );
}

function ReviewContinuation({
  view,
  review,
  maySend,
}: {
  readonly view: GitHubResultView;
  readonly review: GitHubReviewResult;
  readonly maySend: boolean;
}): ReactNode {
  const t = useTranslate();
  if (view.continuation !== undefined)
    return <GitHubNextPage continuation={view.continuation} maySend={maySend} />;
  if (review.kind !== "templates" || review.unavailable.length > 0) return null;
  if (view.trimmed) {
    const shown = review.templates.length;
    return shown < review.total ? (
      <p>
        {t("githubReview.templateListShortened", {
          shown: String(shown),
          total: String(review.total),
        })}
      </p>
    ) : (
      <p>{t("githubReview.templateListIncomplete")}</p>
    );
  }
  return review.templates.length === 0 ? <p>{t("githubReview.noTemplate")}</p> : null;
}
