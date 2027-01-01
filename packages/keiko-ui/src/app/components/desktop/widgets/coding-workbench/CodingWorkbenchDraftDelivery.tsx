"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import {
  isDeliveredDraftDeliveryPhase,
  isDraftDeliveryBranchBinding,
  isDraftDeliveryIssueBinding,
  type DraftDeliveryBinding,
  type DraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type {
  WorkbenchDescriptionDraftReview,
  WorkbenchDescriptionStatus,
} from "@oscharko-dev/keiko-contracts/runtime/workbench-description-status";
import { validateCodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { correlationIdOf } from "@/lib/client-error-summary";
import {
  getCodingWorkbenchRuntimeDescriptionDraft,
  type CodingWorkbenchDescriptionDraftResult,
} from "@/lib/coding-workbench-runtime-api";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";

/** Durable facts only. A restored proposal does not restore approval authority. */
export function CodingWorkbenchDraftDelivery({
  snapshot,
  statedInCard = false,
  onReviewDescription,
  reviewDraft = getCodingWorkbenchRuntimeDescriptionDraft,
}: {
  /** The result card says that this push or pull request did not happen, and why. */
  readonly statedInCard?: boolean;
  readonly snapshot: CodingWorkbenchRuntimeSnapshot | undefined;
  readonly onReviewDescription?: ((target: WorkbenchDescriptionReviewTarget) => void) | undefined;
  readonly reviewDraft?: WorkbenchDescriptionDraftReader;
}): ReactNode {
  const parsed = validateCodingWorkbenchRuntimeSnapshot(snapshot);
  const delivery = parsed.ok ? parsed.value.draftDelivery : undefined;
  const descriptionStatus = parsed.ok ? parsed.value.descriptionStatus : undefined;
  const shownDelivery = statedInCard ? deliveredRecord(delivery) : delivery;
  useDraftDeliveryDiagnostic(shownDelivery, snapshot?.runId);
  if (delivery === undefined && descriptionStatus === undefined) return null;
  return (
    <>
      <DraftDeliveryCard delivery={shownDelivery} />
      <WorkbenchDescriptionCard
        status={descriptionStatus}
        delivery={delivery}
        runId={snapshot?.runId}
        onReview={onReviewDescription}
        reviewDraft={reviewDraft}
      />
    </>
  );
}

function deliveredRecord(
  delivery: DraftDeliveryRecord | undefined,
): DraftDeliveryRecord | undefined {
  return delivery !== undefined && isDeliveredDraftDeliveryPhase(delivery.phase)
    ? delivery
    : undefined;
}

function useDraftDeliveryDiagnostic(
  delivery: DraftDeliveryRecord | undefined,
  runId: string | undefined,
): void {
  const phase = delivery?.phase;
  const head = delivery?.binding.headSha;
  useEffect(() => {
    if (phase === undefined) return;
    reportCodingWorkbenchInteraction({
      interaction: "delivery-step-shown",
      deliveryStep: "draft-delivery",
      deliveryState: phase,
    });
  }, [phase, head, runId]);
}

// #3386/#3387: a "push-proposed"/"pr-proposed" phase is a pending delivery-substrate permission
// request (productionDraftDeliveryRuntime.ts `requestDraftDeliveryApproval` — actionKind "push" |
// "pull-request", actionClass "delivery-substrate"). This card stays read-only (Durable facts only,
// per its own contract above): the actual approve/deny control is the existing bounded-action review
// surface every other pending tool permission already uses (`codingWorkbench.approval.*`) — adding a
// second approve affordance here would be a duplicate authority for the SAME pending request. This
// hint only points the user at that existing surface.
const PENDING_APPROVAL_PHASES: ReadonlySet<DraftDeliveryRecord["phase"]> = new Set([
  "push-proposed",
  "pr-proposed",
]);

function PendingApprovalHint({
  phase,
}: {
  readonly phase: DraftDeliveryRecord["phase"];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!PENDING_APPROVAL_PHASES.has(phase)) return null;
  return (
    <p className={styles.helpText} data-testid="cwb-draft-delivery-approval-hint">
      {t("codingWorkbench.draftDelivery.pendingApprovalHint")}
    </p>
  );
}

function DraftDeliveryCard({
  delivery,
}: {
  readonly delivery: DraftDeliveryRecord | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (delivery === undefined) return null;
  return (
    <section className={styles.card} aria-label={t("codingWorkbench.draftDelivery.title")}>
      <h3 className={styles.approvalResearchTitle}>{t("codingWorkbench.draftDelivery.title")}</h3>
      <output
        data-testid="cwb-draft-delivery-state"
        data-state={delivery.phase}
        data-reason={delivery.reason}
      >
        {t(`codingWorkbench.draftDelivery.phase.${delivery.phase}`)}
      </output>
      <p className={styles.helpText}>
        {t(`codingWorkbench.draftDelivery.reason.${delivery.reason}`)}
      </p>
      <PendingApprovalHint phase={delivery.phase} />
      <ObservedPullRequest delivery={delivery} t={t} />
      <DeliveryBinding delivery={delivery} t={t} />
    </section>
  );
}

/** #3390: the proposal is optional. A delivered pull request always has a governed description
 * surface to open; the retained draft is what may have lapsed. Carrying the pull request alone lets
 * the card hand the operator that surface instead of nothing. */
export interface WorkbenchDescriptionReviewTarget {
  readonly ownerAndRepo: string;
  readonly prNumber: number;
  readonly proposalId?: string;
  readonly snapshotDigest?: string;
}

interface WorkbenchDescriptionDraftTarget {
  readonly runId: string;
  readonly proposalId: string;
  readonly snapshotDigest: string;
  readonly draftDigest: string;
}

type WorkbenchDescriptionDraftReader = (
  runId: string,
  proposalId: string,
  snapshotDigest: string,
  draftDigest: string,
  signal?: AbortSignal,
) => Promise<CodingWorkbenchDescriptionDraftResult>;

function descriptionDraftTargetKey(target: WorkbenchDescriptionDraftTarget | undefined): string {
  return target === undefined
    ? ""
    : [target.runId, target.proposalId, target.snapshotDigest, target.draftDigest].join("\u0000");
}

function draftMatchesTarget(
  draft: WorkbenchDescriptionDraftReview,
  target: WorkbenchDescriptionDraftTarget,
): boolean {
  return (
    draft.proposalId === target.proposalId &&
    draft.artifact.binding.snapshotDigest === target.snapshotDigest &&
    draft.artifact.artifactDigest === target.draftDigest
  );
}

// Review comment 3941638345 (#3394, T44 artifact-digest binding): the server-side
// `descriptionDraftValidator` (coding-workbench-runtime-api.ts) already rejects a fetched draft
// whose artifact digest does not match the requested `draftDigest` — but `reviewDraft` is an
// injected seam (the `reviewDraft` prop, defaulted to the real fetch) that a caller or test can
// resolve directly, bypassing that server-side check. Before this fix, a resolved draft that failed
// `draftMatchesTarget` was dropped in the `.then()` below with no diagnostic and no operator-visible
// state — indistinguishable from a request that never completed. Body-free: proposal id and
// truncated (12-char) digests only, never the artifact markdown.
function draftMismatchReason(
  target: WorkbenchDescriptionDraftTarget,
  draft: WorkbenchDescriptionDraftReview,
): "proposal-mismatch" | "snapshot-mismatch" | "digest-mismatch" {
  if (draft.proposalId !== target.proposalId) return "proposal-mismatch";
  if (draft.artifact.binding.snapshotDigest !== target.snapshotDigest) return "snapshot-mismatch";
  return "digest-mismatch";
}

function draftMismatchDiagnostic(
  target: WorkbenchDescriptionDraftTarget,
  draft: WorkbenchDescriptionDraftReview,
): string {
  const reason = draftMismatchReason(target, draft);
  const expected = target.draftDigest.slice(0, 12);
  const actual = draft.artifact.artifactDigest.slice(0, 12);
  return `[keiko] workbench description draft rejected: ${reason} proposal ${target.proposalId} expected ${expected} actual ${actual}`;
}

function descriptionReviewTarget(
  status: WorkbenchDescriptionStatus,
  delivery: DraftDeliveryRecord | undefined,
): WorkbenchDescriptionReviewTarget | undefined {
  const pullRequest = delivery?.pullRequest;
  if (pullRequest?.state !== "open") return undefined;
  const target = { ownerAndRepo: pullRequest.repository, prNumber: pullRequest.number };
  // With a retained proposal the card opens the EXACT generated draft. Without one — the retention
  // lapsed, or generation was blocked — it opens the same governed surface on the pull request
  // alone, where the operator can still write and apply a description. Never nothing.
  return status.proposalId === undefined || status.snapshotDigest === null
    ? target
    : { ...target, proposalId: status.proposalId, snapshotDigest: status.snapshotDigest };
}

function descriptionDraftTarget(
  status: WorkbenchDescriptionStatus,
  delivery: DraftDeliveryRecord | undefined,
  runId: string | undefined,
): WorkbenchDescriptionDraftTarget | undefined {
  if (
    runId === undefined ||
    status.proposalId === undefined ||
    status.snapshotDigest === null ||
    status.draftDigest === null ||
    delivery?.pullRequest !== undefined
  ) {
    return undefined;
  }
  return {
    runId,
    proposalId: status.proposalId,
    snapshotDigest: status.snapshotDigest,
    draftDigest: status.draftDigest,
  };
}

function descriptionFacts(
  status: WorkbenchDescriptionStatus,
  t: CodingWorkbenchTranslate,
): readonly DeliveryFact[] {
  return [
    { id: "headSha", label: t("codingWorkbench.descriptionStatus.head"), value: status.headSha },
    {
      id: "generationVersion",
      label: t("codingWorkbench.descriptionStatus.generation"),
      value: String(status.generationVersion),
    },
  ];
}

// #3401: content-free status for the automatically generated description draft. Reviewing opens
// #3399's existing exact-proposal surface; approval and apply remain exclusively in that surface.
function WorkbenchDescriptionCard({
  status,
  delivery,
  runId,
  onReview,
  reviewDraft,
}: {
  readonly status: WorkbenchDescriptionStatus | undefined;
  readonly delivery: DraftDeliveryRecord | undefined;
  readonly runId: string | undefined;
  readonly onReview: ((target: WorkbenchDescriptionReviewTarget) => void) | undefined;
  readonly reviewDraft: WorkbenchDescriptionDraftReader;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (status === undefined) return null;
  // "generation-unavailable" only says a draft cannot be written in this context (no remote, no
  // snapshot, nothing configured): nothing a person can act on, so no blocked card (U-50). Real
  // failures, lapses and denials keep theirs.
  const reason = status.reason;
  if (reason === "generation-unavailable") return null;
  const reviewTarget = descriptionReviewTarget(status, delivery);
  const draftTarget = descriptionDraftTarget(status, delivery, runId);
  return (
    <section className={styles.card} aria-label={t("codingWorkbench.descriptionStatus.title")}>
      <h3 className={styles.approvalResearchTitle}>
        {t("codingWorkbench.descriptionStatus.title")}
      </h3>
      <output
        data-testid="cwb-description-status"
        data-state={status.state}
        data-reason={status.reason}
      >
        {t(`codingWorkbench.descriptionStatus.state.${status.state}`)}
      </output>
      <p className={styles.helpText}>{t(`codingWorkbench.descriptionStatus.reason.${reason}`)}</p>
      <DeliveryFacts facts={descriptionFacts(status, t)} />
      <WorkbenchDescriptionReview
        applicationTarget={reviewTarget}
        draftTarget={draftTarget}
        onReview={onReview}
        reviewDraft={reviewDraft}
      />
    </section>
  );
}

function WorkbenchDescriptionReview({
  applicationTarget,
  draftTarget,
  onReview,
  reviewDraft,
}: {
  readonly applicationTarget: WorkbenchDescriptionReviewTarget | undefined;
  readonly draftTarget: WorkbenchDescriptionDraftTarget | undefined;
  readonly onReview: ((target: WorkbenchDescriptionReviewTarget) => void) | undefined;
  readonly reviewDraft: WorkbenchDescriptionDraftReader;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { draft, unavailable, openDraft } = useWorkbenchDraftReview(draftTarget, reviewDraft);
  if (applicationTarget !== undefined && onReview !== undefined) {
    return (
      <DescriptionReviewButton
        retained={applicationTarget.proposalId !== undefined}
        onClick={() => onReview(applicationTarget)}
      />
    );
  }
  if (draftTarget === undefined) return null;
  return (
    <>
      <DescriptionReviewButton onClick={openDraft} />
      {draft === undefined ? null : (
        <textarea
          className={styles.cmpDescriptionDraft}
          data-testid="cwb-description-draft"
          aria-label={t("codingWorkbench.descriptionStatus.title")}
          readOnly
          rows={8}
          value={draft.artifact.markdown}
        />
      )}
      {unavailable ? (
        <p className={styles.helpText}>{t("codingWorkbench.descriptionStatus.unavailable")}</p>
      ) : null}
    </>
  );
}

function useWorkbenchDraftReview(
  draftTarget: WorkbenchDescriptionDraftTarget | undefined,
  reviewDraft: WorkbenchDescriptionDraftReader,
): {
  readonly draft: WorkbenchDescriptionDraftReview | undefined;
  readonly unavailable: boolean;
  readonly openDraft: () => void;
} {
  const [draft, setDraft] = useState<WorkbenchDescriptionDraftReview>();
  const [unavailable, setUnavailable] = useState(false);
  const reviewGeneration = useRef(0);
  const targetKey = descriptionDraftTargetKey(draftTarget);
  useEffect(() => {
    reviewGeneration.current += 1;
    setDraft(undefined);
    setUnavailable(false);
    return (): void => {
      reviewGeneration.current += 1;
    };
  }, [targetKey]);
  const openDraft = useCallback((): void => {
    if (draftTarget === undefined) return;
    const generation = ++reviewGeneration.current;
    reviewDraft(
      draftTarget.runId,
      draftTarget.proposalId,
      draftTarget.snapshotDigest,
      draftTarget.draftDigest,
    )
      .then((result) => {
        if (reviewGeneration.current !== generation) return;
        if (draftMatchesTarget(result.draft, draftTarget)) {
          setDraft(result.draft);
          return;
        }
        setUnavailable(true);
        reportClientDiagnostic(draftMismatchDiagnostic(draftTarget, result.draft), {
          correlationId: draftTarget.runId,
        });
      })
      .catch((error: unknown) => {
        if (reviewGeneration.current !== generation) return;
        setUnavailable(true);
        reportClientDiagnostic("[keiko] workbench description draft review failed", {
          correlationId: correlationIdOf(error) ?? draftTarget.runId,
        });
      });
  }, [draftTarget, reviewDraft]);
  return { draft, unavailable, openDraft };
}

/** Names what the click actually does. Offering "Review exact draft" when no draft is retained
 * would promise something the surface cannot deliver. */
function DescriptionReviewButton({
  retained = true,
  onClick,
}: {
  readonly retained?: boolean;
  readonly onClick: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <button
      type="button"
      className={styles.button}
      onClick={onClick}
      data-testid={retained ? "cwb-description-review" : "cwb-description-write"}
    >
      {t(
        retained
          ? "codingWorkbench.descriptionStatus.review"
          : "codingWorkbench.descriptionStatus.write",
      )}
    </button>
  );
}

function ObservedPullRequest({
  delivery,
  t,
}: {
  readonly delivery: DraftDeliveryRecord;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const pr = delivery.pullRequest;
  if (pr === undefined) return null;
  const draftLabel = pr.isDraft ? "draft" : "notDraft";
  const observedState = t(`codingWorkbench.draftDelivery.remote.${pr.state}`);
  const observedDraft = t(`codingWorkbench.draftDelivery.remote.${draftLabel}`);
  return (
    <div className={styles.approvalResearch}>
      <a
        className={styles["cmp-draft-delivery-link"]}
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("codingWorkbench.draftDelivery.pullRequest", { number: pr.number })}
      </a>
      <DeliveryFacts
        facts={[
          {
            id: "remoteState",
            label: t("codingWorkbench.draftDelivery.remoteState"),
            value: `${observedState} · ${observedDraft}`,
          },
          {
            id: "remoteHead",
            label: t("codingWorkbench.draftDelivery.remoteHead"),
            value: pr.headSha,
          },
          {
            id: "remoteBase",
            label: t("codingWorkbench.draftDelivery.remoteBase"),
            value: pr.baseSha,
          },
        ]}
      />
    </div>
  );
}

function DeliveryBinding({
  delivery,
  t,
}: {
  readonly delivery: DraftDeliveryRecord;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <details className={styles.approvalResearch}>
      <summary className={styles["cmp-approval-commit-summary"]}>
        {t("codingWorkbench.draftDelivery.details")}
        <DisclosureChevron />
      </summary>
      <DeliveryBindingFacts delivery={delivery} t={t} />
    </details>
  );
}

export function DeliveryBindingFacts({
  delivery,
  t,
  includeRecord = true,
  server,
}: {
  readonly delivery: DraftDeliveryRecord;
  readonly server?: string | undefined;
  readonly t: CodingWorkbenchTranslate;
  /**
   * The approval card shows the exact target the human approves and leaves out the record's own
   * proposal id and time (#3907, owner: less is more); the status card keeps them for observation.
   */
  readonly includeRecord?: boolean;
}): ReactNode {
  const target = delivery.binding;
  return (
    <DeliveryFacts
      facts={[
        ...deliveryIdentityFacts(target, t),
        ...(server === undefined
          ? []
          : [{ id: "server", label: t("codingWorkbench.draftDelivery.server"), value: server }]),
        { id: "headRef", label: t("codingWorkbench.draftDelivery.headRef"), value: target.headRef },
        { id: "headSha", label: t("codingWorkbench.draftDelivery.headSha"), value: target.headSha },
        { id: "baseRef", label: t("codingWorkbench.draftDelivery.baseRef"), value: target.baseRef },
        { id: "baseSha", label: t("codingWorkbench.draftDelivery.baseSha"), value: target.baseSha },
        ...(includeRecord ? deliveryRecordFacts(delivery, t) : []),
      ]}
    />
  );
}

function deliveryRecordFacts(
  delivery: DraftDeliveryRecord,
  t: CodingWorkbenchTranslate,
): readonly DeliveryFact[] {
  return [
    {
      id: "proposalId",
      label: t("codingWorkbench.draftDelivery.proposal"),
      value: delivery.proposalId,
    },
    {
      id: "recordedAt",
      label: t("codingWorkbench.draftDelivery.recordedAt"),
      value: delivery.recordedAt,
    },
  ];
}

// An issue-bound delivery names its repository and accepted issue. An issue-free run on a GitHub
// origin names its repository alone, because no issue exists to name (ADR-0086 D13). An issue-free
// branch push to any other remote names neither, and names the remote it pushes to instead
// (ADR-0085 D1b).
function deliveryIdentityFacts(
  target: DraftDeliveryBinding,
  t: CodingWorkbenchTranslate,
): readonly DeliveryFact[] {
  if (isDraftDeliveryBranchBinding(target))
    return [
      {
        id: "remote",
        label: t("codingWorkbench.draftDelivery.remoteName"),
        value: target.remoteAlias,
      },
    ];
  const repository: DeliveryFact = {
    id: "repository",
    label: t("codingWorkbench.draftDelivery.repository"),
    value: target.repository,
  };
  if (!isDraftDeliveryIssueBinding(target)) return [repository];
  return [
    repository,
    {
      id: "issueNumber",
      label: t("codingWorkbench.draftDelivery.issue"),
      value: `#${String(target.issueNumber)}`,
    },
  ];
}

// #3390: `id` is the fact's stable, locale-independent identity; `label` is what the operator
// reads. Keying the row (and React's list) on the label meant a fact could only be located by
// knowing the current translation, and two facts whose labels collide in some locale would have
// collided as React keys too.
interface DeliveryFact {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

function DeliveryFacts({ facts }: { readonly facts: readonly DeliveryFact[] }): ReactNode {
  return (
    <dl className={styles.approvalFacts}>
      {facts.map(({ id, label, value }) => (
        <div className={styles.approvalFact} data-fact={id} key={id}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
