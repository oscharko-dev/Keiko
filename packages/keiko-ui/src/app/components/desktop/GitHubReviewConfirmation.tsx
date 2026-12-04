"use client";

import { useId, type ReactNode } from "react";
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

const INVISIBLE =
  /[\p{Cf}\p{Cc}\p{Cs}\p{Variation_Selector}]|\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3164|\uFFA0/gu;

function visibleApprovalText(
  input: string,
  preserveLayout = false,
): { readonly text: string; readonly count: number } {
  let count = 0;
  const text = input.replace(INVISIBLE, (character: string) => {
    if (preserveLayout && (character === "\n" || character === "\t")) return character;
    count += 1;
    const code = character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
    return `‹U+${code ?? ""}›`;
  });
  return { text, count };
}

function HiddenCharacters({ count }: { readonly count: number }): ReactNode {
  const t = useTranslate();
  return count === 0 ? null : <p>{t("githubReview.hiddenCharacters", { count: String(count) })}</p>;
}

function ApprovalText({
  visible,
  label,
}: {
  readonly visible: ReturnType<typeof visibleApprovalText>;
  readonly label: string;
}): ReactNode {
  const heading = useId();
  return (
    <>
      <h5 id={heading} className="sr-only">
        {label}
      </h5>
      <pre className={styles.cmpDiffRaw} aria-labelledby={heading}>
        {visible.text}
      </pre>
      <HiddenCharacters count={visible.count} />
    </>
  );
}

function ReplyTarget({ reply }: { readonly reply: NonNullable<Review["replyTo"]> }): ReactNode {
  const t = useTranslate();
  const author = visibleApprovalText(reply.author);
  const path = visibleApprovalText(reply.path);
  return (
    <figure>
      <figcaption>
        {author.text} ·{" "}
        <code>
          {path.text}
          {reply.line === null ? "" : `:${String(reply.line)}`}
        </code>
      </figcaption>
      <HiddenCharacters count={author.count + path.count} />
      {reply.excerpt.length === 0 ? null : (
        <ApprovalText
          visible={visibleApprovalText(reply.excerpt, true)}
          label={t("githubReview.replyExcerpt")}
        />
      )}
      {reply.excerptTruncated === true ? <p>{t("githubReview.replyExcerptShortened")}</p> : null}
    </figure>
  );
}

function InlineReviewComment({
  comment,
}: {
  readonly comment: Review["comments"][number];
}): ReactNode {
  const t = useTranslate();
  const path = visibleApprovalText(comment.path);
  const label = t("githubReview.inline", {
    path: path.text,
    side: t(comment.side === "LEFT" ? "githubReview.left" : "githubReview.right"),
    line: String(comment.line),
  });
  const body = visibleApprovalText(comment.body, true);
  return (
    <details open>
      <summary>{label}</summary>
      <ApprovalText visible={{ text: body.text, count: body.count + path.count }} label={label} />
    </details>
  );
}

export function GitHubReviewConfirmation({ review }: { readonly review: Review }): ReactNode {
  const t = useTranslate();
  const body = visibleApprovalText(review.body, true);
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
      <dl className={styles.cmpReviewMetadata}>
        <dt>{t("githubReview.head")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.head}</code>
        </dd>
        {review.base === undefined ? null : <BaseRevision base={review.base} />}
        <dt>{t("githubReview.digest")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.digest}</code>
        </dd>
      </dl>
      <ApprovalText visible={body} label={t("githubReview.text")} />
      <details>
        <summary>{t("githubReview.preview")}</summary>
        <SafeMarkdown source={body.text} />
      </details>
      {review.comments.map((comment, index) => (
        <InlineReviewComment
          key={`${comment.path}:${comment.side}:${String(comment.line)}:${String(index)}`}
          comment={comment}
        />
      ))}
    </>
  );
}

function BaseRevision({ base }: { readonly base: NonNullable<Review["base"]> }): ReactNode {
  const t = useTranslate();
  const branch = visibleApprovalText(base.ref);
  return (
    <>
      <dt>{t("gitDelivery.preview.baseBranch")}</dt>
      <dd>
        {branch.text} · <code className={styles.cmpDiffRaw}>{base.sha}</code>
        <HiddenCharacters count={branch.count} />
      </dd>
    </>
  );
}
