"use client";

import type { ReactNode } from "react";
import type {
  CodingWorkbenchRuntimeRevertState,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityVerificationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { isVerificationKind } from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import { Icons } from "../../Icons";
import {
  formatRunDuration,
  runSettledAt,
  runStartedAt,
  verificationCounts,
  verificationDidNotStart,
} from "./codingWorkbenchRunFacts";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { toolArgumentSubject } from "./codingWorkbenchToolSubject";
import styles from "./CodingWorkbenchWindow.module.css";

const WarningIcon = Icons.warning;

type SummaryEvent = Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>;
type Verification = NonNullable<SummaryEvent["verificationSummary"]>;
type CheckRequest = (verifier: Verification["verifierId"]) => void;
interface TurnVerification {
  readonly key: string;
  readonly verifierId: Verification["verifierId"] | undefined;
  readonly reason?: CodingSafeActivityVerificationOutcome;
  readonly passed: number;
  readonly failed: number;
  readonly unchecked: number;
}

interface TurnFacts {
  readonly durationMs: number | null;
  readonly checks: readonly TurnVerification[];
}

function isVerificationSummary(
  event: CodingWorkbenchRuntimeSseEvent,
): event is SummaryEvent & { readonly verificationSummary: Verification } {
  return event.kind === "runtime-event" && event.verificationSummary !== undefined;
}

function uncheckedTool(tool: CodingSafeActivityTool): TurnVerification | undefined {
  const reason = tool.presentation?.verificationOutcome;
  // Completed reports account for their unchecked steps. These refusals can precede any report.
  if (
    tool.tool !== "keiko_verification" ||
    (reason !== "waiting-for-trust" && reason !== "no-runnable-steps")
  )
    return undefined;
  const subject = toolArgumentSubject(tool);
  return {
    key: `tool-${tool.callId}`,
    verifierId: isVerificationKind(subject) ? subject : undefined,
    reason,
    passed: 0,
    failed: 0,
    unchecked: 1,
  };
}

function measuredChecks(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  tools: readonly CodingSafeActivityTool[],
): readonly TurnVerification[] {
  const refusals = tools.map(uncheckedTool).filter((check) => check !== undefined);
  const checks = events.filter(isVerificationSummary).map((event): TurnVerification => {
    const report = event.verificationSummary;
    const { failed, unrun } = verificationCounts(report);
    return {
      key: `check-${String(event.sequence)}`,
      verifierId: report.verifierId,
      passed: report.passedCount,
      failed,
      unchecked: unrun + report.skippedCount,
    };
  });
  return [...checks, ...refusals];
}

function incompleteFacts(snapshot: CodingWorkbenchRuntimeSnapshot | null): TurnFacts {
  const checks: TurnVerification[] = verificationDidNotStart(snapshot)
    ? [{ key: "settlement", verifierId: undefined, passed: 0, failed: 0, unchecked: 1 }]
    : [];
  return { durationMs: null, checks };
}

export function turnFacts(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  feed: AvailableCodingSafeActivityFeed | null,
): TurnFacts {
  if (snapshot?.runId === undefined || feed?.runId !== snapshot.runId)
    return incompleteFacts(snapshot);
  const end = runSettledAt(snapshot, events);
  const last = finalTurn(feed);
  if (last === undefined || end === null) return incompleteFacts(snapshot);
  const measured = events.filter(
    ({ runId, occurredAt }) => runId === snapshot.runId && Date.parse(occurredAt) >= last.startedAt,
  );
  const beginning = turnBeginning(feed, events, last.startedAt);
  const checks = measuredChecks(measured, last.tools);
  const hasUncheckedEvidence = checks.some(({ unchecked }) => unchecked > 0);
  return {
    durationMs: measuredDuration(beginning, end),
    checks: hasUncheckedEvidence ? checks : [...checks, ...incompleteFacts(snapshot).checks],
  };
}

function finalTurn(feed: AvailableCodingSafeActivityFeed):
  | {
      readonly tools: readonly CodingSafeActivityTool[];
      readonly startedAt: number;
    }
  | undefined {
  const turn = feed.turns.at(-1);
  const request = turn?.messages.find(({ role }) => role === "user");
  if (turn === undefined || request === undefined) return undefined;
  return { tools: turn.tools, startedAt: Date.parse(request.occurredAt) };
}

function turnBeginning(
  feed: AvailableCodingSafeActivityFeed,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  startedAt: number,
): number {
  const soleTurn = feed.turns.length === 1 && !feed.truncated && feed.turns[0]?.truncated !== true;
  return (soleTurn ? runStartedAt(events, feed.runId) : null) ?? startedAt;
}

function measuredDuration(beginning: number, end: number): number | null {
  return Number.isFinite(beginning) && beginning <= end ? end - beginning : null;
}

interface TurnSummaryProps {
  readonly facts: TurnFacts;
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  readonly onReview: () => void;
  readonly onPrepareCommit: (() => void) | undefined;
  readonly onRequestCheck: CheckRequest | undefined;
  readonly actions: ReactNode;
}

function TurnFileCounts({
  revert,
}: {
  readonly revert: CodingWorkbenchRuntimeRevertState;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { fileCount, additions, deletions } = revert;
  const label =
    fileCount === 1 ? "codingWorkbench.turnSummary.files.one" : "codingWorkbench.turnSummary.files";
  return (
    <p className={styles.cmpTurnFileCounts}>
      {t(label, { count: fileCount, additions, deletions })}
    </p>
  );
}

export function CodingWorkbenchTurnSummary({
  facts,
  revert,
  onReview,
  onPrepareCommit,
  onRequestCheck,
  actions,
}: TurnSummaryProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { durationMs, checks } = facts;
  const fileChanged = revert !== null && revert.fileCount > 0;
  return (
    <section className={styles.cmpTurnSummary} aria-label={t("codingWorkbench.turnSummary.title")}>
      <header className={styles.cmpTurnSummaryHeader}>
        <h3>{t("codingWorkbench.turnSummary.title")}</h3>
        {durationMs === null ? null : <span>{formatRunDuration(durationMs, t)}</span>}
      </header>
      {revert !== null && fileChanged ? <TurnFileCounts revert={revert} /> : null}
      {checks.length === 0 ? null : (
        <ul className={styles.cmpTurnChecks}>
          {checks.map((check) => (
            <TurnCheck key={check.key} check={check} onRequestCheck={onRequestCheck} />
          ))}
        </ul>
      )}
      {fileChanged || onPrepareCommit !== undefined ? (
        <div className={styles.cmpTurnSummaryActions}>
          <button type="button" className={styles.button} onClick={onReview}>
            {t("codingWorkbench.turnSummary.review")}
          </button>
          {onPrepareCommit === undefined ? null : (
            <button type="button" className={styles.button} onClick={onPrepareCommit}>
              {t("codingWorkbench.turnSummary.prepareCommit")}
            </button>
          )}
        </div>
      ) : null}
      {actions}
    </section>
  );
}

function TurnCheck({
  check,
  onRequestCheck,
}: {
  readonly check: TurnVerification;
  readonly onRequestCheck: CheckRequest | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { passed, failed, unchecked, verifierId } = check;
  const nonFailureTone = unchecked > 0 ? "warning" : "success";
  const tone = failed > 0 ? "failure" : nonFailureTone;
  if (tone === "warning" && passed === 0) {
    return <UncheckedTurnCheck check={check} onRequestCheck={onRequestCheck} />;
  }
  const Mark = { warning: Icons.warning, success: Icons.check, failure: Icons.error }[tone];
  return (
    <li data-tone={tone}>
      <Mark size={16} aria-hidden="true" />
      {verifierId === undefined ? null : (
        <span>{t(`codingWorkbench.verification.verifier.${verifierId}`)}</span>
      )}
      {t("codingWorkbench.turnSummary.checks", { passed, failed, unchecked })}
      {unchecked === 0 ? null : <CheckFollowUp check={check} request={onRequestCheck} />}
    </li>
  );
}

function UncheckedTurnCheck({
  check,
  onRequestCheck,
}: {
  readonly check: TurnVerification;
  readonly onRequestCheck: CheckRequest | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { verifierId } = check;
  return (
    <li data-tone="warning">
      <WarningIcon size={16} aria-hidden="true" />
      <span>
        {verifierId === undefined
          ? t("codingWorkbench.verification.incomplete")
          : t("codingWorkbench.verification.notChecked", {
              verifier: t(`codingWorkbench.verification.verifier.${verifierId}`),
            })}
      </span>
      <CheckFollowUp check={check} request={onRequestCheck} />
    </li>
  );
}

function CheckFollowUp({
  check,
  request,
}: {
  readonly check: TurnVerification;
  readonly request: CheckRequest | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { verifierId } = check;
  return (
    <>
      <details>
        <summary>{t("codingWorkbench.verification.details")}</summary>
        <p>{t(`codingWorkbench.activity.verification.${check.reason ?? "not-run"}`)}</p>
      </details>
      {verifierId === undefined || request === undefined ? null : (
        <button
          type="button"
          className={styles.button}
          title={t("codingWorkbench.verification.recheckDraft")}
          onClick={() => request(verifierId)}
        >
          {t("codingWorkbench.verification.recheck")}
        </button>
      )}
    </>
  );
}
