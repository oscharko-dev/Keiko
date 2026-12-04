"use client";

import type { ReactNode } from "react";
import type { GitHubReviewConfirmation as Review } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import styles from "./GitHubResults.module.css";
import { SafeMarkdown } from "./SafeMarkdown";

const EVENTS: Readonly<Record<Review["event"], WidgetMessageKey>> = {
  COMMENT: "githubReview.comment",
  APPROVE: "githubReview.approve",
  REQUEST_CHANGES: "githubReview.requestChanges",
};

function ReplyTarget({ reply }: { readonly reply: NonNullable<Review["replyTo"]> }): ReactNode {
  return (
    <figure>
      <figcaption>
        {reply.author} ·{" "}
        <code>
          {reply.path}
          {reply.line === null ? "" : `:${String(reply.line)}`}
        </code>
      </figcaption>
      <pre className={styles.cmpDiffRaw}>{reply.excerpt}</pre>
    </figure>
  );
}

export function GitHubReviewConfirmation({ review }: { readonly review: Review }): ReactNode {
  const t = useTranslate();
  const action =
    review.replyTo === undefined
      ? t(EVENTS[review.event])
      : t("githubReview.reply", { id: String(review.replyTo.id) });
  return (
    <>
      <p>
        {action} · {review.repository} #{review.number}
      </p>
      {review.replyTo === undefined ? null : <ReplyTarget reply={review.replyTo} />}
      <dl>
        <dt>{t("githubReview.head")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.head}</code>
        </dd>
        <dt>{t("githubReview.digest")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.digest}</code>
        </dd>
      </dl>
      <pre className={styles.cmpDiffRaw}>{review.body}</pre>
      <details>
        <summary>{t("githubReview.preview")}</summary>
        <SafeMarkdown source={review.body} />
      </details>
      {review.comments.map((comment, index) => (
        <details
          key={`${comment.path}:${comment.side}:${String(comment.line)}:${String(index)}`}
          open
        >
          <summary>
            {t("githubReview.inline", {
              path: comment.path,
              side: t(comment.side === "LEFT" ? "githubReview.left" : "githubReview.right"),
              line: String(comment.line),
            })}
          </summary>
          <pre className={styles.cmpDiffRaw}>{comment.body}</pre>
        </details>
      ))}
    </>
  );
}
