"use client";
import { useId, type ReactNode } from "react";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import type { GitHubResultView, GitHubReviewResult } from "./github-result-view";
import styles from "./JiraChatTools.module.css";
import githubStyles from "./GitHubResults.module.css";

function Summary({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "summary" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      <ul className={styles.cmpResultItems}>
        {review.block.split("\n").map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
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

function Templates({
  review,
}: {
  readonly review: Extract<GitHubReviewResult, { kind: "templates" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      {review.names.length === 0 ? (
        <p>{t("githubReview.noTemplate")}</p>
      ) : (
        <ul className={styles.cmpResultItems}>
          {review.names.map((name) => (
            <li key={name}>{name}</li>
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
    </>
  );
}

export function GitHubReviewCard({
  view,
  review,
}: {
  readonly view: GitHubResultView;
  readonly review: GitHubReviewResult;
}): ReactNode {
  const t = useTranslate();
  const heading = useId();
  return (
    <section className={styles.cmpCard} aria-labelledby={heading}>
      <h4 id={heading} className={githubStyles.cmpHeading}>
        {t(view.title)}
      </h4>
      {review.kind === "summary" ? <Summary review={review} /> : <Templates review={review} />}
      {view.trimmed ? <p>{t("githubReview.partial")}</p> : null}
    </section>
  );
}
