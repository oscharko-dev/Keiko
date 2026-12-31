"use client";

import { FileTypeIcon } from "./files/FileTypeIcon";
import { Fragment, useId, type ReactNode } from "react";
import type { GitHubReviewConfirmation as Review } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import styles from "./GitHubResults.module.css";
import disclosure from "./JiraChatTools.module.css";
import { SafeMarkdown } from "./SafeMarkdown";
import { splitGitHubReviewProvenance } from "./github-result-view";

const EVENTS: Readonly<Record<Review["event"], WidgetMessageKey>> = {
  COMMENT: "githubReview.commentOnly",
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
  if (count === 0) return null;
  return (
    <p>
      {t(count === 1 ? "githubReview.hiddenCharactersOne" : "githubReview.hiddenCharacters", {
        count: String(count),
      })}
    </p>
  );
}

function ApprovalText({
  visible,
  label,
  markHidden = true,
}: {
  readonly visible: ReturnType<typeof visibleApprovalText>;
  readonly label: string;
  readonly markHidden?: boolean;
}): ReactNode {
  const heading = useId();
  return (
    <>
      <h5 id={heading} className="sr-only">
        {label}
      </h5>
      {markHidden ? <HiddenCharacters count={visible.count} /> : null}
      <pre className={styles.cmpDiffRaw} aria-labelledby={heading}>
        {visible.text}
      </pre>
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
        {author.text} · <FileTypeIcon name={path.text} size={14} inline />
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

/** Where an inline comment sits; a range that crosses versions names the side of both ends. */
function inlineLabel(
  comment: Review["comments"][number],
  path: string,
  t: ReturnType<typeof useTranslate>,
): string {
  const sideOf = (side: "LEFT" | "RIGHT"): string =>
    t(side === "LEFT" ? "githubReview.left" : "githubReview.right");
  const side = sideOf(comment.side);
  if (comment.startLine === undefined)
    return t("githubReview.inline", { path, side, line: String(comment.line) });
  const start = String(comment.startLine);
  const line = String(comment.line);
  if (comment.startSide !== undefined && comment.startSide !== comment.side)
    return t("githubReview.inlineRangeSides", {
      path,
      start,
      startSide: sideOf(comment.startSide),
      line,
      side,
    });
  return t("githubReview.inlineRange", { path, side, start, line });
}

function InlineReviewComment({
  comment,
  initiallyOpen,
}: {
  readonly initiallyOpen: boolean;
  readonly comment: Review["comments"][number];
}): ReactNode {
  const t = useTranslate();
  const path = visibleApprovalText(comment.path);
  const label = inlineLabel(comment, path.text, t);
  const body = visibleApprovalText(comment.body, true);
  return (
    <details className={disclosure.cmpResultMore} open={initiallyOpen}>
      <summary>{label}</summary>
      <ApprovalText visible={{ text: body.text, count: body.count + path.count }} label={label} />
    </details>
  );
}

export function GitHubReviewConfirmation({ review }: { readonly review: Review }): ReactNode {
  const t = useTranslate();
  const exact = visibleApprovalText(review.body, true);
  const { body, provenance } = splitGitHubReviewProvenance(exact.text);
  const reply = review.replyTo;
  const action =
    reply === undefined
      ? t(EVENTS[review.event])
      : t("githubReview.reply", { author: visibleApprovalText(reply.author).text });
  return (
    <div className={styles.cmpReviewContent}>
      <p>
        <strong>{action}</strong>
        {" – "}
        {review.repository} #{review.number}
      </p>
      <p>
        {t(
          reply === undefined ? "githubReview.consequenceReview" : "githubReview.consequenceReply",
        )}
      </p>
      {reply === undefined ? null : <ReplyTarget reply={reply} />}
      <HiddenCharacters count={exact.count} />
      <div className={styles.cmpReviewPreview}>
        <SafeMarkdown source={body} />
      </div>
      <details className={disclosure.cmpResultMore}>
        <summary>{t("githubReview.exactText")}</summary>
        <ApprovalText visible={exact} label={t("githubReview.text")} markHidden={false} />
      </details>
      <ReviewMetadata review={review} provenance={provenance} />
      <InlineReviewComments comments={review.comments} />
    </div>
  );
}

function ReviewMetadata({
  review,
  provenance,
}: {
  readonly review: Review;
  readonly provenance: string | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <details className={disclosure.cmpResultMore}>
      <summary>{t("githubReview.details")}</summary>
      <dl className={styles.cmpReviewMetadata}>
        <dt>{t("githubReview.head")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.head}</code>
        </dd>
        {review.base === undefined ? null : <BaseRevision base={review.base} />}
        {provenance === undefined ? null : (
          <GitHubReviewProvenanceFields provenance={provenance} includeHead={false} />
        )}
        <dt>{t("githubReview.digest")}</dt>
        <dd>
          <code className={styles.cmpDiffRaw}>{review.digest}</code>
        </dd>
      </dl>
    </details>
  );
}

const PROVENANCE_FIELDS = [
  ["Head ", "githubReview.head"],
  ["Template ", "githubReview.provenanceTemplate"],
  ["Template revision ", "githubReview.provenanceRevision"],
  ["Check ", "githubReview.provenanceValidation"],
] as const satisfies readonly (readonly [string, WidgetMessageKey])[];

function templateRevisionField(field: string): boolean {
  return /^Template revision (?:none|[a-f0-9]{40}|local revision \d+ [a-f0-9]{64})$/u.test(field);
}

function provenanceField(values: readonly string[], prefix: string): string | undefined {
  if (prefix === "Template revision ") return values.find(templateRevisionField);
  return values.find(
    (field) =>
      field.startsWith(prefix) && (prefix !== "Template " || !templateRevisionField(field)),
  );
}

export function GitHubReviewProvenanceFields({
  provenance,
  includeHead = true,
}: {
  readonly provenance: string;
  readonly includeHead?: boolean;
}): ReactNode {
  const t = useTranslate();
  const values = provenance.split(" | ").slice(1);
  return (
    <>
      {PROVENANCE_FIELDS.flatMap(([prefix, label]) => {
        if (prefix === "Head " && !includeHead) return [];
        const field = provenanceField(values, prefix);
        if (field === undefined) return [];
        const value = field.slice(prefix.length);
        return (
          <Fragment key={label}>
            <dt>{t(label)}</dt>
            <dd>{value === "none" ? t("githubReview.provenanceNone") : value}</dd>
          </Fragment>
        );
      })}
      {values.includes("Prepared with Keiko") ? (
        <>
          <dt>{t("githubReview.provenanceDisclosure")}</dt>
          <dd>{t("githubReview.preparedByKeiko")}</dd>
        </>
      ) : null}
    </>
  );
}

function InlineReviewComments({ comments }: { readonly comments: Review["comments"] }): ReactNode {
  const t = useTranslate();
  if (comments.length === 0) return null;
  return (
    <>
      <p>{t("githubReview.fileComments", { count: String(comments.length) })}</p>
      {comments.map((comment, index) => (
        <InlineReviewComment
          key={`${comment.path}:${comment.side}:${String(comment.startLine ?? comment.line)}:${String(comment.line)}:${String(index)}`}
          comment={comment}
          initiallyOpen={index < 3}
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
