"use client";

import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useEffect, type ReactNode } from "react";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import type { JourneyOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-journey-outcome";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { ApiError, proposePrMarkReady, type GitDeliveryPrMarkReadyInput } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { RetryMessage } from "./CodingWorkbenchChanges";
import { JourneyDetails } from "./_JourneyDetails";
import {
  canProposeJourneyReady,
  matchesJourneySnapshot,
  journeyDisplayState,
} from "./_journeyPresentation";
import { useJourneyActions, type JourneyActionFailure } from "./_useJourneyActions";
import { useJourneyClock } from "./_useJourneyClock";
import common from "./CodingWorkbenchWindow.module.css";
import styles from "./CodingWorkbenchJourneyOutcome.module.css";

/** A bounded, content-free join of the run's live changed-file data (AC2) — a count and a
 * truncation flag only, never a path or diff body. */
export interface CodingWorkbenchJourneyChangedFilesSummary {
  readonly status: "loading" | "ready" | "unavailable";
  /** Files in the listed (possibly bounded) list. */
  readonly fileCount: number;
  /** The exact number of changed files; above `fileCount` when the list is bounded. */
  readonly totalCount: number;
  readonly truncated: boolean;
}
export interface CodingWorkbenchJourneyOutcomeProps {
  readonly snapshot: CodingWorkbenchRuntimeSnapshot | undefined;
  readonly outcome: JourneyOutcome | undefined;
  readonly onRefresh?: () => void | Promise<void>;
  readonly onProposeReady?: () => void | Promise<void>;
  readonly busy?: boolean;
  readonly changedFiles?: CodingWorkbenchJourneyChangedFilesSummary;
  /**
   * The narrow `pr-mark-ready` approval/execute path (#3389 AC3) is now live: `POST
   * /api/git-delivery/pr/mark-ready/approve` mints the one-use claim and `POST
   * /api/git-delivery/pr/mark-ready/execute` redeems it (prMarkReadyExecution.ts). The Coding
   * Workbench window builds `onProposeReady` and `markReadyAvailable` from
   * `createPrMarkReadyProposeHandler` below, computed from this same `outcome`, rather than
   * re-deriving the request shape. Until the caller passes `true` here — meaning a genuine request
   * could be built AND `onProposeReady` is backed by it — the ready-for-review control renders
   * visibly but stays a closed, non-clickable "approval path pending" state, never a click that
   * silently does nothing or reaches a generic command with no approval bound to it (the generic
   * `pr-update` transition must not be presented as this approval path — epic #3384 correction 1).
   */
  readonly markReadyAvailable?: boolean;
}

// The server's mint route requires `baseRef` to be a base branch NAME, never a fully-qualified ref
// (`isBaseBranchName`, prMarkReadyExecution.ts): the same `isSafeGitRefName` + "not refs/-prefixed"
// composition `GitPullRequestIdentity`'s own `baseRef` field is validated with at the wire boundary
// (git-pull-request-identity.ts's `validBranch`), reused here rather than restated so a value this
// helper accepts can never fail the server's stricter-in-spirit, format-compatible check.
function isKnownBaseRef(value: string | undefined): value is string {
  return value !== undefined && isSafeGitRefName(value) && !value.startsWith("refs/");
}

/**
 * Derives the exact pr-mark-ready mint/execute request from a JourneyOutcome's own observed remote
 * identity and CI readiness snapshot — undefined when any bound fact, including the PR's base
 * branch name, is missing or unusable. An incomplete or stale observation can never be proposed as
 * ready: every field this binds is a fact the journey read actually observed, never guessed or
 * defaulted (AC3's "base/head SHAs, a readiness digest, the current draft state" binding; #3389
 * repair: `baseRef` must come from the observed identity, never a default, or the control stays
 * unavailable rather than sending a request the server's mint route unconditionally rejects).
 */
export function prMarkReadyProposalRequestFor(
  outcome: JourneyOutcome,
  projectId: string,
): Omit<GitDeliveryPrMarkReadyInput, "approval"> | undefined {
  const identity = outcome.remote?.identity;
  const readinessDigest = outcome.readiness?.requirementsDigest ?? undefined;
  if (identity === undefined || readinessDigest === undefined) return undefined;
  const baseRef = identity.baseRef;
  if (!isKnownBaseRef(baseRef)) return undefined;
  return {
    projectId,
    ownerAndRepo: identity.repository,
    prExternalId: String(identity.number),
    headSha: identity.headSha,
    baseSha: identity.baseSha,
    baseRef,
    readinessDigest,
  };
}

/**
 * Builds the genuine `onProposeReady` handler for the Coding Workbench window to pass through:
 * mints then immediately redeems the one-use pr-mark-ready approval via the governed BFF routes
 * (`proposePrMarkReady`, api.ts). Returns undefined when the outcome does not yet carry the facts
 * the approval must bind — the caller gates `markReadyAvailable` on that same `undefined` check, so
 * the control is never offered as clickable without a handler genuinely backed by a real request.
 */
export function createPrMarkReadyProposeHandler(
  outcome: JourneyOutcome,
  projectId: string,
): (() => Promise<void>) | undefined {
  const request = prMarkReadyProposalRequestFor(outcome, projectId);
  if (request === undefined) return undefined;
  return async (): Promise<void> => {
    const result = await proposePrMarkReady(request);
    if (result.status === "succeeded") return;
    // B5-2 (epic #3384 audit): carry the already-observed closed-vocabulary reason
    // (`executionErrorCode`, falling back to the outcome `status` itself — both body-free per
    // GitDeliveryPrMarkReadyExecuteResponse) as an `ApiError.code` rather than folding it only into
    // the message string, so `useJourneyActions`' catch block can surface it instead of the
    // undifferentiated "Error" class every plain-thrown `Error` reduces to.
    throw new ApiError(
      result.executionErrorCode ?? result.status,
      `pr-mark-ready-${result.status}`,
      0,
    );
  };
}
/** A historical outcome never reconstructs a grant or completes a provider mutation. */
export function CodingWorkbenchJourneyOutcome(
  props: CodingWorkbenchJourneyOutcomeProps,
): ReactNode {
  const valid = matchesJourneySnapshot(props.outcome, props.snapshot);
  const present = props.outcome !== undefined;
  useEffect(() => {
    if (present && !valid) reportClientDiagnostic("[keiko] journey unavailable: binding-mismatch");
  }, [valid, present]);
  const { snapshot } = props;
  const pullRequest = snapshot?.draftDelivery?.pullRequest;
  if (valid && props.outcome !== undefined && pullRequest !== undefined) {
    return (
      <JourneyCard
        key={props.outcome.binding.runId}
        {...props}
        outcome={props.outcome}
        pullRequestUrl={pullRequest.url}
      />
    );
  }
  // #3633: a draft pull request exists but no handoff status has been observed yet (the first read
  // failed or answered without one). The card and its Refresh, the only way to read it again, stay
  // instead of the whole section disappearing. An outcome that is present but fails validation
  // (foreign, malformed, forged) still renders nothing (CodingWorkbenchJourneyOutcome.security.test).
  if (props.outcome !== undefined || snapshot === undefined || pullRequest === undefined) {
    return null;
  }
  return <JourneyUnavailable runId={snapshot.runId} onRefresh={props.onRefresh} />;
}

// #F review: the retry here used to be a bare `void onRefresh()` — `useCodingWorkbenchJourney`'s
// `refresh` rethrows a failed read, so a transient failure became an unhandled rejection with no
// operator-visible feedback and no way to tell the retry was even attempted. Reuses the SAME
// action-feedback path `JourneyCard` uses (`useJourneyActions`) instead of a second, uncaught retry
// idiom: busy state disables the control, and a failure renders the same body-free alert.
function JourneyUnavailable({
  runId,
  onRefresh,
}: {
  readonly runId: string | undefined;
  readonly onRefresh: CodingWorkbenchJourneyOutcomeProps["onRefresh"];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { busy, failure, invoke } = useJourneyActions(runId);
  return (
    <section className={common.card} aria-label={t("codingWorkbench.journey.title")}>
      <h3 className={common.approvalResearchTitle}>{t("codingWorkbench.journey.title")}</h3>
      <RetryMessage
        text={t("codingWorkbench.journey.unavailable")}
        className={undefined}
        retry={
          onRefresh === undefined
            ? undefined
            : {
                label: t("codingWorkbench.journey.refresh"),
                onRetry: () => void invoke("refresh", onRefresh),
                disabled: busy,
              }
        }
      />
      {busy && (
        <output aria-live="polite" className={common.helpText}>
          {t("codingWorkbench.journey.busy")}
        </output>
      )}
      {failure !== null && (
        <p role="alert" className={styles["cmp-journey-error"]}>
          {t(`codingWorkbench.journey.actionError.${failure.action}`, { reason: failure.reason })}
        </p>
      )}
    </section>
  );
}
function JourneyCard(
  props: CodingWorkbenchJourneyOutcomeProps & {
    readonly outcome: JourneyOutcome;
    readonly pullRequestUrl: string;
  },
): ReactNode {
  const { outcome, snapshot } = props;
  const t = useCodingWorkbenchTranslate();
  const now = useJourneyClock(outcome);
  const state = journeyDisplayState(outcome, now);
  useEffect(() => {
    reportCodingWorkbenchInteraction(
      { interaction: "delivery-step-shown", deliveryStep: "journey", deliveryState: state },
      outcome.binding.runId,
    );
  }, [state, outcome.binding.runId, outcome.binding.headSha]);
  return (
    <section className={common.card} aria-label={t("codingWorkbench.journey.title")}>
      <h3 className={common.approvalResearchTitle}>{t("codingWorkbench.journey.title")}</h3>
      <output
        className={styles["cmp-journey-state"]}
        data-testid="cwb-journey-state"
        data-state={state}
        data-reason={outcome.reason}
      >
        {t(`codingWorkbench.journey.state.${state}`)}
      </output>
      <p className={common.helpText}>{t(`codingWorkbench.journey.reason.${outcome.reason}`)}</p>
      {state === "stale" && (
        <p className={common.helpText}>{t("codingWorkbench.journey.staleHelp")}</p>
      )}
      <JourneyDetails outcome={outcome} pullRequestUrl={props.pullRequestUrl} now={now} />
      <ChangedFilesSummary summary={props.changedFiles} />
      <JourneyControls {...props} ready={canProposeJourneyReady(outcome, snapshot?.state, now)} />
    </section>
  );
}
function ChangedFilesSummary({
  summary,
}: {
  readonly summary: CodingWorkbenchJourneyChangedFilesSummary | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (summary?.status !== "ready") return null;
  const bounded = summary.totalCount > summary.fileCount;
  let text: string;
  if (bounded) {
    text = t("codingWorkbench.changes.changedFilesShowing", {
      count: summary.fileCount,
      total: summary.totalCount,
    });
  } else if (summary.fileCount === 1) text = t("codingWorkbench.journey.changedFiles.one");
  else text = t("codingWorkbench.journey.changedFiles", { count: summary.fileCount });
  return (
    <p className={common.helpText}>
      {text}
      {summary.truncated && !bounded
        ? ` ${t("codingWorkbench.journey.changedFilesTruncated")}`
        : ""}
    </p>
  );
}
interface JourneyProposeState {
  readonly canPropose: boolean;
  readonly pending: boolean;
  readonly propose: () => void;
}

// #3649: a successful mark-ready action left the card showing its pre-action `JourneyOutcome`
// until a manual Refresh, still offering the already-completed action — a second click could
// resubmit it against a PR that is no longer draft. The mark-ready action itself DID succeed
// server-side, so a refresh failure afterward must never be presented as a failed propose-ready;
// it is reported on its own body-free diagnostic instead, and the card simply stays on its
// last-known state until an explicit Refresh (the same recovery `JourneyUnavailable` offers, #F).
async function proposeReadyThenRefresh(
  proposeReady: () => void | Promise<void>,
  refreshJourney: (() => void | Promise<void>) | undefined,
  runId: string,
): Promise<void> {
  await proposeReady();
  if (refreshJourney === undefined) return;
  try {
    await refreshJourney();
  } catch (error) {
    // PR #3625 review: the refresh request's own correlation id and body-free evidence, so this line
    // joins the server's refusal of that request; the run is linked as the parent operation.
    const correlationId = correlationIdOf(error);
    reportClientDiagnostic("[keiko] journey action: post-propose-ready refresh failed", {
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
      ...(correlationId === undefined ? {} : { correlationId }),
      parentCorrelationId: runId,
    });
  }
}

function useJourneyProposeState(
  props: CodingWorkbenchJourneyOutcomeProps & {
    readonly outcome: JourneyOutcome;
    readonly ready: boolean;
  },
  busy: boolean,
  invoke: ReturnType<typeof useJourneyActions>["invoke"],
): JourneyProposeState {
  const ready = props.onProposeReady;
  const refresh = props.onRefresh;
  const markReadyAvailable = props.markReadyAvailable === true;
  const canPropose = props.ready && ready !== undefined && markReadyAvailable;
  const pending = props.ready && !markReadyAvailable;
  const propose = (): void => {
    if (
      busy ||
      !canPropose ||
      !canProposeJourneyReady(props.outcome, props.snapshot?.state, Date.now())
    )
      return;
    if (ready !== undefined) {
      void invoke("propose-ready", () =>
        proposeReadyThenRefresh(ready, refresh, props.outcome.binding.runId),
      );
    }
  };
  return { canPropose, pending, propose };
}

function RefreshButton({
  onClick,
  busy,
}: {
  readonly onClick: () => void;
  readonly busy: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <button type="button" className={common.button} disabled={busy} onClick={onClick}>
      {t("codingWorkbench.journey.refresh")}
    </button>
  );
}

function ProposeReadyButton({
  busy,
  state,
}: {
  readonly busy: boolean;
  readonly state: JourneyProposeState;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  return (
    <button
      type="button"
      className={common.button}
      disabled={busy || !state.canPropose}
      aria-describedby={state.pending ? wid("journey-propose-ready-pending") : undefined}
      onClick={state.propose}
    >
      {t("codingWorkbench.journey.proposeReady")}
    </button>
  );
}

function JourneyControls(
  props: CodingWorkbenchJourneyOutcomeProps & {
    readonly outcome: JourneyOutcome;
    readonly ready: boolean;
  },
): ReactNode {
  const action = useJourneyActions(props.outcome.binding.runId);
  const busy = props.busy === true || action.busy;
  const refresh = props.onRefresh;
  const state = useJourneyProposeState(props, busy, action.invoke);
  return (
    <div aria-busy={busy}>
      <div className={styles["cmp-journey-actions"]}>
        {refresh !== undefined && (
          <RefreshButton
            busy={busy}
            onClick={() => {
              if (!busy) void action.invoke("refresh", refresh);
            }}
          />
        )}
        {props.ready && <ProposeReadyButton busy={busy} state={state} />}
      </div>
      <JourneyActionFeedback
        busy={busy}
        failure={action.failure}
        ready={state.canPropose}
        pending={state.pending}
      />
    </div>
  );
}
function JourneyActionFeedback({
  busy,
  failure,
  ready,
  pending,
}: {
  readonly busy: boolean;
  readonly failure: JourneyActionFailure | null;
  readonly ready: boolean;
  readonly pending: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  return (
    <>
      {ready && <p className={common.helpText}>{t("codingWorkbench.journey.readyHelp")}</p>}
      {pending && (
        <output
          id={wid("journey-propose-ready-pending")}
          aria-live="polite"
          className={common.helpText}
        >
          {t("codingWorkbench.journey.proposeReadyPending")}
        </output>
      )}
      {busy && (
        <output aria-live="polite" className={common.helpText}>
          {t("codingWorkbench.journey.busy")}
        </output>
      )}
      {failure !== null && (
        <p role="alert" className={styles["cmp-journey-error"]}>
          {t(`codingWorkbench.journey.actionError.${failure.action}`, { reason: failure.reason })}
        </p>
      )}
    </>
  );
}
