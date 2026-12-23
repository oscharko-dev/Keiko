"use client";

import { useId, type ReactNode } from "react";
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
import { cx } from "./codingWorkbenchLabels";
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
  /** Known from its tool call alone, which says how it ended but not how many steps it had. */
  readonly recalled?: true;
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

function recalledCounts(
  outcome: CodingSafeActivityVerificationOutcome | undefined,
): Pick<TurnVerification, "reason" | "recalled" | "passed" | "failed" | "unchecked"> {
  if (outcome === "passed") return { recalled: true, passed: 1, failed: 0, unchecked: 0 };
  if (outcome === "failed-check") return { recalled: true, passed: 0, failed: 1, unchecked: 0 };
  return {
    ...(outcome === undefined ? {} : { reason: outcome }),
    passed: 0,
    failed: 0,
    unchecked: 1,
  };
}

function settledCheckCall(tool: CodingSafeActivityTool): boolean {
  return tool.tool === "keiko_verification" && tool.state !== "pending" && tool.state !== "running";
}

/**
 * What a settled call without a report says: after a reload the server sends the turn's tool calls
 * but no longer its check reports, and a check that timed out or was refused never had one. The
 * call says how its check ended, never how many steps it had. A call that names no outcome checked
 * nothing, so an earlier pass of the same check no longer stands.
 */
function recalledCheck(tool: CodingSafeActivityTool): TurnVerification | undefined {
  const subject = toolArgumentSubject(tool);
  if (subject !== undefined && !isVerificationKind(subject)) return undefined;
  return {
    key: `tool-${tool.callId}`,
    verifierId: subject,
    ...recalledCounts(tool.presentation?.verificationOutcome),
  };
}

type CheckReport = SummaryEvent & { readonly verificationSummary: Verification };

/**
 * Whether a call can be the source of a report. Commands of the native shell report checks as well,
 * without a verification call: such a pass must not claim a later call that never ran its check. A
 * call that timed out names no outcome, but its report counts the failure: that one it may claim.
 */
function mayReport(call: CodingSafeActivityTool, report: CheckReport): boolean {
  if (call.presentation?.verificationOutcome === "passed") return true;
  const { failed, unrun } = verificationCounts(report.verificationSummary);
  const { passedCount, skippedCount } = report.verificationSummary;
  return passedCount === 0 || failed + unrun + skippedCount > 0;
}

/**
 * The call each report came from. A check may run more than once in a turn; a call settles after its
 * report, so it is the one that settled next. A call that was refused or still runs has no report.
 */
function reportingCalls(
  reports: readonly CheckReport[],
  tools: readonly CodingSafeActivityTool[],
): ReadonlyMap<CheckReport, CodingSafeActivityTool> {
  const open = tools
    .filter((tool) => settledCheckCall(tool) && uncheckedTool(tool) === undefined)
    .toSorted((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
  const calls = new Map<CheckReport, CodingSafeActivityTool>();
  for (const report of reports.toSorted((a, b) => a.sequence - b.sequence)) {
    const { verifierId } = report.verificationSummary;
    const index = open.findIndex(
      (tool) =>
        Date.parse(tool.occurredAt) >= Date.parse(report.occurredAt) &&
        (toolArgumentSubject(tool) ?? verifierId) === verifierId &&
        mayReport(tool, report),
    );
    const [call] = index < 0 ? [] : open.splice(index, 1);
    if (call !== undefined) calls.set(report, call);
  }
  return calls;
}

/** Why a reported check did not run: the cause its own tool call names, when it names one. */
function reportedReason(
  call: CodingSafeActivityTool | undefined,
): CodingSafeActivityVerificationOutcome | undefined {
  const outcome = call?.presentation?.verificationOutcome;
  return outcome === "passed" || outcome === "failed-check" ? undefined : outcome;
}

function reportedCheck(
  event: CheckReport,
  call: CodingSafeActivityTool | undefined,
): TurnVerification {
  const report = event.verificationSummary;
  const { failed, unrun } = verificationCounts(report);
  const unchecked = unrun + report.skippedCount;
  const reason = unchecked > 0 ? reportedReason(call) : undefined;
  return {
    key: `check-${String(event.sequence)}`,
    verifierId: report.verifierId,
    ...(reason === undefined ? {} : { reason }),
    passed: report.passedCount,
    failed,
    // A report that counted no step checked nothing: it is no pass.
    unchecked: report.passedCount + failed + unchecked === 0 ? 1 : unchecked,
  };
}

/**
 * A later result of the same check replaces the earlier one: the row says where the turn ended, not
 * every attempt. Targeted tests may each cover other files, so none of them replaces another.
 */
function supersedes(later: TurnVerification, earlier: TurnVerification): boolean {
  return later.verifierId === undefined
    ? earlier.verifierId === undefined &&
        later.reason === earlier.reason &&
        later.passed === earlier.passed &&
        later.failed === earlier.failed
    : later.verifierId === earlier.verifierId && later.verifierId !== "targeted-test";
}

function measuredChecks(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  tools: readonly CodingSafeActivityTool[],
): readonly TurnVerification[] {
  const summaries = events.filter(isVerificationSummary);
  const callOf = reportingCalls(summaries, tools);
  const reports = summaries.map((event) => ({
    at: Date.parse(event.occurredAt),
    check: reportedCheck(event, callOf.get(event)),
  }));
  const reported = new Set(callOf.values());
  const calls = tools.flatMap((tool) => {
    if (!settledCheckCall(tool) || reported.has(tool)) return [];
    const check = uncheckedTool(tool) ?? recalledCheck(tool);
    return check === undefined ? [] : [{ at: Date.parse(tool.occurredAt), check }];
  });
  const checks = [...reports, ...calls].toSorted((a, b) => a.at - b.at).map(({ check }) => check);
  return checks.filter(
    (check, index) => !checks.slice(index + 1).some((later) => supersedes(later, check)),
  );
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
  /** The message field holds text of the person's own, so no request can be drafted into it. */
  readonly draftBlocked?: boolean;
  /** Prepare commit opens the Git window and needs no message field. */
  readonly commitOpensGit?: boolean;
  readonly actions: ReactNode;
}

function TurnFileCounts({
  revert,
}: {
  readonly revert: CodingWorkbenchRuntimeRevertState;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { fileCount, additions, deletions, staged } = revert;
  if (staged)
    return (
      <p className={styles.cmpTurnFileCounts}>{t("codingWorkbench.turnSummary.files.undone")}</p>
    );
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
  actions,
  ...offers
}: TurnSummaryProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { durationMs, checks } = facts;
  const blockedId = useId();
  const drafts: DraftActions = {
    request: offers.onRequestCheck,
    blockedId: offers.draftBlocked === true ? blockedId : undefined,
  };
  return (
    <section className={styles.cmpTurnSummary} aria-label={t("codingWorkbench.turnSummary.title")}>
      <header className={styles.cmpTurnSummaryHeader}>
        <h3>{t("codingWorkbench.turnSummary.title")}</h3>
        {durationMs === null ? null : <span>{formatRunDuration(durationMs, t)}</span>}
      </header>
      {revert !== null && revert.fileCount > 0 ? <TurnFileCounts revert={revert} /> : null}
      {checks.length === 0 ? null : (
        <ul className={styles.cmpTurnChecks}>
          {checks.map((check) => (
            <TurnCheck key={check.key} check={check} drafts={drafts} />
          ))}
        </ul>
      )}
      <TurnActions {...offers} fileCount={revert?.fileCount ?? 0} blockedId={drafts.blockedId} />
      {drafts.blockedId !== undefined && offersDraft(checks, offers) ? (
        <p id={blockedId} className={styles.helpText}>
          {t("codingWorkbench.turnSummary.draftBlocked")}
        </p>
      ) : null}
      {actions}
    </section>
  );
}

interface DraftActions {
  readonly request: CheckRequest | undefined;
  /** The sentence that says why nothing can be drafted now; absent while it can. */
  readonly blockedId: string | undefined;
}

/** Whether the summary shows an action that would write into the message field. */
function offersDraft(
  checks: readonly TurnVerification[],
  actions: Pick<TurnSummaryProps, "onPrepareCommit" | "commitOpensGit" | "onRequestCheck">,
): boolean {
  if (actions.onPrepareCommit !== undefined && actions.commitOpensGit !== true) return true;
  return (
    actions.onRequestCheck !== undefined &&
    checks.some(({ unchecked, verifierId }) => unchecked > 0 && verifierId !== undefined)
  );
}

function TurnActions({
  onReview,
  onPrepareCommit,
  commitOpensGit,
  fileCount,
  blockedId,
}: Pick<TurnSummaryProps, "onReview" | "onPrepareCommit" | "commitOpensGit"> & {
  readonly fileCount: number;
  readonly blockedId: string | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (fileCount === 0 && onPrepareCommit === undefined) return null;
  return (
    <div className={styles.cmpTurnSummaryActions}>
      <button type="button" className={cx(styles.button, styles.buttonPrimary)} onClick={onReview}>
        {t("codingWorkbench.turnSummary.review")}
      </button>
      {onPrepareCommit === undefined ? null : (
        <DraftButton
          blockedId={commitOpensGit === true ? undefined : blockedId}
          onClick={onPrepareCommit}
        >
          {t("codingWorkbench.turnSummary.prepareCommit")}
        </DraftButton>
      )}
    </div>
  );
}

/**
 * An action that writes a request into the message field. While the person's own text is there it
 * stays in place and says why it waits: it neither vanishes at the first key nor replaces the text.
 */
function DraftButton({
  blockedId,
  title,
  onClick,
  children,
}: {
  readonly blockedId: string | undefined;
  readonly title?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const blocked = blockedId !== undefined;
  return (
    <button
      type="button"
      className={styles.button}
      title={title}
      aria-disabled={blocked}
      aria-describedby={blockedId}
      onClick={blocked ? undefined : onClick}
    >
      {children}
    </button>
  );
}

/** A recalled check knows how it ended, not how many steps it had. */
function checkResultText(
  { recalled, passed, failed, unchecked }: TurnVerification,
  t: ReturnType<typeof useCodingWorkbenchTranslate>,
): string {
  if (recalled !== true) {
    // A count of zero says nothing about this check, so only what happened is named.
    return [
      passed > 0 ? t("codingWorkbench.turnSummary.checks.passed", { count: passed }) : "",
      failed > 0 ? t("codingWorkbench.turnSummary.checks.failed", { count: failed }) : "",
      unchecked > 0 ? t("codingWorkbench.turnSummary.checks.unchecked", { count: unchecked }) : "",
    ]
      .filter((part) => part !== "")
      .join(" · ");
  }
  return t(
    failed > 0
      ? "codingWorkbench.turnSummary.checkFailed"
      : "codingWorkbench.turnSummary.checkPassed",
  );
}

function TurnCheck({
  check,
  drafts,
}: {
  readonly check: TurnVerification;
  readonly drafts: DraftActions;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { passed, failed, unchecked, verifierId } = check;
  const nonFailureTone = unchecked > 0 ? "warning" : "success";
  const tone = failed > 0 ? "failure" : nonFailureTone;
  if (tone === "warning" && passed === 0) {
    return <UncheckedTurnCheck check={check} drafts={drafts} />;
  }
  const Mark = { warning: Icons.warning, success: Icons.check, failure: Icons.error }[tone];
  return (
    <li data-tone={tone}>
      <Mark size={16} aria-hidden="true" />
      <span>
        {verifierId === undefined
          ? t("codingWorkbench.turnSummary.check")
          : t(`codingWorkbench.verification.verifier.${verifierId}`)}
      </span>
      {checkResultText(check, t)}
      {unchecked === 0 ? null : <CheckFollowUp check={check} drafts={drafts} />}
    </li>
  );
}

function UncheckedTurnCheck({
  check,
  drafts,
}: {
  readonly check: TurnVerification;
  readonly drafts: DraftActions;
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
      <CheckFollowUp check={check} drafts={drafts} />
    </li>
  );
}

function CheckFollowUp({
  check,
  drafts,
}: {
  readonly check: TurnVerification;
  readonly drafts: DraftActions;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { verifierId } = check;
  const { request, blockedId } = drafts;
  return (
    <>
      <details>
        <summary>{t("codingWorkbench.verification.details")}</summary>
        <p>{t(`codingWorkbench.activity.verification.${check.reason ?? "not-run"}`)}</p>
      </details>
      {verifierId === undefined || request === undefined ? null : (
        <DraftButton
          blockedId={blockedId}
          title={t("codingWorkbench.verification.recheckDraft")}
          onClick={() => request(verifierId)}
        >
          {t("codingWorkbench.verification.recheck")}
        </DraftButton>
      )}
    </>
  );
}
