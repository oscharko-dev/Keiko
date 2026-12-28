import type {
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchVerificationGap,
} from "@oscharko-dev/keiko-contracts";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityVerificationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { isVerificationKind } from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import {
  runEndedUnchecked,
  runLacksDelivery,
  runSettledAt,
  runStartedAt,
  verificationCounts,
} from "./codingWorkbenchRunFacts";
import { holdsWholeRun, lastRequest } from "./codingWorkbenchLastRequest";
import { toolArgumentSubject } from "./codingWorkbenchToolSubject";

type SummaryEvent = Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>;
type Verification = NonNullable<SummaryEvent["verificationSummary"]>;
export type VerifierId = Verification["verifierId"];
export interface TurnVerification {
  readonly key: string;
  readonly verifierId: VerifierId | undefined;
  readonly reason?: CodingSafeActivityVerificationOutcome;
  /** The run's own verdict on its last change, where no check of the turn says it. */
  readonly gap?: CodingWorkbenchVerificationGap;
  /** The arguments of its call, which name the files targeted tests cover. */
  readonly target?: string;
  readonly passed: number;
  readonly failed: number;
  readonly unchecked: number;
  /** A script definition observed at settlement differed from the run's initial definition. */
  readonly scriptChanged?: true;
}

export interface TurnFacts {
  readonly durationMs: number | null;
  /** When the person asked; absent while the request is not known. */
  readonly startedAt?: number;
  readonly checks: readonly TurnVerification[];
  /** Why the run ended before the turn did, when a failure of the run or its model ended it. */
  readonly failure?: TurnFailure;
}

type TurnFailureCause = (typeof TURN_FAILURE_CAUSES)[number];
export interface TurnFailure {
  readonly runId: string;
  readonly code: CodingWorkbenchRuntimeFailureCode;
  /** The one-sentence cause, when the failure has one of its own. */
  readonly cause: TurnFailureCause | undefined;
}

const TURN_FAILURE_CAUSES = [
  "provider-failed",
  "stream-incomplete",
  "turn-rejected",
  "output-exhausted",
  "empty-answer",
  "invalid-tool-call",
  "context-overflow",
  "provider-unavailable",
  "time-limit",
  "edits-refused",
  "budget-used",
] as const;

// Run failures that name their cause themselves; a failed model step is named by its own event.
const RUN_FAILURE_CAUSES: ReadonlyMap<string, TurnFailureCause> = new Map([
  ["provider-unavailable", "provider-unavailable"],
  ["envelope-duration-exhausted", "time-limit"],
  ["output-limit-reached", "output-exhausted"],
  ["output-exhausted-repeated", "output-exhausted"],
  ["edits-blocked", "edits-refused"],
  ["edit-retries-exhausted", "edits-refused"],
  ["authority-budget-exceeded", "budget-used"],
]);

function isVerificationSummary(
  event: CodingWorkbenchRuntimeSseEvent,
): event is SummaryEvent & { readonly verificationSummary: Verification } {
  return event.kind === "runtime-event" && event.verificationSummary !== undefined;
}

const NO_REPORT_OUTCOMES: ReadonlySet<CodingSafeActivityVerificationOutcome> = new Set([
  "waiting-for-trust",
  "no-runnable-steps",
  "runner-unavailable",
  "runner-refused",
]);

function uncheckedTool(tool: CodingSafeActivityTool): TurnVerification | undefined {
  const reason = tool.presentation?.verificationOutcome;
  // Completed reports account for their unchecked steps. These refusals can precede any report.
  if (tool.tool !== "keiko_verification" || reason === undefined || !NO_REPORT_OUTCOMES.has(reason))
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
): Pick<TurnVerification, "reason" | "passed" | "failed" | "unchecked"> {
  if (outcome === "passed") return { passed: 1, failed: 0, unchecked: 0 };
  if (outcome === "failed-check") return { passed: 0, failed: 1, unchecked: 0 };
  return {
    ...(outcome === undefined ? {} : { reason: outcome }),
    passed: 0,
    failed: 0,
    unchecked: 1,
  };
}

/** Arguments that were cut off may differ in the missing part, so they name no target. */
function callTarget(call: CodingSafeActivityTool | undefined): Pick<TurnVerification, "target"> {
  const input = call?.presentation?.input;
  return input === undefined || input.truncated ? {} : { target: input.text };
}

function settledCheckCall(tool: CodingSafeActivityTool): boolean {
  return tool.tool === "keiko_verification" && tool.state !== "pending" && tool.state !== "running";
}

/** A settled call that may have a report: one that was refused before its check ran has none. */
function reportableCall(tool: CodingSafeActivityTool): boolean {
  return settledCheckCall(tool) && uncheckedTool(tool) === undefined;
}

/** The settled run's result of a call's check, when it is the call's own. */
type SettledReport = (call: CodingSafeActivityTool) => Verification | undefined;

/**
 * The settled run holds one result per verifier, whichever package or files it was for. It is taken
 * for a call's own only when every call of that verifier in the run asked for the same: a rerun
 * replaces the result before it. A feed that lost calls, or cut their arguments, cannot show that.
 * The run's own shell can report checks as well. If it ran, the report has no known owner here.
 */
function settledReports(
  settled: readonly Verification[] | undefined,
  feed: AvailableCodingSafeActivityFeed,
): SettledReport {
  if (settled === undefined || !holdsWholeRun(feed)) return () => undefined;
  const tools = feed.turns.flatMap((turn) => turn.tools);
  if (tools.some(({ tool }) => tool === "shell" || tool === "execute")) return () => undefined;
  const calls = tools.filter(reportableCall);
  return (call) => {
    const subject = toolArgumentSubject(call);
    const { target } = callTarget(call);
    const alone = calls
      .filter((other) => other !== call && (toolArgumentSubject(other) ?? subject) === subject)
      .every((other) => target !== undefined && callTarget(other).target === target);
    return alone ? settled.find(({ verifierId }) => verifierId === subject) : undefined;
  };
}

/**
 * What a settled call without a report says: after a reload the server sends the turn's tool calls
 * but no longer its check reports, and a check that timed out or was refused never had one. The
 * call says how its check ended, never how many steps it had. A call that names no outcome checked
 * nothing, so an earlier pass of the same check no longer stands.
 */
function recalledCheck(
  tool: CodingSafeActivityTool,
  settled: SettledReport,
): TurnVerification | undefined {
  const subject = toolArgumentSubject(tool);
  if (subject !== undefined && !isVerificationKind(subject)) return undefined;
  const counts = recalledCounts(tool.presentation?.verificationOutcome);
  // The call does not say that its script changed; the settled run's result of the check does.
  const report = settled(tool);
  return {
    key: `tool-${tool.callId}`,
    verifierId: subject,
    ...callTarget(tool),
    ...counts,
    ...(report === undefined || counts.unchecked > 0 ? {} : scriptFact(report)),
  };
}

function scriptFact({ scriptChanged }: Verification): Pick<TurnVerification, "scriptChanged"> {
  return scriptChanged === undefined ? {} : { scriptChanged };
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
    .filter(reportableCall)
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
    ...callTarget(call),
    ...(reason === undefined ? {} : { reason }),
    passed: report.passedCount,
    failed,
    // A report that counted no step checked nothing: it is no pass.
    unchecked: report.passedCount + failed + unchecked === 0 ? 1 : unchecked,
    ...scriptFact(report),
  };
}

/**
 * A later result of the same check replaces the earlier one: the row says where the turn ended, not
 * every attempt. Targeted tests may each cover other files: only a rerun of the same ones replaces
 * its predecessor.
 */
function supersedes(later: TurnVerification, earlier: TurnVerification): boolean {
  if (later.verifierId !== earlier.verifierId) return false;
  if (later.verifierId === undefined)
    return (
      later.reason === earlier.reason &&
      later.passed === earlier.passed &&
      later.failed === earlier.failed
    );
  return (
    later.verifierId !== "targeted-test" ||
    (later.target !== undefined && later.target === earlier.target)
  );
}

function measuredChecks(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  tools: readonly CodingSafeActivityTool[],
  settled: SettledReport,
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
    const check = uncheckedTool(tool) ?? recalledCheck(tool, settled);
    return check === undefined ? [] : [{ at: Date.parse(tool.occurredAt), check }];
  });
  const checks = [...reports, ...calls].toSorted((a, b) => a.at - b.at).map(({ check }) => check);
  return checks.filter(
    (check, index) => !checks.slice(index + 1).some((later) => supersedes(later, check)),
  );
}

function settlementCheck(gap: CodingWorkbenchVerificationGap): TurnVerification {
  const failed = gap === "check-failed" ? 1 : 0;
  return {
    key: "settlement",
    verifierId: undefined,
    gap,
    passed: 0,
    failed,
    unchecked: 1 - failed,
  };
}

/** The gap the run settled with, unless a check of the turn already shows it. */
function settlementChecks(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  checks: readonly TurnVerification[],
): readonly TurnVerification[] {
  const gap = snapshot?.verificationGap;
  if (snapshot?.state !== "failed" || gap === undefined) return [];
  if (snapshot.failureCode !== "verification-not-evidenced") return [];
  return checksShowGap(snapshot, gap, checks) ? [] : [settlementCheck(gap)];
}

function checksShowGap(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  gap: CodingWorkbenchVerificationGap,
  checks: readonly TurnVerification[],
): boolean {
  if (!runEndedUnchecked(snapshot)) return checks.some(({ failed }) => failed > 0);
  // A pass from before the last change would seem to cover it, whatever else did not run.
  if (gap === "no-check-run" && checks.some(({ passed }) => passed > 0)) return false;
  return checks.some(({ unchecked }) => unchecked > 0);
}

function incompleteFacts(snapshot: CodingWorkbenchRuntimeSnapshot | null): TurnFacts {
  return { durationMs: null, checks: settlementChecks(snapshot, []) };
}

function isFailureCause(code: string | undefined): code is TurnFailureCause {
  const causes: readonly (string | undefined)[] = TURN_FAILURE_CAUSES;
  return causes.includes(code);
}

/**
 * A run that only lacks a passing check, or a commit it tried, is not a failed one: its check or
 * its missed step says so.
 */
function onlyLacksEvidence(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  missedStepCount: number,
): boolean {
  return (
    snapshot.failureCode === "verification-not-evidenced" ||
    runLacksDelivery(snapshot, missedStepCount)
  );
}

function turnFailure(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  runId: string,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  missedStepCount: number,
): TurnFailure | undefined {
  const code = snapshot.failureCode;
  if (snapshot.state !== "failed" || code === undefined) return undefined;
  if (onlyLacksEvidence(snapshot, missedStepCount)) return undefined;
  const named = RUN_FAILURE_CAUSES.get(code);
  if (named !== undefined) return { runId, code, cause: named };
  // A model step may have failed and recovered; only this code says that one ended the run.
  if (code !== "model-turn-failed") return { runId, code, cause: undefined };
  const step = events.findLast(
    (event) => event.kind === "runtime-event" && event.eventKind === "failure-redacted",
  )?.failureCode;
  return { runId, code, cause: isFailureCause(step) ? step : undefined };
}

/** Whether these facts already say how the run ended, so the conversation need not say it again. */
export function factsStateRunOutcome(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  { failure, checks }: TurnFacts,
  missedStepCount: number,
): boolean {
  if (failure !== undefined || runLacksDelivery(snapshot, missedStepCount)) return true;
  return (
    snapshot?.failureCode === "verification-not-evidenced" &&
    checks.some(({ failed, unchecked }) => failed + unchecked > 0)
  );
}

export function turnFacts(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  feed: AvailableCodingSafeActivityFeed | null,
  missedStepCount: number,
): TurnFacts {
  if (snapshot?.runId === undefined || feed?.runId !== snapshot.runId)
    return incompleteFacts(snapshot);
  const end = runSettledAt(snapshot, events);
  const last = lastRequest(feed);
  if (last === undefined || end === null) return incompleteFacts(snapshot);
  const measured = events.filter(
    ({ runId, occurredAt }) => runId === snapshot.runId && Date.parse(occurredAt) >= last.startedAt,
  );
  const beginning = (last.opensRun ? runStartedAt(events, feed.runId) : null) ?? last.startedAt;
  const settled = settledReports(snapshot.latestChecks, feed);
  const checks = measuredChecks(measured, last.tools, settled);
  const failure = turnFailure(snapshot, feed.runId, measured, missedStepCount);
  return {
    durationMs: measuredDuration(beginning, end),
    startedAt: last.startedAt,
    checks: [...checks, ...settlementChecks(snapshot, checks)],
    ...(failure === undefined ? {} : { failure }),
  };
}

function measuredDuration(beginning: number, end: number): number | null {
  return Number.isFinite(beginning) && beginning <= end ? end - beginning : null;
}
