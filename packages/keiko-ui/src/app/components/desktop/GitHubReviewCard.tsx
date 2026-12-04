"use client";
import { useId, type ReactNode } from "react";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import type { GitHubResultView, GitHubReviewResult } from "./github-result-view";
import styles from "./JiraChatTools.module.css";
import githubStyles from "./GitHubResults.module.css";
import { SafeMarkdown } from "./SafeMarkdown";
import { GitHubNextPage } from "./GitHubResultCard";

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
  return (
    <>
      <SafeMarkdown source={review.body} />
      {review.omissions.length === 0 ? null : (
        <ul className={styles.cmpResultProblems}>
          {review.omissions.map(({ label, count }) => (
            <li key={label}>{t(label, { count: String(count) })}</li>
          ))}
        </ul>
      )}
      {review.findings.length > 0 ? (
        <details open>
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

function PublishedReview({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "published" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      {review.revisionChanged ? <p>{t("githubReview.revisionChangedAfterApproval")}</p> : null}
      {review.revisionUnverified ? <p>{t("githubReview.publishedRevisionUnverified")}</p> : null}
      {review.journalUnavailable ? <p>{t("githubReview.localReceiptUnavailable")}</p> : null}
      {review.url === undefined ? null : (
        <a href={review.url} className="sm-link" target="_blank" rel="noopener noreferrer">
          {t("githubReview.openPublished")}
          <span className="sr-only"> {t("githubResults.newTab")}</span>
        </a>
      )}
    </>
  );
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
        <>
          {review.matchingEffectObserved === true ? (
            <p>{t("githubReview.alreadyPublished")}</p>
          ) : null}
          <output>{t(review.message, { maximum: String(review.maximum ?? 0) })}</output>
        </>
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
        <details>
          <summary>{t("githubReview.templateErrors")}</summary>
          <ul className={styles.cmpResultProblems}>
            {[...new Set(review.errors)].map((error) => (
              <li key={error}>
                <code>{error}</code>
              </li>
            ))}
          </ul>
        </details>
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
    <section className={styles.cmpCard} aria-labelledby={heading}>
      <h4 id={heading} className={githubStyles.cmpHeading}>
        {t(view.title)}
      </h4>
      <ReviewContent review={review} />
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
