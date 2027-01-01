"use client";

// The one question before the person's commits or a new pull request leave the computer
// (design-system/git-window.html#send). Every fact is the server's; nothing is worked out here.

import type { ReactNode } from "react";
import type {
  GitPersonPullRequestReview,
  GitPersonPushReview,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import styles from "./PersonSendConfirmDialog.module.css";

interface AnswerProps {
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

type Fact = readonly [label: string, value: string];

function Facts({ facts }: { readonly facts: readonly Fact[] }): ReactNode {
  return (
    <dl className={styles.cmpFacts}>
      {facts.map(([label, value]) => (
        <div key={label} className={styles.cmpFact}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Repository and server of a connected GitHub Pod, or the address the commits go to. */
function placeFacts(
  review: {
    readonly repository?: string | undefined;
    readonly server?: string | undefined;
    readonly destination?: string;
  },
  t: OptionalWidgetTranslate,
): readonly Fact[] {
  const { repository, server, destination } = review;
  if (repository !== undefined && server !== undefined)
    return [
      [t("gitClientWindow.confirm.push.repository"), repository],
      [t("gitClientWindow.confirm.push.server"), server],
    ];
  return destination === undefined
    ? []
    : [[t("gitClientWindow.confirm.push.address"), destination]];
}

function branchText(review: GitPersonPushReview, t: OptionalWidgetTranslate): string {
  const { sourceBranch: branch, targetBranch: target, targetState } = review;
  const isNew = targetState === "new";
  if (branch !== target)
    return t(
      isNew
        ? "gitClientWindow.confirm.push.branchOtherNew"
        : "gitClientWindow.confirm.push.branchOther",
      { branch, target },
    );
  return isNew ? t("gitClientWindow.confirm.push.branchNew", { branch }) : branch;
}

function pushTitle(count: number | undefined, t: OptionalWidgetTranslate): string {
  if (count === undefined || count === 0) return t("gitClientWindow.confirm.push.titleUnknown");
  return count === 1
    ? t("gitClientWindow.confirm.push.titleOne")
    : t("gitClientWindow.confirm.push.title", { count });
}

/** Both the toolbar and the question speak from the same server review. */
export function pushReviewCountText(count: number | undefined, t: OptionalWidgetTranslate): string {
  if (count === undefined) return t("gitClientWindow.confirm.push.unknown");
  if (count === 0) return t("gitClientWindow.confirm.push.upToDate");
  return pushTitle(count, t);
}

function PushCommits({ review }: { readonly review: GitPersonPushReview }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { commitCount, commits } = review;
  if (commitCount === undefined || commitCount === 0)
    return <p className={styles.cmpNote}>{pushReviewCountText(commitCount, t)}</p>;
  const more = commitCount - commits.length;
  return (
    <details className={styles.cmpCommits}>
      <summary>
        {commitCount === 1
          ? t("gitClientWindow.confirm.push.showOne")
          : t("gitClientWindow.confirm.push.show", { count: commitCount })}
      </summary>
      <ol>
        {commits.map((commit) => (
          <li key={commit.id}>{commit.subject}</li>
        ))}
      </ol>
      {more > 0 ? (
        <p className={styles.cmpNote}>
          {more === 1
            ? t("gitClientWindow.confirm.push.moreOne")
            : t("gitClientWindow.confirm.push.more", { count: more })}
        </p>
      ) : null}
      <p className={styles.cmpNote}>{t("gitClientWindow.confirm.push.asOf")}</p>
    </details>
  );
}

function PushStays({ review }: { readonly review: GitPersonPushReview }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { uncommittedCount: count, localPushStepsSkipped } = review;
  return (
    <>
      {count === 0 ? null : (
        <p className={styles.cmpNote}>
          {count === 1
            ? t("gitClientWindow.confirm.push.uncommittedOne")
            : t("gitClientWindow.confirm.push.uncommitted", { count })}
        </p>
      )}
      {localPushStepsSkipped ? (
        <p className={styles.cmpNote}>{t("gitClientWindow.confirm.push.localSteps")}</p>
      ) : null}
    </>
  );
}

export function PersonPushConfirmDialog({
  review,
  headCommit,
  ...answer
}: AnswerProps & {
  readonly review: GitPersonPushReview;
  readonly headCommit?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <ConfirmDialog
      {...answer}
      title={pushTitle(review.commitCount, t)}
      body={t("gitClientWindow.confirm.push.body")}
      cancelLabel={t("gitClientWindow.confirm.cancel")}
      confirmLabel={t("gitClientWindow.confirm.push.action")}
      cancelFocusKey={review.digest}
    >
      <div className={styles.cmpDetails}>
        <Facts
          facts={[
            ...placeFacts(review, t),
            [t("gitClientWindow.confirm.push.branch"), branchText(review, t)],
            ...(headCommit === undefined
              ? []
              : [[t("gitClientWindow.confirm.headCommit"), headCommit.slice(0, 12)] as const]),
          ]}
        />
        <PushCommits review={review} />
        <PushStays review={review} />
      </div>
    </ConfirmDialog>
  );
}

export function PersonPullRequestConfirmDialog({
  review,
  headCommit,
  ...answer
}: AnswerProps & {
  readonly review: GitPersonPullRequestReview;
  readonly headCommit?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <ConfirmDialog
      {...answer}
      title={t("gitClientWindow.confirm.pr.title")}
      body={t("gitClientWindow.confirm.pr.body")}
      cancelLabel={t("gitClientWindow.confirm.cancel")}
      confirmLabel={t("gitClientWindow.confirm.pr.action")}
      cancelFocusKey={review.digest}
    >
      <Facts
        facts={[
          ...placeFacts(review, t),
          [t("gitClientWindow.confirm.pr.name"), review.title],
          [t("gitClientWindow.confirm.pr.from"), review.headBranch],
          ...(headCommit === undefined
            ? []
            : [[t("gitClientWindow.confirm.headCommit"), headCommit.slice(0, 12)] as const]),
          [t("gitClientWindow.confirm.pr.into"), review.baseBranch],
        ]}
      />
    </ConfirmDialog>
  );
}
