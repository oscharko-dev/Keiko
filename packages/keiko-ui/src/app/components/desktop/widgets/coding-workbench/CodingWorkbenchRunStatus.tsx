"use client";

import { IncompleteRestorationNotice } from "./CodingRunContextNotice";
import { useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { useLocale } from "@/lib/i18n";
import type {
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeState } from "@/lib/coding-workbench-live-state";
import { openUnprotectedQuestion, type UnprotectedQuestion } from "@/lib/unprotected-choice";
import { reportCodingWorkbenchSummaryActivated } from "@/lib/coding-workbench-interaction";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { activeAgentIsPlan } from "./codingWorkbenchAgent";
import {
  activeRunState,
  readinessFacts,
  runLeftStepsUndone,
  runPhaseIsAnnounced,
  runStatusAnnouncement,
} from "./codingWorkbenchLabels";
import {
  activeSubagentCount,
  formatRunDuration,
  runCanAwaitDecision,
  runEndedUnchecked,
  startingMcpServerCount,
  nativeRunRetry,
  runSettledAt,
  runStartedAt,
  type CodingWorkbenchRunPhase,
} from "./codingWorkbenchRunFacts";
import {
  CodingWorkbenchProtectionNotice,
  RunProtectionFact,
  type RunProtection,
} from "./CodingWorkbenchProtectionNotice";
import {
  CodingWorkbenchLateNoNotice,
  CodingWorkbenchLostNoNotice,
  type OnUnprotectedAnswered,
  CodingWorkbenchUnprotectedChoice,
} from "./CodingWorkbenchUnprotectedChoice";
import { useProtectionNotice, useWindowsCommandsNotice } from "./protectionNoticeState";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchRunStatus.module.css";
import { useSecondClock } from "./useSecondClock";
import { useWorkbenchModelSetupStep } from "./workbenchSetupStep";

interface RunElapsed {
  readonly milliseconds: number;
  readonly settled: boolean;
}

interface RememberedStart {
  readonly runId: string;
  readonly at: number;
}

// The client keeps a bounded event window, so a long run can evict its `starting` event. The start
// is remembered per run once seen, and is never guessed from a later event.
function useRunStart(
  runId: string | undefined,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): number | null {
  const observed = runId === undefined ? null : runStartedAt(events, runId);
  const [remembered, setRemembered] = useState<RememberedStart | null>(null);
  useEffect(() => {
    if (runId === undefined || observed === null || remembered?.runId === runId) return;
    setRemembered({ runId, at: observed });
  }, [observed, remembered?.runId, runId]);
  if (observed !== null) return observed;
  return remembered !== null && remembered.runId === runId ? remembered.at : null;
}

function useRunElapsed(state: CodingWorkbenchRuntimeState): RunElapsed | null {
  const snapshot = state.run.value;
  const startedAt = useRunStart(snapshot?.runId, state.events);
  const settledAt = runSettledAt(snapshot, state.events);
  const live = activeRunState(snapshot?.state);
  const now = useSecondClock(startedAt !== null && settledAt === null && live);
  if (startedAt === null) return null;
  if (settledAt !== null) return { milliseconds: settledAt - startedAt, settled: true };
  return live ? { milliseconds: now - startedAt, settled: false } : null;
}

function ElapsedTime({
  elapsed,
  t,
}: {
  readonly elapsed: RunElapsed | null;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (elapsed === null) return null;
  const duration = formatRunDuration(elapsed.milliseconds, t);
  return (
    <span className={styles.cmpRunStatusFact} role="timer" data-testid="coding-runtime-elapsed">
      {t(
        elapsed.settled
          ? "codingWorkbench.runStatus.duration"
          : "codingWorkbench.runStatus.elapsed",
        { duration },
      )}
    </span>
  );
}

function RunDuration({
  state,
  starting,
  showSettledDuration,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly starting: boolean;
  readonly showSettledDuration: boolean | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const elapsed = useRunElapsed(state);
  // A new turn's start never shows the previous run's duration beside "Starting".
  if (starting || (elapsed?.settled === true && showSettledDuration === false)) return null;
  return <ElapsedTime elapsed={elapsed} t={t} />;
}

// A phase the live status sentence already states (the model gateway outage) is not shown a second
// time beside it: the sentence is the visible text as well as the announcement.
function RunPhase({
  phase,
  state,
  t,
}: {
  readonly phase: CodingWorkbenchRunPhase | null;
  readonly state: CodingWorkbenchRuntimeState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (phase === null || runPhaseIsAnnounced(phase)) return null;
  return (
    <span className={styles.cmpRunStatusFact} data-testid="coding-runtime-phase">
      {phaseLabel(phase, state, t)}
    </span>
  );
}

function phaseLabel(
  phase: CodingWorkbenchRunPhase,
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string {
  if (phase === "subagents")
    return subagentsLabel(activeSubagentCount(state.run.value, state.events), t);
  if (phase === "mcp")
    return startingMcpLabel(startingMcpServerCount(state.run.value, state.events), t);
  return t(`codingWorkbench.runStatus.phase.${phase}`);
}

// "Waiting for 1 MCP server to start" / "… N MCP servers …": a calm wait, never an alarm.
function startingMcpLabel(count: number, t: CodingWorkbenchTranslate): string {
  return count === 1
    ? t("codingWorkbench.runStatus.phase.mcp.one")
    : t("codingWorkbench.runStatus.phase.mcp", { count });
}

// "Waiting for 1 subagent" / "Waiting for N subagents": plural-aware like the failed-command count.
function subagentsLabel(count: number, t: CodingWorkbenchTranslate): string {
  return count === 1
    ? t("codingWorkbench.runStatus.phase.subagents.one")
    : t("codingWorkbench.runStatus.phase.subagents", { count });
}

function FailedCommands({
  count,
  t,
}: {
  readonly count: number;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (count === 0) return null;
  return (
    <span className={styles.cmpRunStatusFact} data-testid="coding-runtime-failed-commands">
      {count === 1
        ? t("codingWorkbench.runStatus.failedCommands.one")
        : t("codingWorkbench.runStatus.failedCommands", { count })}
    </span>
  );
}

// Build is every run's baseline and needs no label; the read-only plan agent is named, so an
// operator never mistakes a planning turn for one that changes files (#3897).
function ActiveAgent({
  state,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (!activeAgentIsPlan(state)) return null;
  return (
    <span className={styles.cmpRunStatusFact} data-testid="coding-runtime-agent">
      {t("codingWorkbench.runStatus.agent.plan")}
    </span>
  );
}

function NativeRetry({
  state,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const locale = useLocale();
  const retry = nativeRunRetry(state.run.value, state.events);
  if (retry === null) return null;
  return (
    <span className={styles.cmpRunStatusFact} data-testid="coding-runtime-native-retry">
      {t("codingWorkbench.runStatus.nativeRetry", {
        attempt: String(retry.attempt),
        scheduledAt: new Intl.DateTimeFormat(locale, {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }).format(new Date(retry.scheduledAt)),
      })}
    </span>
  );
}

export function ReadinessDetails({
  state,
  protection,
  summaryRef,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly protection: RunProtection | undefined;
  readonly summaryRef?: Ref<HTMLElement>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const facts = readinessFacts(state, t);
  if (facts.length === 0 && protection === undefined) return null;
  return (
    <details className={styles.cmpRunStatusReadiness}>
      <summary
        ref={summaryRef}
        onClick={(event) => reportCodingWorkbenchSummaryActivated("readiness", event)}
      >
        {t("codingWorkbench.runStatus.readiness")}
        <DisclosureChevron />
      </summary>
      {protection === undefined ? null : <RunProtectionFact protection={protection} />}
      {facts.length === 0 ? null : <p data-testid="coding-runtime-readiness">{facts}</p>}
    </details>
  );
}

// U-31: a run Keiko's own shutdown cancelled says why it stopped and what to do, so a restart is
// never mistaken for the person's own Stop. It makes no claim about changes in either case: an
// approval can be released while the state still reads waiting, and parallel tool calls can run
// beside a waiting one, so the waiting text asks the person to check the workspace.
function StopCauseNote({
  state,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const cause = state.run.value?.stopCause;
  if (cause === undefined) return null;
  return (
    <p className={styles.cmpRunStatusNote} data-testid="coding-runtime-stop-cause">
      {t(`codingWorkbench.runStatus.stopCause.${cause}`)}
    </p>
  );
}

// The one honest sentence of a run whose check stayed red because the model, asked once, changed no
// code (U-38): the check is named as still failing and the run as not having changed it.
function VerificationGapDetailNote({
  state,
  t,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const detail = state.run.value?.verificationGapDetail;
  if (detail === undefined) return null;
  return (
    <p className={styles.cmpRunStatusNote} data-testid="coding-runtime-verification-gap-detail">
      {t(`codingWorkbench.runStatus.verificationGapDetail.${detail}`)}
    </p>
  );
}

export interface CodingWorkbenchRunStatusProps {
  readonly state: CodingWorkbenchRuntimeState;
  readonly researchGrant: CodingWorkbenchRuntimeResearchGrant | null;
  readonly phase: CodingWorkbenchRunPhase | null;
  /** The run's commands that did not finish successfully, from its live feed. */
  readonly failedCommandCount?: number;
  /** A Build run settled successfully without one tool call (`answeredWithoutTools`). */
  readonly answeredWithoutTools?: boolean;
  readonly rollbackHistoryRunId?: string | undefined;
  /** A file change waits for the person's review while the run itself still reads running. */
  readonly awaitingApproval?: boolean;
  /** A question of the model waits for the person's answer while the run itself still reads running. */
  readonly questionPending?: boolean;
  /** The start request is sent and no run snapshot has answered it yet. */
  readonly starting?: boolean;
  /** The way to an open decision, beside the sentence that names it. */
  readonly action?: ReactNode;
  readonly showSettledDuration?: boolean;
  /** Commits, pushes and pull requests of the last request that did not happen (`missedSteps`). */
  readonly missedStepCount?: number;
  readonly showReadiness?: boolean;
}

type RunStatusPresentationInput = Pick<CodingWorkbenchRunStatusProps, "state" | "phase"> & {
  readonly awaits: { readonly review: boolean; readonly answer: boolean };
  readonly missedStepCount: number;
};

function statusAwaitsDecision(
  name: CodingWorkbenchRuntimeStateName,
  phase: CodingWorkbenchRunPhase | null,
  awaits: RunStatusPresentationInput["awaits"],
): boolean {
  if (name === "awaiting-approval") return true;
  if (!runCanAwaitDecision(name)) return false;
  return phase === "decision" || awaits.review || awaits.answer;
}

function runEndedIncomplete(
  run: CodingWorkbenchRuntimeState["run"]["value"],
  missedStepCount: number,
): boolean {
  return runEndedUnchecked(run) || runLeftStepsUndone(run, missedStepCount);
}

function runStatusPresentation(
  { state, phase, awaits, missedStepCount }: RunStatusPresentationInput,
  starting: boolean,
): {
  readonly "data-run-state": CodingWorkbenchRuntimeStateName;
  readonly "data-ready": boolean;
  readonly "data-working": boolean;
  readonly "data-attention": boolean;
  readonly "data-unverified": boolean;
} {
  const name = starting ? "starting" : (state.run.value?.state ?? "idle");
  const attention =
    openUnprotectedQuestion(state) !== undefined || statusAwaitsDecision(name, phase, awaits);
  const working = name === "starting" || name === "running" || name === "stopping";
  return {
    "data-run-state": name,
    "data-ready": state.run.status === "ready" && state.canStart,
    "data-working": working && !attention,
    "data-attention": attention,
    "data-unverified": !starting && runEndedIncomplete(state.run.value, missedStepCount),
  };
}

function RestorationNotice({
  state,
  history,
  starting,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly history: string | undefined;
  readonly starting: boolean;
}): ReactNode {
  const run = state.run.value;
  // History can be reopened while the slot's own run is hidden. Never transfer its warning to
  // a different displayed run, even while the next run's history refresh is pending.
  const fromHistory = history !== undefined && (!run?.runId || history === run.runId);
  if (starting || (!run?.rollbackIncomplete && !fromHistory)) return null;
  return <IncompleteRestorationNotice />;
}

/** Which protection the displayed run lacks; its marker is the run's own and outlives a close. */
export function runProtection(
  state: CodingWorkbenchRuntimeState,
  starting = false,
): RunProtection | undefined {
  // While a new Start is pending the displayed run is not the one being reported, so its notice
  // waits until the Start settles and that run is shown again.
  const run = state.run.value;
  if (starting || run?.processGuardUnavailable !== true)
    return state.runtime.value?.windowsNativeCommands === true ? "windows-chosen" : undefined;
  if (run.windowsSandboxDeclined === true) return "windows-chosen";
  if (run.windowsProcessTracking !== true) return "macos";
  return run.processGuardUnanswered === true ? "windows-unanswered" : "windows";
}

/** A no to the checks of a run that did not stop them all: it came late, or it got lost. */
interface UnheededNo {
  readonly asked: Extract<UnprotectedQuestion, { readonly subject: "check" }>;
  readonly reply: "late" | "lost";
}

// Another run's no is not told here. Once the run has ended, no further check starts that a lost no
// could stop, so its notice goes with the run.
function noticeForRun(
  unheeded: UnheededNo | undefined,
  run: CodingWorkbenchRuntimeState["run"]["value"],
): UnheededNo | undefined {
  if (unheeded === undefined || unheeded.asked.runId !== run?.runId) return undefined;
  return unheeded.reply === "late" || activeRunState(run.state) ? unheeded : undefined;
}

// The question to the person, and what a no that came late or got lost left to say once
// the question is gone.
function UnprotectedAnswer({
  question,
  run,
  statusRef,
}: {
  readonly question: ReturnType<typeof openUnprotectedQuestion>;
  readonly run: CodingWorkbenchRuntimeState["run"]["value"];
  readonly statusRef: RefObject<HTMLElement | null>;
}): ReactNode {
  // The question leaves before Keiko's reply is here, so what the reply says is kept beside it.
  const [unheeded, setUnheeded] = useState<UnheededNo>();
  const close = (): void => setUnheeded(undefined);
  const answered =
    (asked: UnprotectedQuestion): OnUnprotectedAnswered =>
    (decision, reply) => {
      const missed = decision === "decline" && (reply === "late" || reply === "lost");
      setUnheeded(missed && asked.subject === "check" ? { asked, reply } : undefined);
    };
  const notice = noticeForRun(unheeded, run);
  return (
    <>
      {question === undefined ? null : (
        <CodingWorkbenchUnprotectedChoice
          key={question.subject === "run" ? question.requestId : question.runId}
          question={question}
          focusAfter={statusRef}
          onAnswered={answered(question)}
        />
      )}
      {notice?.reply === "late" ? (
        <CodingWorkbenchLateNoNotice focusAfter={statusRef} onClose={close} />
      ) : null}
      {/* While the question is open it says itself that the answer got lost. */}
      {notice?.reply === "lost" && question === undefined ? (
        <CodingWorkbenchLostNoNotice
          question={notice.asked}
          focusAfter={statusRef}
          onAnswered={answered(notice.asked)}
          onClose={close}
        />
      ) : null}
    </>
  );
}

// A restored Windows run can predate standalone execution. Keep its guard facts in the
// run details, but wait for current readiness before announcing how new commands run.
function protectionNotice(
  state: CodingWorkbenchRuntimeState,
  protection: RunProtection | undefined,
): RunProtection | undefined {
  if (protection !== "windows" && protection !== "windows-unanswered") return protection;
  if (activeRunState(state.run.value?.state)) return protection;
  const runtime = state.runtime.value;
  if (runtime === null) return undefined;
  return runtime.windowsNativeCommands === true ? "windows-chosen" : protection;
}

// The notice and the details that keep its words after it is closed. Where the information panel
// holds the details, the focus goes to the status line of the run the notice was about.
function ProtectionAndReadiness({
  state,
  protection,
  showReadiness,
  statusRef,
  t,
  children,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly protection: RunProtection | undefined;
  readonly showReadiness: boolean;
  readonly statusRef: RefObject<HTMLElement | null>;
  readonly t: CodingWorkbenchTranslate;
  readonly children: ReactNode;
}): ReactNode {
  const details = useRef<HTMLElement>(null);
  const message = protectionNotice(state, protection);
  const nativeWindows = message === "windows-chosen";
  const fallback = useProtectionNotice(
    message === undefined || nativeWindows ? undefined : state.run.value?.runId,
  );
  const installation = useWindowsCommandsNotice(nativeWindows);
  const notice = nativeWindows ? installation : fallback;
  const question = openUnprotectedQuestion(state);
  return (
    <>
      <UnprotectedAnswer question={question} run={state.run.value} statusRef={statusRef} />
      {message !== undefined && notice.open && question === undefined ? (
        <CodingWorkbenchProtectionNotice
          protection={message}
          focusAfter={showReadiness ? details : statusRef}
          onClose={notice.close}
        />
      ) : null}
      {children}
      {showReadiness ? (
        <ReadinessDetails state={state} protection={protection} summaryRef={details} t={t} />
      ) : null}
    </>
  );
}

/**
 * The run status line (#3873 live review). The run's own state, how long it has been running, its
 * revision and, when known, its current phase come first; the technical readiness facts that used
 * to lead the status region sit in a collapsed disclosure an assistive technology can still open.
 * The exceptions are the facts that say a part of the Workbench is missing or failing (an
 * unavailable runtime, an unpaired window — `readinessAttentionFacts`): they follow the run
 * sentence inside the live region, so they are announced and visible without opening anything
 * (#3873 review). Only the state sentence is a live region: the elapsed time is a timer, which
 * ticks silently. The phase is a fact beside that sentence, except the one the operator must hear
 * whether or not the line is in view: a model gateway that is unavailable and being retried joins
 * the sentence itself (`runPhaseIsAnnounced`; review thread 6pydza). It used to sit in its own span
 * outside the region, so a screen reader announced "Running" for the whole outage. The other
 * phases change with every tool call and would make the region chatter.
 */
// Keep the idle sentence in the live region when a run ends. Setup hints and any
// additional readiness problems still have their own visible text.
function RunStatusSummary({
  state,
  researchGrant,
  phase,
  awaits,
  missedStepCount,
}: {
  readonly missedStepCount: number;
  readonly state: CodingWorkbenchRuntimeState;
  readonly researchGrant: CodingWorkbenchRunStatusProps["researchGrant"];
  readonly phase: CodingWorkbenchRunPhase | null;
  readonly awaits: { readonly review: boolean; readonly answer: boolean };
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const setupStep = useWorkbenchModelSetupStep();
  const sentence = runStatusAnnouncement(
    state,
    t,
    researchGrant,
    phase,
    awaits,
    setupStep,
    missedStepCount,
  );
  const idle = t("codingWorkbench.announcement.noActiveRun");
  return (
    <span
      className={styles.cmpRunStatusSummary}
      role="status"
      data-testid="coding-runtime-announcement"
      aria-live="polite"
      aria-atomic="true"
    >
      {sentence.startsWith(idle) ? (
        <>
          <span className="sr-only">{idle}</span>
          {sentence.slice(idle.length)}
        </>
      ) : (
        sentence
      )}
    </span>
  );
}

export function CodingWorkbenchRunStatus({
  state,
  researchGrant,
  phase,
  failedCommandCount = 0,
  answeredWithoutTools = false,
  rollbackHistoryRunId,
  awaitingApproval = false,
  questionPending = false,
  starting = false,
  action = null,
  showSettledDuration,
  missedStepCount = 0,
  showReadiness = true,
}: CodingWorkbenchRunStatusProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const awaits = { review: awaitingApproval, answer: questionPending };
  const input = { state, phase, awaits, missedStepCount };
  const shownPhase = phase === "decision" ? null : phase;
  const statusRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={statusRef}
      tabIndex={-1}
      className={styles.cmpRunStatus}
      data-testid="coding-runtime-status"
      {...runStatusPresentation(input, starting)}
    >
      <p className={styles.cmpRunStatusLine}>
        <span className={styles.cmpRunStatusIndicator} aria-hidden="true" />
        <RunStatusSummary {...input} researchGrant={researchGrant} phase={shownPhase} />
        <RunDuration {...{ state, starting, showSettledDuration, t }} />
        <ActiveAgent state={state} t={t} />
        <RunPhase phase={shownPhase} state={state} t={t} />
        <FailedCommands count={failedCommandCount} t={t} />
        <NativeRetry state={state} t={t} />
      </p>
      {action}
      <RunStatusNotes
        state={state}
        starting={starting}
        t={t}
        answeredWithoutTools={answeredWithoutTools}
        rollbackHistoryRunId={rollbackHistoryRunId}
        showReadiness={showReadiness}
        statusRef={statusRef}
      />
    </div>
  );
}

function RunStatusNotes({
  state,
  starting,
  t,
  answeredWithoutTools,
  rollbackHistoryRunId,
  showReadiness,
  statusRef,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly starting: boolean;
  readonly t: CodingWorkbenchTranslate;
  readonly answeredWithoutTools: boolean;
  readonly rollbackHistoryRunId: string | undefined;
  readonly showReadiness: boolean;
  readonly statusRef: RefObject<HTMLElement | null>;
}): ReactNode {
  return (
    <>
      {answeredWithoutTools ? (
        <p className={styles.cmpRunStatusNote} data-testid="coding-runtime-answered-without-tools">
          {t("codingWorkbench.runStatus.answeredWithoutTools")}
        </p>
      ) : null}
      <RestorationNotice state={state} history={rollbackHistoryRunId} starting={starting} />
      <ProtectionAndReadiness
        state={state}
        protection={runProtection(state, starting)}
        showReadiness={showReadiness}
        statusRef={statusRef}
        t={t}
      >
        <StopCauseNote state={state} t={t} />
        <VerificationGapDetailNote state={state} t={t} />
      </ProtectionAndReadiness>
    </>
  );
}

/**
 * The same run status for assistive technology alone, where no status line is laid out: the setup
 * card centred before a repository is chosen has no run to time and states its own readiness.
 */
export function CodingWorkbenchRunAnnouncement({
  state,
  researchGrant,
}: Omit<CodingWorkbenchRunStatusProps, "phase">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const setupStep = useWorkbenchModelSetupStep();
  return (
    <p
      className="sr-only"
      role="status"
      data-testid="coding-runtime-announcement"
      aria-live="polite"
      aria-atomic="true"
    >
      {runStatusAnnouncement(state, t, researchGrant, null, undefined, setupStep)}
    </p>
  );
}
