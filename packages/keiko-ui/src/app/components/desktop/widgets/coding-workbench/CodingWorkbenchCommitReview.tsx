"use client";

import { useEffect, type ReactNode } from "react";
import type {
  CodingWorkbenchRuntimePendingPermission,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchRuntimeSnapshot,
} from "@oscharko-dev/keiko-contracts";
import { isNativeActionPermissionRequest } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { validateCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { validateCodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { UseCodingWorkbenchApprovalReviewResult } from "@/lib/useCodingWorkbenchApprovalReview";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";
import { checkName } from "./codingWorkbenchCheckName";

type CommitReview = NonNullable<CodingWorkbenchRuntimePendingApprovalReview["verifiedCommit"]>;

export function StageReviewDiagnostic({
  kind,
  status,
  fileCount,
}: {
  readonly kind: CodingWorkbenchRuntimePendingPermission["actionKind"];
  readonly status: UseCodingWorkbenchApprovalReviewResult["status"];
  readonly fileCount: number;
}): null {
  useEffect(() => {
    if (kind !== "git-stage" && kind !== "git-unstage") return;
    reportCodingWorkbenchInteraction({
      interaction: "delivery-step-shown",
      deliveryStep: kind === "git-stage" ? "stage-review" : "unstage-review",
      deliveryState: status,
    });
  }, [kind, status, fileCount]);
  return null;
}

/** A native OpenCode policy ask (#3897) carries the action it waits on in the review channel. */
export function isNativeActionPermission(
  request: CodingWorkbenchRuntimePendingPermission | undefined,
): boolean {
  return isNativeActionPermissionRequest(request);
}

const REVIEWED_ACTION_KINDS: ReadonlySet<string> = new Set([
  "file-edit",
  "git-stage",
  "git-unstage",
  "commit",
  "push",
  "pull-request",
  "verification-command",
  "git-branch",
]);

export function approvalReviewRequestId(
  request: CodingWorkbenchRuntimePendingPermission | undefined,
): string | undefined {
  if (request === undefined) return undefined;
  if (isNativeActionPermission(request)) return request.requestId;
  return REVIEWED_ACTION_KINDS.has(request.actionKind ?? "") ? request.requestId : undefined;
}

/** The snapshot and authenticated review may advance independently; never display a foreign proposal. */
export function reviewForPermission(
  state: UseCodingWorkbenchApprovalReviewResult,
  request: CodingWorkbenchRuntimePendingPermission,
  snapshot: CodingWorkbenchRuntimeSnapshot | undefined,
): UseCodingWorkbenchApprovalReviewResult {
  if (state.status !== "ready") return { ...state, review: null };
  const review = state.review;
  const validated = validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
    session: "active",
    pending: review,
  });
  if (
    !validated.ok ||
    review?.requestId !== request.requestId ||
    !commitMatchesPermission(review, request, snapshot?.runId) ||
    !deliveryMatchesPermission(review, request, snapshot)
  ) {
    return { ...state, status: "unavailable", review: null };
  }
  return state;
}

function commitMatchesPermission(
  review: CodingWorkbenchRuntimePendingApprovalReview | null,
  request: CodingWorkbenchRuntimePendingPermission,
  runId: string | undefined,
): boolean {
  const commit = review?.verifiedCommit;
  return request.actionKind === "commit"
    ? commit !== undefined && commit.result.runId === runId
    : commit === undefined;
}

function deliveryMatchesPermission(
  review: CodingWorkbenchRuntimePendingApprovalReview | null,
  request: CodingWorkbenchRuntimePendingPermission,
  snapshot: CodingWorkbenchRuntimeSnapshot | undefined,
): boolean {
  const delivery = review?.draftDelivery;
  if (request.actionKind !== "push" && request.actionKind !== "pull-request")
    return delivery === undefined;
  if (delivery === undefined || snapshot === undefined) return false;
  const phase = request.actionKind === "push" ? "push-proposed" : "pr-proposed";
  return (
    delivery.record.phase === phase &&
    validateCodingWorkbenchRuntimeSnapshot({
      ...snapshot,
      draftDelivery: delivery.record,
    }).ok
  );
}

export function CodingWorkbenchCommitReview({
  commit,
  t,
}: {
  readonly commit: CommitReview | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (commit === undefined) return null;
  return (
    <>
      <section
        className={styles.approvalResearch}
        aria-label={t("codingWorkbench.approval.commit.message")}
      >
        <h3 className={styles.approvalResearchTitle}>
          {t("codingWorkbench.approval.commit.message")}
        </h3>
        <pre
          className={styles["cmp-approval-commit-message"]}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- bounded message scroll region must be keyboard reachable
          tabIndex={0}
        >
          {commit.message}
        </pre>
      </section>
      <CoveredChecks
        checks={commit.result.coveredChecks}
        title={t("codingWorkbench.approval.commit.checks")}
        t={t}
      />
      <CodingWorkbenchCommitBinding result={commit.result} t={t} />
    </>
  );
}

// Which checks, of which packages, passed on exactly the change this commit holds (FU-1221-37.1).
export function CoveredChecks({
  checks,
  title,
  t,
}: {
  readonly checks: CommitReview["result"]["coveredChecks"];
  readonly title: string;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (checks === undefined) return null;
  return (
    <section className={styles.approvalResearch} aria-label={title}>
      <h3 className={styles.approvalResearchTitle}>{title}</h3>
      <ul className={styles["cmp-approval-commit-checks"]}>
        {checks.map((check) => (
          <li key={`${check.kind} ${check.packageDir}`}>{checkName(t, check)}</li>
        ))}
      </ul>
    </section>
  );
}

export function CodingWorkbenchCommitBinding({
  result,
  t,
}: {
  readonly result: CommitReview["result"];
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <details className={styles.approvalResearch}>
      <summary className={styles["cmp-approval-commit-summary"]}>
        {t("codingWorkbench.approval.commit.binding")}
        <DisclosureChevron />
      </summary>
      <dl className={styles.approvalFacts}>
        {commitBindingFacts(result, t).map(({ id, label, value }) => (
          <div className={styles.approvalFact} data-fact={id} key={id}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

// #3390: `id` is the fact's stable, locale-independent identity; `label` is what the operator
// reads. Mirrors `DeliveryFacts` on the delivery card and `Fact` on the CI card.
function commitBindingFacts(
  result: CommitReview["result"],
  t: CodingWorkbenchTranslate,
): readonly { readonly id: string; readonly label: string; readonly value: string }[] {
  return [
    {
      id: "proposalId",
      label: t("codingWorkbench.approval.commit.proposal"),
      value: result.proposalId,
    },
    {
      id: "verificationEvidenceId",
      label: t("codingWorkbench.approval.commit.verification"),
      value: result.verificationEvidenceId,
    },
    { id: "baseSha", label: t("codingWorkbench.approval.commit.base"), value: result.baseSha },
    {
      id: "parentSha",
      label: t("codingWorkbench.approval.commit.parent"),
      value: result.parentSha,
    },
    {
      id: "stagedTreeDigest",
      label: t("codingWorkbench.approval.commit.tree"),
      value: result.stagedTreeDigest,
    },
    {
      id: "messageDigest",
      label: t("codingWorkbench.approval.commit.messageDigest"),
      value: result.messageDigest,
    },
  ];
}
