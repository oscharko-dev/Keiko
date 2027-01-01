import { replacedAgentModelsText } from "./CodingRunAgentModelsNotice";
import { refusedProjectAgentsText } from "./CodingRunProjectAgentsNotice";
import { openUnprotectedQuestion } from "@/lib/unprotected-choice";
import { gatewayVerificationContradictsReadiness } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import {
  CODING_SESSION_READ_FAILURE_CODES,
  type CodingWorkbenchStartupMemoryWaitReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  CodingWorkbenchConnectorScope,
  CodingWorkbenchIssueBindingFailure,
  CodingWorkbenchMode,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchModelSource,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchVerificationGap,
} from "@oscharko-dev/keiko-contracts";
import { SELECTION_MISMATCH_ERROR_CODE } from "@/lib/coding-workbench-runtime-mutations";
import { modelSetupStep, type ModelSetupStep, type SetupCondition } from "@/lib/setup-condition";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import type { WorkbenchModelReadiness } from "./codingWorkbenchModelReadiness";
import { workbenchRunRefusalTone, type WorkbenchNoticeTone } from "./codingWorkbenchNotice";
import {
  runEndedUnchecked,
  runLacksDelivery,
  type CodingWorkbenchRunPhase,
} from "./codingWorkbenchRunFacts";
import type { RestoredWorkspaceRunHold } from "@/lib/verified-task-workspace-restore";
import {
  codingWorkbenchStartBlocker,
  toolCheckOffered,
  type CodingWorkbenchResourceStatus,
  type CodingWorkbenchClientError,
  type CodingWorkbenchMutationKind,
  type CodingWorkbenchRuntimeState,
  type CodingWorkbenchStartBlocker,
} from "@/lib/coding-workbench-live-state";

export function cx(...classes: readonly (string | undefined | false)[]): string {
  return classes.filter((value): value is string => typeof value === "string").join(" ");
}

export const CONNECTOR_SCOPE_MESSAGE_KEYS: Record<
  CodingWorkbenchConnectorScope,
  CodingWorkbenchMessageKey
> = {
  "source-control.read": "codingWorkbench.approval.connectorScope.source-control.read",
  "source-control.write": "codingWorkbench.approval.connectorScope.source-control.write",
  "issue-tracker.read": "codingWorkbench.approval.connectorScope.issue-tracker.read",
  "issue-tracker.write": "codingWorkbench.approval.connectorScope.issue-tracker.write",
  "issue-tracker.admin": "codingWorkbench.approval.connectorScope.issue-tracker.admin",
  "knowledge-base.read": "codingWorkbench.approval.connectorScope.knowledge-base.read",
  "knowledge-base.write": "codingWorkbench.approval.connectorScope.knowledge-base.write",
};

export function modeLabel(mode: CodingWorkbenchMode, t: CodingWorkbenchTranslate): string {
  return t(`codingWorkbench.mode.${mode}.label`);
}

export function modelSourceLabel(
  source: CodingWorkbenchModelSource,
  t: CodingWorkbenchTranslate,
): string {
  if (source === "keiko-model-gateway") return t("codingWorkbench.modelSource.gateway");
  if (source === "openai-api-key-through-gateway")
    return t("codingWorkbench.modelSource.openaiGateway");
  return t("codingWorkbench.modelSource.codexSubscription");
}

// The sidecar gateway's closed unavailable reasons (coding-workbench-provider-api.ts allow-list),
// each with the operator's next step. "Model source unavailable." alone left the operator with no
// way to learn that a readiness check would have fixed it (workbench end-to-end run, 2026-09-03).
const SOURCE_UNAVAILABLE_REASON_KEYS: Readonly<Record<string, CodingWorkbenchMessageKey>> = {
  "missing-config": "codingWorkbench.source.unavailableReason.missing-config",
  "missing-provider": "codingWorkbench.source.unavailableReason.missing-provider",
  "missing-credentials": "codingWorkbench.source.unavailableReason.missing-credentials",
  "non-chat": "codingWorkbench.source.unavailableReason.non-chat",
  "no-tool-calling": "codingWorkbench.source.unavailableReason.no-tool-calling",
  "non-workflow-eligible": "codingWorkbench.source.unavailableReason.non-workflow-eligible",
  "non-coding-capable": "codingWorkbench.source.unavailableReason.non-coding-capable",
  "deployment-policy-disabled":
    "codingWorkbench.source.unavailableReason.deployment-policy-disabled",
  "subscription-source": "codingWorkbench.source.unavailableReason.subscription-source",
  // #3390 closeout: the source reported "available" with a context window too small for one
  // real request to survive (readiness gap, epic #3384). Appended, never renumbered.
  "model-context-window-insufficient":
    "codingWorkbench.source.unavailableReason.model-context-window-insufficient",
  // #3591 (1.1.7): transient — the Workbench re-reads the profile until the probe settles.
  "model-verification-pending":
    "codingWorkbench.source.unavailableReason.model-verification-pending",
  // PR #3452 (F73): the coding model's forced tool-call proof is missing or older than 24 h.
  "tool-calling-unverified": "codingWorkbench.source.unavailableReason.tool-calling-unverified",
  "conversation-not-ready": "codingWorkbench.source.unavailableReason.conversation-not-ready",
};

function sourceUnavailableReasonKey({
  source,
  selectedModelId,
}: Pick<CodingWorkbenchRuntimeState, "source" | "selectedModelId">):
  CodingWorkbenchMessageKey | undefined {
  const value = source.value;
  if (value === null || value.available || value.unavailableReason === undefined) {
    return undefined;
  }
  // "Check tool calling" is offered beside a selected model only (`toolCheckOffered`): without one
  // the sentence names what the person can do instead.
  if (value.unavailableReason === "tool-calling-unverified" && selectedModelId === null) {
    return "codingWorkbench.source.unavailableReason.tool-calling-unverified-unselected";
  }
  return SOURCE_UNAVAILABLE_REASON_KEYS[value.unavailableReason];
}

// #3907 AC3: a check the server is running is not a failure. It is narrated as "checking", never
// joins the run's status sentence as "unavailable" and raises no alert; the start blocker and the
// readiness details still name it.
function sourceVerificationPending(
  source: CodingWorkbenchRuntimeState["source"]["value"],
): boolean {
  return (
    source !== null &&
    !source.available &&
    source.unavailableReason === "model-verification-pending"
  );
}

/** The operator-facing sentence for an unavailable source's reason, or null when it has none. */
function sourceUnavailableReasonText(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string | null {
  const key = sourceUnavailableReasonKey(state);
  return key === undefined ? null : t(key);
}

function runStateLabel(
  state: CodingWorkbenchRuntimeStateName,
  t: CodingWorkbenchTranslate,
): string {
  return t(`codingWorkbench.runState.${state}`);
}

export type VerificationSummary = NonNullable<
  Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>["verificationSummary"]
>;

// The canonical failed count also includes blocked and interrupted steps. Older summaries
// do not identify all of these subsets. Only an explicit denial proves a step never started.
export function shownVerificationStatus(
  summary: VerificationSummary,
): VerificationSummary["status"] | "notRun" | "incomplete" {
  if (summary.status === "passed") return summary.passedCount > 0 ? "passed" : "notRun";
  const denied = summary.deniedCount ?? 0;
  const unfinished = summary.notRunCount ?? denied;
  if (summary.failedCount !== unfinished) return summary.status;
  if (summary.passedCount > 0) return unfinished > 0 ? "partial" : summary.status;
  return unfinished > denied ? "incomplete" : "notRun";
}

export function verificationResultLabel(
  summary: VerificationSummary,
  t: CodingWorkbenchTranslate,
): string {
  const changed = summary.scriptChanged === true;
  return t(`codingWorkbench.verification.${changed ? "resultScriptChanged" : "result"}`, {
    verifier: t(`codingWorkbench.verification.verifier.${summary.verifierId}`),
    status: t(`codingWorkbench.verification.status.${shownVerificationStatus(summary)}`),
  });
}

/** The run reached its end, but a commit, push or pull request it tried did not happen. */
export function runLeftStepsUndone(
  run: CodingWorkbenchRuntimeState["run"]["value"],
  missedStepCount: number,
): boolean {
  return (
    missedStepCount > 0 &&
    (run?.state === "succeeded" || runEndedUnchecked(run) || runLacksDelivery(run, missedStepCount))
  );
}

function missedStepsLabel(count: number, t: CodingWorkbenchTranslate): string {
  return count === 1
    ? t("codingWorkbench.runStatus.missedStep")
    : t("codingWorkbench.runStatus.missedSteps", { count });
}

// Events can be evicted or lost across reconnects. Only a terminal server snapshot
// can state which check attempts were last. Without it, report just the end of the run.
function settledRunLabel(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  missedStepCount: number,
): string | undefined {
  const run = state.run.value;
  // A commit, push or pull request that did not happen is what the person has to know first.
  if (runLeftStepsUndone(run, missedStepCount)) return missedStepsLabel(missedStepCount, t);
  if (runEndedUnchecked(run)) return t("codingWorkbench.verification.incomplete");
  if (run?.state !== "succeeded") return undefined;
  const checks = state.run.status === "ready" ? run.latestChecks : undefined;
  return joinedAnnouncements([
    t("codingWorkbench.runStatus.finished"),
    ...(checks ?? []).map((summary) => verificationResultLabel(summary, t)),
  ]);
}

/**
 * The information panel's run state (#4667): the verdict the status line gives. A Workbench that
 * cannot start reads "Not ready to start" there too, and a run status still being read is said to
 * be, never "Ready to start".
 */
export function runStateFact(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  missedStepCount = 0,
): string {
  if (state.run.status === "loading") return t("codingWorkbench.announcement.runChecking");
  const pending = pendingStateLabel(state, NO_AWAITED_DECISION, t);
  if (pending !== undefined) return pending;
  const name = state.run.value?.state ?? "idle";
  if (name === "idle" && !state.canStart) return t("codingWorkbench.header.notReady");
  return settledRunLabel(state, t, missedStepCount) ?? runStateLabel(name, t);
}

// What the person is waiting for when the run's own state does not say it yet. A start waits for
// its answer from the server (the runtime is launched first) and no run is shown until it arrives:
// the line says so at once instead of "No active coding run.". A file change held for review
// leaves the run `running` on the server (the review travels over the editor bridge, not the
// permission flow), so the line says what the run waits for. So does a question the model asked:
// the run stays `running` while it waits for the answer, and a colour alone would not say so.
function pendingStateLabel(
  state: CodingWorkbenchRuntimeState,
  awaits: CodingWorkbenchAwaitedDecision,
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (openUnprotectedQuestion(state) !== undefined)
    return t("codingWorkbench.announcement.answerNeeded");
  const runState = state.run.value?.state;
  const starting = state.mutation.kind === "start" && state.mutation.status === "pending";
  if (starting && !activeRunState(runState)) return runStateLabel("starting", t);
  if (runState !== "running") return undefined;
  if (awaits.review) return runStateLabel("awaiting-approval", t);
  return awaits.answer ? t("codingWorkbench.announcement.answerNeeded") : undefined;
}

/** What the person holds the run up with while the server still reports it `running`. */
export interface CodingWorkbenchAwaitedDecision {
  /** A file change waits for the person's review. */
  readonly review: boolean;
  /** A question of the model waits for the person's answer. */
  readonly answer: boolean;
}

const NO_AWAITED_DECISION: CodingWorkbenchAwaitedDecision = { review: false, answer: false };

function runAnnouncement(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  awaits: CodingWorkbenchAwaitedDecision,
  missedStepCount: number,
): string {
  if (state.run.status === "loading") return t("codingWorkbench.announcement.runChecking");
  const snapshot = state.run.value;
  const pending = pendingStateLabel(state, awaits, t);
  if (pending !== undefined) return pending;
  if (snapshot === null) return t("codingWorkbench.announcement.noActiveRun");
  if (snapshot.state === "idle" && !state.canStart) {
    return t("codingWorkbench.header.notReady");
  }
  if (
    snapshot.state === "idle" &&
    state.runtime.value?.runtimeEvidenceClass === "functional-not-platform-qualified"
  ) {
    return t("codingWorkbench.header.readyEvaluation");
  }
  // #3907 (owner: less is more): the run's state is the status; its internal revision counter told
  // the human nothing they could act on.
  return settledRunLabel(state, t, missedStepCount) ?? runStateLabel(snapshot.state, t);
}

function setupKey(status: CodingWorkbenchResourceStatus): CodingWorkbenchMessageKey | undefined {
  if (status === "ready") return "codingWorkbench.announcement.setupReady";
  if (status === "loading") return "codingWorkbench.announcement.setupChecking";
  if (status === "unavailable") return "codingWorkbench.announcement.setupUnavailable";
  return undefined;
}

function researchAnnouncement(
  grant: CodingWorkbenchRuntimeResearchGrant | null,
  t: CodingWorkbenchTranslate,
): string {
  return grant === null ? "" : t("codingWorkbench.announcement.researchActive");
}

function withClosingPunctuation(sentence: string): string {
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
}

// Sentences read one after another: a part that lacks its closing punctuation (the header's "Not
// ready to start") gets a full stop, so the facts that follow it never run into it.
function joinedAnnouncements(announcements: readonly string[]): string {
  return announcements
    .filter((announcement) => announcement.length > 0)
    .reduce(
      (joined, announcement) =>
        joined.length === 0 ? announcement : `${withClosingPunctuation(joined)} ${announcement}`,
      "",
    );
}

// The run phases the live status sentence states. A model gateway that is unavailable and being
// retried rides on for minutes, and the run state beside it ("Running") reads the same as a healthy
// run, so a reader who cannot see the status line would hear nothing of the outage (review thread
// 6pydza). The other phases change with every tool call: announcing them would make the polite
// region chatter, so they are shown beside the sentence and not in it.
const ANNOUNCED_PHASES: ReadonlySet<CodingWorkbenchRunPhase> = new Set(["gateway"]);

/**
 * True for a run phase that the live status sentence states (`runStatusAnnouncement`). That sentence
 * is also the visible text of the status line, so the line must not show such a phase a second time
 * beside it.
 */
export function runPhaseIsAnnounced(phase: CodingWorkbenchRunPhase | null): boolean {
  return phase !== null && ANNOUNCED_PHASES.has(phase);
}

function phaseAnnouncement(
  phase: CodingWorkbenchRunPhase | null,
  t: CodingWorkbenchTranslate,
): string {
  if (phase === null || !ANNOUNCED_PHASES.has(phase)) return "";
  return withClosingPunctuation(t(`codingWorkbench.runStatus.phase.${phase}`));
}

export function startupMemoryWaitLabel(
  reason: CodingWorkbenchStartupMemoryWaitReason | undefined,
  t: CodingWorkbenchTranslate,
): string | undefined {
  return reason === undefined ? undefined : t(`codingWorkbench.runStatus.memoryWait.${reason}`);
}

function startMemoryAnnouncement(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string {
  if (state.mutation.status !== "pending" || state.mutation.kind !== "start") return "";
  return startupMemoryWaitLabel(state.run.value?.startupMemoryWait, t) ?? "";
}

/**
 * What the run itself is doing, for the live run status region: its state, its phase
 * when that is one the operator must hear (`runPhaseIsAnnounced`: a model gateway that is being
 * retried) and an active research grant, then — only when
 * there are any — the readiness facts that need attention (`readinessAttentionFacts`). #3873 live
 * review: the region used to open with all the readiness facts, so a reader heard "Model source
 * ready. …" before learning whether the run was still working; the healthy facts now live in the
 * readiness details. #3873 review: moving every fact there also left an unavailable runtime or an
 * unpaired window announced to no one, so a fact that says the Workbench cannot start stays in this
 * polite, atomic sentence, where it is also visible text, and the setup layout announces it as
 * well. The setup layout has no run and so no phase to pass.
 */
export function runStatusAnnouncement(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  researchGrant: CodingWorkbenchRuntimeResearchGrant | null = null,
  phase: CodingWorkbenchRunPhase | null = null,
  awaits: CodingWorkbenchAwaitedDecision = NO_AWAITED_DECISION,
  setupStep: ModelSetupStep | null = null,
  missedStepCount = 0,
): string {
  return joinedAnnouncements([
    runAnnouncement(state, t, awaits, missedStepCount),
    startMemoryAnnouncement(state, t),
    phaseAnnouncement(phase, t),
    researchAnnouncement(researchGrant, t),
    readinessAttentionFacts(state, t, setupStep),
  ]);
}

// The readiness announcements that say a part of the Workbench is missing or failing. They — and
// only they — join the live run status sentence. A fact that states what is not selected, not yet
// checked or still being checked is not on this list, and neither is the unverified evaluation
// runtime, which the readiness details state plainly (ADR-0163 D9, audit F-01): nothing here claims
// a plain "Runtime ready." over it, and a healthy Workbench keeps the run's own state first.
const ATTENTION_ANNOUNCEMENT_KEYS: ReadonlySet<CodingWorkbenchMessageKey> =
  new Set<CodingWorkbenchMessageKey>([
    "codingWorkbench.pairing.unpaired",
    "codingWorkbench.announcement.modelSource.unavailable",
    "codingWorkbench.announcement.modelSource.refreshFailed",
    "codingWorkbench.announcement.authenticationUnavailable",
    "codingWorkbench.announcement.authenticationRequired",
    "codingWorkbench.announcement.workspace.unavailable",
    "codingWorkbench.announcement.workspace.refreshFailed",
    "codingWorkbench.announcement.runtime.unavailable",
    "codingWorkbench.announcement.runtime.refreshFailed",
    "codingWorkbench.announcement.setupUnavailable",
  ]);

function readinessKeys(state: CodingWorkbenchRuntimeState): readonly CodingWorkbenchMessageKey[] {
  // F-01: the stated readiness must match the projected one — a source whose last probe failed is
  // stated as unavailable, not ready, exactly as `projectReadiness` treats it.
  const sourceAvailable =
    state.source.value?.runtimePreference === state.runtimePreference &&
    state.source.value.available &&
    !gatewayVerificationContradictsReadiness(state.source.value.verification);
  const workspaceAvailable = state.workspace.value?.health === "healthy";
  const runtimeAvailable = state.runtime.value?.runtimeAvailable === true;
  return [
    pairingKey(state),
    sourceVerificationPending(state.source.value)
      ? "codingWorkbench.announcement.modelSource.checking"
      : readinessKey("modelSource", state.source.status, sourceAvailable),
    sourceUnavailableReasonKey(state),
    authenticationKey(state),
    readinessKey("workspace", state.workspace.status, workspaceAvailable),
    runtimeAssuranceKey(state, runtimeAvailable),
    setupKey(state.codexSetup.status),
  ].filter((key): key is CodingWorkbenchMessageKey => key !== undefined);
}

/** The technical readiness facts behind a start, shown in the collapsed readiness details. */
export function readinessFacts(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): string {
  return joinedAnnouncements(readinessKeys(state).map((key) => t(key)));
}

/**
 * The readiness facts that need attention: the subset of `readinessFacts` that says a part of the
 * Workbench is missing or failing (an unpaired window, an unavailable source, workspace or runtime,
 * a failed refresh, a missing authentication). It is empty for a healthy Workbench, and it never
 * holds the facts that merely state what is not selected or not yet checked.
 */
export function readinessAttentionFacts(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  setupStep: ModelSetupStep | null = null,
): string {
  const quiet = new Set(setupQuietKeys(state, setupStep));
  if (state.pairing === "unpaired")
    quiet.add("codingWorkbench.announcement.workspace.refreshFailed");
  return joinedAnnouncements(
    readinessKeys(state)
      .filter((key) => ATTENTION_ANNOUNCEMENT_KEYS.has(key) && !quiet.has(key))
      .map((key) => t(key)),
  );
}

/** True when an unavailable runtime names a reason the person can act on (a real platform fact). */
function runtimeReasonActionable(state: CodingWorkbenchRuntimeState): boolean {
  const reason = state.runtime.value?.runtimeUnavailableReason;
  if (runtimeUnavailableMessageKey(reason) !== undefined) return true;
  return (
    reason === "runtime-unqualified" &&
    state.source.status === "ready" &&
    state.source.value?.available === true &&
    state.source.value.verification === "verified"
  );
}

// #4848: while the model still needs setting up, the setup hint says so calmly; the status line
// does not add "Model source unavailable.", nor "Runtime unavailable." for a runtime that names no
// reason of its own. A runtime reason with its own remedy is a real fact and stays.
function setupQuietKeys(
  state: CodingWorkbenchRuntimeState,
  setupStep: ModelSetupStep | null,
): ReadonlySet<CodingWorkbenchMessageKey> {
  if (setupStep === null) return new Set();
  const quiet = new Set<CodingWorkbenchMessageKey>([
    "codingWorkbench.announcement.modelSource.unavailable",
  ]);
  if (!runtimeReasonActionable(state))
    quiet.add("codingWorkbench.announcement.runtime.unavailable");
  return quiet;
}

// Release-audit F-08/RG-12: an unpaired window's run start is guaranteed to fail authority
// resolution (ADR-0141), so the narration must name pairing as the missing input instead of
// narrating "Workspace ready. Runtime ready." over a start that can never succeed. Silent while
// pairing is unconfirmed — the narration never claims a truth the workspaces read has not answered.
function pairingKey(state: CodingWorkbenchRuntimeState): CodingWorkbenchMessageKey | undefined {
  return state.pairing === "unpaired" ? "codingWorkbench.pairing.unpaired" : undefined;
}

type ReadinessAnnouncementState =
  "checking" | "refreshFailed" | "unavailable" | "ready" | "notSelected" | "notChecked";

function readinessAnnouncementState(
  status: CodingWorkbenchResourceStatus,
  available: boolean,
): ReadinessAnnouncementState {
  if (status === "loading") return "checking";
  if (status === "error") return "refreshFailed";
  if (status === "unavailable") return "unavailable";
  if (status === "ready") return available ? "ready" : "unavailable";
  if (status === "empty") return "notSelected";
  return "notChecked";
}

/**
 * SUBSTITUTES the generic runtime readiness line — never appends to it. "Runtime ready." spoken
 * over an unverified evaluation runtime is the same false green in the assistive-technology
 * channel that the pill's plain "Ready to start" is on screen (audit F-01, ADR-0163 D9).
 *
 * It is a dedicated helper rather than a new `ReadinessAnnouncementState` member because
 * `readinessKey` builds its key as a template literal typed against
 * `CodingWorkbenchMessageKey`: adding a state would force `modelSource.evaluation` and
 * `workspace.evaluation` keys to exist for resources that can never have that state.
 */
function runtimeAssuranceKey(
  state: CodingWorkbenchRuntimeState,
  runtimeAvailable: boolean,
): CodingWorkbenchMessageKey {
  if (
    runtimeAvailable &&
    state.runtime.status === "ready" &&
    state.runtime.value?.runtimeEvidenceClass === "functional-not-platform-qualified"
  ) {
    return "codingWorkbench.announcement.runtime.evaluation";
  }
  return readinessKey("runtime", state.runtime.status, runtimeAvailable);
}

function readinessKey(
  resource: "modelSource" | "workspace" | "runtime",
  status: CodingWorkbenchResourceStatus,
  available: boolean,
): CodingWorkbenchMessageKey {
  return `codingWorkbench.announcement.${resource}.${readinessAnnouncementState(status, available)}`;
}

function authenticationKey(state: CodingWorkbenchRuntimeState): CodingWorkbenchMessageKey {
  if (state.runtimePreference !== "codex-subscription") {
    return "codingWorkbench.announcement.authenticationNotSelected";
  }
  if (state.profile.status === "loading") {
    return "codingWorkbench.announcement.authenticationChecking";
  }
  if (state.profile.status === "error" || state.profile.status === "unavailable") {
    return "codingWorkbench.announcement.authenticationUnavailable";
  }
  const profile = state.profile.value;
  if (profile?.status === "connected") return "codingWorkbench.announcement.authenticationReady";
  if (profile?.status === "missing") return "codingWorkbench.announcement.authenticationRequired";
  if (profile !== null) return "codingWorkbench.announcement.authenticationUnavailable";
  return "codingWorkbench.announcement.authenticationNotChecked";
}

/**
 * True while a run is still live enough for the operator's end controls to reach it — exactly the
 * states from which the server's transition table still admits `taken-over` or `cancelled`
 * (pinned against that table in codingWorkbenchLabels.test.ts).
 *
 * `paused` belongs here. The server accepts stop and takeover from a paused run, the run keeps the
 * Authority Envelope minted for it, and its headless editor-bridge session must stay leased: a
 * changeset review that is already pending when the operator pauses can only be delivered over a
 * live bridge lease, so dropping `paused` silently discarded the operator's Approve/Deny.
 */
export function activeRunState(state: CodingWorkbenchRuntimeStateName | undefined): boolean {
  return (
    state === "starting" ||
    state === "ready" ||
    state === "running" ||
    state === "awaiting-approval" ||
    state === "paused" ||
    state === "stopping"
  );
}

/**
 * True while the run's model may still be producing text: before its first turn, while it runs and
 * while it is paused. An `awaiting-approval` run has finished its turn and waits for the operator
 * and a `stopping` run is ending, so an answer shown then is finished and keeps its code
 * highlighting and Copy button (#3873 review).
 *
 * A `paused` run's answer is not finished. Review thread 6pyds7 inverted the earlier pins that
 * treated it as finished: pausing refuses new work — an approval, a child tool mutation, a new
 * model-call admission — but aborts nothing, so the call the run had already admitted keeps
 * streaming into its message, and the safe-activity feed keeps delivering it while the run reads
 * `paused`. Offering Copy on that message would copy a partial code block and re-highlight it on
 * every batch. The cost is deliberate: the last text of a paused run that really is finished cannot
 * be told from one still being written, so it stays in its streaming form (no Copy button, no
 * highlighting) until the run settles or a tool call that began after it closes the message.
 *
 * Narrower than `activeRunState`, which keeps the end controls and the bridge lease for the whole
 * live run.
 */
export function generatingRunState(state: CodingWorkbenchRuntimeStateName | undefined): boolean {
  return state === "starting" || state === "ready" || state === "running" || state === "paused";
}

export function eventTitle(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "status") return t(`codingWorkbench.event.${event.eventKind}`);
  if (runEndedUnchecked(event)) return t("codingWorkbench.verification.incomplete");
  return event.state === "failed"
    ? t("codingWorkbench.event.runFailed")
    : runStateLabel(event.state, t);
}

// U-53: the agents that run on another model, by name, and how many settings name no agent of the run.
function eventAgentModelsDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "runtime-event" || event.eventKind !== "native-agent-models-refused")
    return "";
  const replaced = replacedAgentModelsText(event.replacedAgentModels ?? [], t);
  return [replaced, unusedAgentModelsText(event.refusedAgentModelCount ?? 0, t)]
    .filter((part) => part.length > 0)
    .join(" ");
}

function unusedAgentModelsText(count: number, t: CodingWorkbenchTranslate): string {
  if (count === 0) return "";
  return count === 1
    ? t("codingWorkbench.event.agentModelsRefused.one")
    : t("codingWorkbench.event.agentModelsRefused", { count });
}

function eventProjectAgentsDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "runtime-event" || event.eventKind !== "native-project-agents-refused")
    return "";
  return refusedProjectAgentsText(event.refusedProjectAgents ?? [], t);
}

export function eventDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  const failure = eventFailureDetail(event, t);
  return [
    failure,
    eventStoppedDetail(event, t),
    eventOutcomeDetail(event, t),
    eventContentTrustDetail(event, t),
    eventAgentModelsDetail(event, t),
    eventProjectAgentsDetail(event, t),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
}

// The run failures with a sentence of their own. F9 (#3873): the internal-error sentence belongs
// to `runtime-failed` alone; a run that ended on one of its bounds or on a model call names that
// cause instead. F5 (#3873): a run whose edits were refused again and again names its refusal
// class and the next step, never the generic sentence. A start the server refused before its first
// turn (`invalid-intent`: a file the first prompt referenced, or a slash command, was not accepted)
// names what to check. A run whose folder contains Keiko's own installation (`workspace-unqualified`,
// #4335) names the folder as the thing to change.
//
// Every code below has the sentence `codingWorkbench.event.failure.<code>`. The `runtime-supervisor-*`
// codes (#4068) name the step at which the Windows runtime supervisor refused a launch.
const NAMED_RUN_FAILURES = [
  "envelope-duration-exhausted",
  "native-memory-bound",
  "native-process-bound",
  "native-resource-monitor-unavailable",
  ...CODING_SESSION_READ_FAILURE_CODES,
  "output-exhausted-repeated",
  "output-limit-reached",
  "provider-unavailable",
  "model-turn-failed",
  "verification-not-evidenced",
  "edits-blocked",
  "edit-retries-exhausted",
  "authority-budget-exceeded",
  "invalid-intent",
  "workspace-unqualified",
  "runtime-supervisor-grants-acl",
  "runtime-supervisor-grants-directory",
  "runtime-supervisor-grants-capability",
  "runtime-supervisor-gateway-connect",
  "runtime-supervisor-gateway-admit",
  "runtime-supervisor-no-desktop",
  "runtime-supervisor-image-path",
  "runtime-supervisor-refused",
  "runtime-path-lookup-denied",
] as const satisfies readonly CodingWorkbenchRuntimeFailureCode[];
const RUN_FAILURE_MESSAGES: ReadonlyMap<string, CodingWorkbenchMessageKey> = new Map<
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchMessageKey
>([
  ["runtime-failed", "codingWorkbench.event.failure.runtime"],
  ["recovery-required", "codingWorkbench.recovery.summary"],
  ...NAMED_RUN_FAILURES.map((code) => [code, `codingWorkbench.event.failure.${code}`] as const),
]);

// F9 (#3873): a run that settles `cancelled` was stopped, which is not a failure, so its terminal
// entry says so instead of leaving a bare "Stopped" a reader could take for one. It never says WHO
// stopped it: the terminal status event is identical for the operator's Stop and for
// `CodingRuntimeOrchestrator.shutdown()` (an update, a restart or a machine shutdown), and an
// attribution here would blame the operator for a stop they never asked for (#3873 review). The
// settled snapshot does tell them apart (`stopCause`, U-31), and the run status line says so there.
function eventStoppedDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  return event.kind === "status" && event.state === "cancelled"
    ? t("codingWorkbench.event.stopped")
    : "";
}

function eventFailureDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  const turnFailure = turnFailureDetail(event, t);
  if (turnFailure.length > 0) return turnFailure;
  const key = runFailureMessageKey(event);
  return key === undefined ? "" : t(key);
}

// #4491: a run that changed code without a passing check after its last change names the concrete
// gap the server recorded; a run settled before the gap existed keeps the generic sentence.
const VERIFICATION_GAP_MESSAGES: Readonly<
  Record<CodingWorkbenchVerificationGap, CodingWorkbenchMessageKey>
> = {
  "no-check-run": "codingWorkbench.event.failure.verificationGap.no-check-run",
  "check-failed": "codingWorkbench.event.failure.verificationGap.check-failed",
  "check-not-started": "codingWorkbench.event.failure.verificationGap.check-not-started",
  "budget-exhausted": "codingWorkbench.event.failure.verificationGap.budget-exhausted",
};

function runFailureMessageKey(
  event: CodingWorkbenchRuntimeSseEvent,
): CodingWorkbenchMessageKey | undefined {
  if (event.failureCode === undefined) return undefined;
  if (event.kind === "status" && event.verificationGap !== undefined)
    return VERIFICATION_GAP_MESSAGES[event.verificationGap];
  return RUN_FAILURE_MESSAGES.get(event.failureCode) ?? "codingWorkbench.event.failure.generic";
}

/** The run's failure in the person's language, as its event names it; never the protocol code. */
export function runFailureFact(
  failureCode: CodingWorkbenchRuntimeFailureCode,
  t: CodingWorkbenchTranslate,
): string {
  return t(RUN_FAILURE_MESSAGES.get(failureCode) ?? "codingWorkbench.event.failure.generic");
}

const identityTranslate: CodingWorkbenchTranslate = (key) => key;

/**
 * True exactly when the card tells the person to create an error report: a run that settled
 * `failed`, or an event whose detail is the internal-error or generic failure sentence. The
 * timeline renders the report action from this one predicate, so those sentences never point to an
 * action that is not there.
 */
export function eventOffersErrorReport(event: CodingWorkbenchRuntimeSseEvent): boolean {
  // A run whose changes were not checked or whose check failed has nothing broken inside Keiko to
  // report, so it never offers the error report.
  if (isVerificationGapFailure(event)) return false;
  if (event.kind === "status" && event.state === "failed") return true;
  if (turnFailureDetail(event, identityTranslate).length > 0) return false;
  const key = runFailureMessageKey(event);
  return (
    key === "codingWorkbench.event.failure.runtime" ||
    key === "codingWorkbench.event.failure.generic"
  );
}

/** True exactly when the event is a run settled `failed` with `verification-not-evidenced` (#4491). */
function isVerificationGapFailure(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return (
    event.kind === "status" &&
    event.state === "failed" &&
    event.failureCode === "verification-not-evidenced"
  );
}

const MODEL_STEP_FAILURES = [
  "provider-failed",
  "stream-incomplete",
  "turn-rejected",
  "output-exhausted",
  "empty-answer",
  "invalid-tool-call",
  "context-overflow",
] as const;

/** Why a model step failed and what helps, for the codes that have a sentence of their own. */
export function modelStepFailureFact(
  code: string | undefined,
  t: CodingWorkbenchTranslate,
): string | undefined {
  const known = MODEL_STEP_FAILURES.find((candidate) => candidate === code);
  return known === undefined ? undefined : t(`codingWorkbench.event.turnFailure.${known}`);
}

function turnFailureDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "runtime-event" || event.eventKind !== "failure-redacted") return "";
  return modelStepFailureFact(event.failureCode, t) ?? "";
}

// #2637: an accepted research read handed quarantined public-page text to the run. The operator has
// to be able to SEE that a turn took in third-party content, not just that a fetch succeeded — the
// approval covered the destination, never what the page would say. Content-free: it reports the
// trust classification the runtime asserted, never a byte of the page.
function eventContentTrustDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "runtime-event" || event.contentTrust !== "untrusted") return "";
  return t("codingWorkbench.event.detailUntrustedContent");
}

// #2387: research-performed / skill-invoked / child-run-* frames carry a normalized outcome. It is
// appended as a content-free sentence so an exhausted budget or a cascaded stop is never mislabeled
// as a hard failure. Absent for every other event kind.
function eventOutcomeDetail(
  event: CodingWorkbenchRuntimeSseEvent,
  t: CodingWorkbenchTranslate,
): string {
  if (event.kind !== "runtime-event" || event.auxiliaryOutcome === undefined) return "";
  return t("codingWorkbench.event.detailOutcome", {
    outcome: t(`codingWorkbench.outcomeLabel.${event.auxiliaryOutcome}`),
  });
}

/**
 * The machine facts every rejected workbench action carries. Structural on purpose: the runtime
 * mutation error, a refused runtime question, and an undelivered changeset decision are produced by
 * three different layers and all three get the identical treatment.
 */
export interface CodingWorkbenchFailureFacts {
  readonly issueBindingFailure?: CodingWorkbenchIssueBindingFailure;
  readonly slotHold?: CodingWorkbenchClientError["slotHold"];
  readonly code: string;
  readonly correlationId?: string;
}

// F-09a: a rejected action (any non-ok result — never only one status code) must surface as a
// visible, actionable alert naming the machine error code and, when the transport carried one, the
// correlation id that ties this exact failure to its redacted server-side diagnostic. A generic
// sentence alone left the operator with a dead button and nothing to report. `summaryKey` is the
// caller's sentence saying WHICH action failed: "the requested runtime action", "sending your
// answer" and "confirming this decision" are three different truths and must not share one.
export function actionFailureAlert(
  summaryKey: CodingWorkbenchMessageKey,
  failure: CodingWorkbenchFailureFacts,
  t: CodingWorkbenchTranslate,
  extraValues: Readonly<Record<string, string>> = {},
): string {
  const generic = t(
    summaryKey === "codingWorkbench.alert.startRefusedActiveRun" && failure.slotHold
      ? `codingWorkbench.hold.${failure.slotHold}`
      : summaryKey,
    { ...extraValues, code: failure.code },
  );
  const issueSummary =
    failure.issueBindingFailure === undefined
      ? ""
      : t(`codingWorkbench.issue.error.${failure.issueBindingFailure}`);
  const summary =
    failure.issueBindingFailure === undefined ? generic : `${issueSummary} ${generic}`;
  return failure.correlationId === undefined
    ? summary
    : `${summary} ${t("codingWorkbench.alert.actionFailedSupportId", {
        correlationId: failure.correlationId,
      })}`;
}

/**
 * F-09a: an editor-changeset approve/deny that never reached the run must name the code that stopped
 * it — the run's file write is blocked until this decision lands, so "it failed" is not enough to
 * act on. `null` is only reachable if a delivery failure is ever flagged without facts; the generic
 * sentence keeps that path honest rather than rendering an empty alert.
 */
export function changesetDeliveryAlert(
  failure: CodingWorkbenchFailureFacts | null,
  t: CodingWorkbenchTranslate,
): string {
  return failure === null
    ? t("codingWorkbench.changesetReview.deliveryFailed")
    : actionFailureAlert("codingWorkbench.changesetReview.deliveryFailedCode", failure, t);
}

const REFRESH_FAILURE_ALERTS = [
  ["profile", "codingWorkbench.alert.authenticationRefreshFailed"],
  ["codexSetup", "codingWorkbench.alert.authenticationSetupRefreshFailed"],
  ["source", "codingWorkbench.alert.modelSourceRefreshFailed"],
  ["runtime", "codingWorkbench.alert.runtimeRefreshFailed"],
  ["workspace", "codingWorkbench.alert.workspaceRefreshFailed"],
  ["run", "codingWorkbench.alert.runRefreshFailed"],
  ["stream", "codingWorkbench.alert.eventStreamRefreshFailed"],
] as const;

// U-55: the refusal a window gets when its app session no longer exists, as after the server
// restarted under an open tab. Once the Workbench knows the window is unpaired, the pairing note
// says what to do; a red alert naming this code beside it tells the person nothing more. Any other
// refusal, and the same refusal of a paired or not yet checked window, stays an alert. The body-free
// diagnostic of the failed repair is written where the repair fails, not here. One exception: the
// workspace binding is quiet for any code while unpaired, see `refreshFailureResource`.
const UNPAIRED_REFUSALS: ReadonlySet<string> = new Set([
  "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
  "BROWSER_SESSION_REQUIRED",
]);

function isUnpairedRefusal(
  state: CodingWorkbenchRuntimeState,
  error: CodingWorkbenchClientError | null,
): boolean {
  return state.pairing === "unpaired" && UNPAIRED_REFUSALS.has(error?.code ?? "");
}

function shownMutationError(state: CodingWorkbenchRuntimeState): CodingWorkbenchClientError | null {
  return isUnpairedRefusal(state, state.mutation.error) ? null : state.mutation.error;
}

function refreshFailureResource(
  state: CodingWorkbenchRuntimeState,
): (typeof REFRESH_FAILURE_ALERTS)[number] | undefined {
  return REFRESH_FAILURE_ALERTS.find(
    ([resource]) =>
      state[resource].status === "error" &&
      !isUnpairedRefusal(state, state[resource].error) &&
      // The workspace binding is readable only over a connected browser, whatever code its
      // refusal carries here; it is read again once the window is connected.
      !(resource === "workspace" && state.pairing === "unpaired"),
  );
}

function refreshFailureAlert(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
): WorkbenchAlertNotice | null {
  const failure = refreshFailureResource(state);
  return failure === undefined
    ? null
    : { message: t(failure[1]), tone: "error", failure: state[failure[0]].error };
}

// Only retry the read named by this alert. Pairing and mutations have separate recovery.
export function alertRefreshTarget(
  state: CodingWorkbenchRuntimeState,
): "source" | "run" | undefined {
  if (state.pairing !== "paired" || shownMutationError(state) !== null) return undefined;
  const resource = refreshFailureResource(state)?.[0];
  if (resource === "run") return resource;
  return resource === "source" && state.runtimePreference === "managed-gateway"
    ? resource
    : undefined;
}

/**
 * A polite status for conditions that are expected to heal on their own: the browser reconnecting an
 * interrupted live stream. Never an alert; a stream that stays down escalates through `visibleAlert`.
 */
export function visibleStatusNotice(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  activityWaiting = false,
): string | null {
  if (state.streamCapacityWaiting && state.streamCapacityHeldElsewhere) {
    return t("codingWorkbench.status.eventStreamWaitingForConnectionElsewhere");
  }
  if (state.streamCapacityWaiting || activityWaiting)
    return t("codingWorkbench.status.eventStreamWaitingForConnection");
  return state.stream.status === "loading"
    ? t("codingWorkbench.status.eventStreamReconnecting")
    : null;
}

const WORKSPACE_HOLD_KEYS = {
  "run-starting": "codingWorkbench.repository.holdStarting",
  "retained-undo": "codingWorkbench.repository.holdUndo",
  "runtime-slot-held": "codingWorkbench.repository.holdOther",
} as const satisfies Record<RestoredWorkspaceRunHold, CodingWorkbenchMessageKey>;

export function workspaceHoldNoticeKey(
  hold: RestoredWorkspaceRunHold,
): (typeof WORKSPACE_HOLD_KEYS)[RestoredWorkspaceRunHold] {
  return WORKSPACE_HOLD_KEYS[hold];
}

// #4630: one sentence for every condition that withholds Start. The table is closed over the
// conditions `canStart` is derived from, so a new one does not compile without its sentence.
// "Still checking" is said only while something is checked; a settled condition names itself and
// the next step.
const START_BLOCKED_KEYS = {
  "action-pending": "codingWorkbench.composer.blocked.busy",
  "pairing-failed": "codingWorkbench.composer.blocked.pairingFailed",
  "pairing-checking": "codingWorkbench.composer.blocked.pairing",
  unpaired: "codingWorkbench.composer.blocked.unpaired",
  "source-checking": "codingWorkbench.composer.blocked.modelSource",
  "source-read-failed": "codingWorkbench.alert.modelSourceRefreshFailed",
  "source-unverified": "codingWorkbench.source.unavailableReason.tool-calling-unverified",
  "source-unavailable": "codingWorkbench.composer.blocked.modelSourceUnavailable",
  "source-unreachable": "codingWorkbench.composer.blocked.modelSourceUnreachable",
  "workspace-checking": "codingWorkbench.composer.blocked.workspace",
  "workspace-read-failed": "codingWorkbench.alert.workspaceRefreshFailed",
  "workspace-unbound": "codingWorkbench.composer.blocked.workspaceUnbound",
  "workspace-unhealthy": "codingWorkbench.composer.blocked.workspaceUnhealthy",
  "workspace-held": "codingWorkbench.repository.holdOther",
  "runtime-checking": "codingWorkbench.composer.blocked.runtime",
  "runtime-read-failed": "codingWorkbench.alert.runtimeRefreshFailed",
  "runtime-unavailable": "codingWorkbench.alert.runtimeUnqualified",
  "run-checking": "codingWorkbench.composer.blocked.run",
  "run-read-failed": "codingWorkbench.alert.runRefreshFailed",
  "run-active": "codingWorkbench.composer.blocked.runActive",
  "run-decision": "codingWorkbench.composer.blocked.runDecision",
  "model-selection": "codingWorkbench.composer.blocked.modelSelection",
} as const satisfies Record<CodingWorkbenchStartBlocker, CodingWorkbenchMessageKey>;

// The server's own closed reason, where the condition carries one, is more exact than the table's.
function namedStartBlockerKey(
  state: CodingWorkbenchRuntimeState,
  blocker: CodingWorkbenchStartBlocker,
): CodingWorkbenchMessageKey | undefined {
  if (
    blocker === "source-checking" ||
    blocker === "source-unverified" ||
    blocker === "source-unavailable"
  )
    return state.source.status === "ready" ? sourceUnavailableReasonKey(state) : undefined;
  if (blocker === "runtime-unavailable")
    return runtimeUnavailableMessageKey(state.runtime.value?.runtimeUnavailableReason);
  const hold = state.workspace.value?.runHold;
  return blocker === "workspace-held" && hold !== undefined
    ? workspaceHoldNoticeKey(hold)
    : undefined;
}

function startBlockerText(
  state: CodingWorkbenchRuntimeState,
  blocker: CodingWorkbenchStartBlocker,
  t: CodingWorkbenchTranslate,
): string {
  if (blocker === "workspace-unhealthy")
    return t(START_BLOCKED_KEYS[blocker], {
      health: t(`codingWorkbench.info.health.${state.workspace.value?.health ?? "unknown"}`),
    });
  return t(namedStartBlockerKey(state, blocker) ?? START_BLOCKED_KEYS[blocker]);
}

const MODEL_READINESS_KEYS: Readonly<
  Record<WorkbenchModelReadiness["kind"], CodingWorkbenchMessageKey>
> = {
  "not-activated": "codingWorkbench.source.unavailableReason.conversation-not-activated",
  "check-failed": "codingWorkbench.source.unavailableReason.conversation-check-failed",
  "request-failed": "codingWorkbench.source.unavailableReason.conversation-request-failed",
};

function sourceStandingAlert(
  state: CodingWorkbenchRuntimeState,
  readiness: WorkbenchModelReadiness | null,
  t: CodingWorkbenchTranslate,
): WorkbenchAlertNotice | null {
  // The catalog distinguishes setup from a real failed check or request, even when the source
  // itself reports the same reason for all three.
  if (readiness !== null) {
    return {
      message: t(MODEL_READINESS_KEYS[readiness.kind], { model: readiness.modelId }),
      tone: readiness.kind === "not-activated" ? "hint" : "error",
    };
  }
  const source = state.source.value;
  const message = sourceUnavailableReasonText(state, t);
  if (message === null) return null;
  if (source?.unavailableReason === "deployment-policy-disabled") return { message, tone: "info" };
  // An unanswered tool-calling check reports "tool-calling-unverified". A settled
  // "no-tool-calling" remains a failed check after the first-start setup above it is satisfied.
  const failed =
    source?.verification === "failed" || source?.unavailableReason === "no-tool-calling";
  return { message, tone: failed ? "error" : "hint" };
}

// The standing conditions: properties of the selected source or of this installation, not a failed
// action. They come after actionable refresh failures (one alert at a time — reporting a standing
// condition first would swallow the recoverable error). Pairing remains in the lifecycle narration,
// but it is not useful enough to take over the workbench as a banner.
function standingConditionAlert(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  setupVisible: boolean,
  modelReadiness: WorkbenchModelReadiness | null,
  setup: SetupCondition | null,
): WorkbenchAlertNotice | null {
  // #4848: a model that still needs setting up is the setup hint's to say, never an alert.
  const modelSetup = modelSetupStep(setup) !== null;
  // The source's own unavailability reason and next step. It reaches a SIGHTED operator only here:
  // the header chip renders "<label> — unavailable" with no reason, and the only other renderer of
  // `sourceUnavailableReasonText` is the source panel, which nothing mounts — so before this branch
  // the remedy existed for the sr-only live region alone (#3381 review). Ungated by `setupVisible`,
  // unlike the runtime note below: the bootstrap setup card states the runtime posture itself but
  // says nothing about the model source, so there is nothing to duplicate.
  const sourceAlert =
    sourceVerificationPending(state.source.value) || modelSetup || toolCheckOffered(state)
      ? null
      : sourceStandingAlert(state, modelReadiness, t);
  return sourceAlert ?? runtimeStandingAlert(state, t, setupVisible, modelSetup);
}

function runtimeStandingAlert(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  setupVisible: boolean,
  modelSetup: boolean,
): WorkbenchAlertNotice | null {
  // Last: the unqualified runtime, and only while the bootstrap setup section is off screen — it
  // states the same condition itself, and duplicating it would announce it twice to assistive
  // technology. This wording is its own: the setup copy invites binding a workspace, which is
  // already done here.
  if (
    setupVisible ||
    state.runtime.status !== "ready" ||
    state.runtime.value?.runtimeAvailable !== false
  ) {
    return null;
  }
  if (workbenchRuntimeDisabled(state)) return null;
  const reason = state.runtime.value.runtimeUnavailableReason;
  const key = runtimeUnavailableMessageKey(reason);
  // #4848: an unverified model can itself explain a generic runtime refusal.
  // A verified, usable source leaves a separate runtime problem to show.
  if (modelSetup && !runtimeReasonActionable(state)) return null;
  return {
    message: t(key ?? "codingWorkbench.alert.runtimeUnqualified"),
    tone: runtimeUnavailableTone(reason),
  };
}

export function workbenchRuntimeDisabled(state: CodingWorkbenchRuntimeState): boolean {
  return (
    state.runtime.status === "ready" &&
    state.runtime.value?.runtimeAvailable === false &&
    state.runtime.value.runtimeUnavailableReason === "runtime-disabled"
  );
}

// Present the server's first failed prerequisite, without guessing an OS or package lane (#4412).
// The server names the installation kind when it knows it (npm or desktop package), so the
// sentence names the one step for that kind.
const RUNTIME_ACTIVATION_MESSAGE_KEYS: ReadonlyMap<string, CodingWorkbenchMessageKey> = new Map([
  ["runtime-disabled", "codingWorkbench.runtime.disabled"],
  // #4068: a Windows runtime without a supervisor pin cannot confine a run, so it never starts one.
  ["gateway-service-unqualified", "codingWorkbench.gatewayService.unqualified"],
  ["platform-unqualified", "codingWorkbench.runtime.platformUnqualified"],
  ["npm-runtime-package-missing", "codingWorkbench.runtime.npmRuntimePackageMissing"],
  ["managed-runtime-package-missing", "codingWorkbench.runtime.managedRuntimePackageMissing"],
  ["portable-runtime-unverified", "codingWorkbench.runtime.portableRuntimeUnverified"],
  ["managed-runtime-unverified", "codingWorkbench.runtime.managedRuntimeUnverified"],
  ["dev-lane-refused", "codingWorkbench.runtime.developmentRefused"],
  ["payload-missing", "codingWorkbench.runtime.payloadMissing"],
  ["payload-unapproved", "codingWorkbench.runtime.payloadUnapproved"],
  ["payload-tampered", "codingWorkbench.runtime.payloadUnverified"],
  ["secure-read-unavailable", "codingWorkbench.runtime.secureReadUnavailable"],
  ["loopback-unavailable", "codingWorkbench.runtime.loopbackUnavailable"],
  ["install-volume-not-local", "codingWorkbench.installVolume.notLocal"],
  ["install-volume-unverified", "codingWorkbench.installVolume.unverified"],
  // #4359: the installed runtime is an earlier OpenCode that Keiko no longer approves.
  ["runtime-outdated", "codingWorkbench.runtime.outdated"],
]);

/** The sentence for a runtime that is unavailable for a reason the human can act on. */
export function runtimeUnavailableMessageKey(
  reason: string | undefined,
): CodingWorkbenchMessageKey | undefined {
  if (reason === undefined) return undefined;
  return RUNTIME_ACTIVATION_MESSAGE_KEYS.get(reason);
}

const FAILED_RUNTIME_PREREQUISITES: ReadonlySet<string> = new Set([
  "portable-runtime-unverified",
  "managed-runtime-unverified",
  "payload-missing",
  "payload-tampered",
  "secure-read-unavailable",
  "loopback-unavailable",
]);

export function runtimeUnavailableTone(reason: string | undefined): "hint" | "info" | "error" {
  if (reason === "runtime-disabled" || reason === "payload-unapproved") return "info";
  return reason !== undefined && FAILED_RUNTIME_PREREQUISITES.has(reason) ? "error" : "hint";
}

// #4068: a start the Windows broker cannot confine names what to change: the work location, or the
// drive Keiko keeps its worktrees on.
const START_REFUSAL_SUMMARY_KEYS: ReadonlyMap<string, CodingWorkbenchMessageKey> = new Map([
  [
    "CODING_RUNTIME_WORKSPACE_UNQUALIFIED",
    "codingWorkbench.alert.startRefusedWorkspaceUnqualified",
  ],
  [
    "CODING_RUNTIME_WORKSPACE_LOCATION_UNSUPPORTED",
    "codingWorkbench.alert.startRefusedWorkspaceLocation",
  ],
  [
    "CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED",
    "codingWorkbench.alert.startRefusedWorkspaceVolume",
  ],
  ["CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED", "codingWorkbench.alert.startHeldUnprotected"],
  // #4351: a Start belongs to the model it was pressed for.
  ["CODING_RUNTIME_MODEL_CHANGED_DURING_CHECK", "codingWorkbench.alert.startEndedModelChanged"],
  // #4491: the run failed before Keiko could record its task, so nothing of it can be opened.
  ["CODING_RUNTIME_TASK_HISTORY_FAILED", "codingWorkbench.alert.startFailedTaskHistory"],
  // Loading a saved session can fail on resume or fork. Use the same reason as the timeline.
  ...CODING_SESSION_READ_FAILURE_CODES.map(
    (code) =>
      [
        `CODING_RUNTIME_${code.replaceAll("-", "_").toUpperCase()}`,
        `codingWorkbench.event.failure.${code}`,
      ] as const,
  ),
  ["CODING_RUNTIME_NATIVE_MEMORY_BOUND", "codingWorkbench.event.failure.native-memory-bound"],
  ["CODING_RUNTIME_NATIVE_PROCESS_BOUND", "codingWorkbench.event.failure.native-process-bound"],
  [
    "CODING_RUNTIME_NATIVE_RESOURCE_MONITOR_UNAVAILABLE",
    "codingWorkbench.event.failure.native-resource-monitor-unavailable",
  ],
]);

// #4491: every other closed start-refusal code names its cause and the next step. The word after
// `startRefused` in the catalog key is all that differs between them; the drift codes share one.
type StartRefusedAlert =
  | "ActiveRun"
  | "IssueContext"
  | "AuthorityExpired"
  | "AuthorityReplayed"
  | "AuthorityBudget"
  | "ApprovalActivation"
  | "ReplayCap"
  | "EditsBlocked"
  | "SelectionMismatch"
  | "ExpectedWorkspaceMissing"
  | "GitUnavailable"
  | "KnowledgePodUnavailable"
  | "PodRuntime"
  | "JiraPodUnavailable"
  | "GitHubPodUnavailable"
  | "McpRuntime"
  | "McpServerNameReserved"
  | "McpServerUnavailable"
  | "RetryPredecessorUnreadable"
  | "RetryBindingUnavailable"
  | "RetryBindingChanged";

const START_REFUSED_ALERT_OF_CODE: Readonly<Record<string, StartRefusedAlert>> = {
  ACTIVE_RUN_CONFLICT: "ActiveRun",
  ISSUE_CONTEXT_UNAVAILABLE: "IssueContext",
  AUTHORITY_EXPIRED: "AuthorityExpired",
  AUTHORITY_REPLAYED: "AuthorityReplayed",
  AUTHORITY_BUDGET_EXCEEDED: "AuthorityBudget",
  APPROVAL_ACTIVATION_FAILED: "ApprovalActivation",
  REPLAY_CAP_EXHAUSTED: "ReplayCap",
  EDITS_BLOCKED: "EditsBlocked",
  WORKSPACE_SELECTION_MISMATCH: "SelectionMismatch",
  EXPECTED_WORKSPACE_MISSING: "ExpectedWorkspaceMissing",
  GIT_UNAVAILABLE: "GitUnavailable",
  // #4698: the selection itself blocked the start, so the sentence points at the Pod or server.
  KNOWLEDGE_POD_UNAVAILABLE: "KnowledgePodUnavailable",
  POD_RUNTIME_UNSUPPORTED: "PodRuntime",
  JIRA_POD_UNAVAILABLE: "JiraPodUnavailable",
  GITHUB_POD_UNAVAILABLE: "GitHubPodUnavailable",
  MCP_RUNTIME_UNSUPPORTED: "McpRuntime",
  MCP_SERVER_NAME_RESERVED: "McpServerNameReserved",
  MCP_SERVER_UNAVAILABLE: "McpServerUnavailable",
  RETRY_PREDECESSOR_UNREADABLE: "RetryPredecessorUnreadable",
  RETRY_BINDING_CHANGED: "RetryBindingChanged",
};

// #4698 review: a Retry states no selection and inherits its run's Pods and servers, so the Pods
// menu never mends its refusal. A cause a restore mends asks to restore or start a new task; a
// cause no restore mends (a changed or unprovable server or credential, a runtime that cannot read
// Pods, a server under a reserved name, which renaming would make missing) asks only for a new task.
const RETRY_REFUSED_ALERT_OF_CODE: Readonly<Record<string, StartRefusedAlert>> = {
  KNOWLEDGE_POD_UNAVAILABLE: "RetryBindingUnavailable",
  JIRA_POD_UNAVAILABLE: "RetryBindingUnavailable",
  GITHUB_POD_UNAVAILABLE: "RetryBindingUnavailable",
  MCP_SERVER_UNAVAILABLE: "RetryBindingUnavailable",
  POD_RUNTIME_UNSUPPORTED: "RetryBindingChanged",
  MCP_RUNTIME_UNSUPPORTED: "RetryBindingChanged",
  MCP_SERVER_NAME_RESERVED: "RetryBindingChanged",
};

// The runtime supervisor's refusals, a denied path lookup and a refused intent already have a
// sentence of their own, keyed by the code in lower case with dashes.
const START_REFUSAL_EVENT_CODE =
  /^(INVALID_INTENT|RUNTIME_PATH_LOOKUP_DENIED|RUNTIME_SUPERVISOR_[A-Z_]+)$/u;
type StartRefusalEventKey =
  | "codingWorkbench.event.failure.invalid-intent"
  | "codingWorkbench.event.failure.runtime-path-lookup-denied"
  | `codingWorkbench.event.failure.runtime-supervisor-${
      | "grants-acl"
      | "grants-directory"
      | "grants-capability"
      | "gateway-connect"
      | "gateway-admit"
      | "no-desktop"
      | "image-path"
      | "refused"}`;

function startRefusalDetailKey(
  code: string,
  operation: CodingWorkbenchMutationKind | null,
): CodingWorkbenchMessageKey | undefined {
  const name = code.replace("CODING_RUNTIME_", "");
  if (name.endsWith("_DRIFT")) return "codingWorkbench.alert.startRefusedDrift";
  const alert =
    (operation === "retry" ? RETRY_REFUSED_ALERT_OF_CODE[name] : undefined) ??
    START_REFUSED_ALERT_OF_CODE[name];
  if (alert !== undefined) return `codingWorkbench.alert.startRefused${alert}`;
  if (!START_REFUSAL_EVENT_CODE.test(name)) return undefined;
  const slug = name.toLowerCase().replaceAll("_", "-");
  const key = `codingWorkbench.event.failure.${slug}` as StartRefusalEventKey;
  return key;
}

// #3565 Observation 17: a start the server refused for a nameable cause gets the sentence that
// tells the operator what to do, not the generic "review the live state and retry". #3603: a model
// whose window cannot hold a coding run's prompt, or whose window is still being verified, says so.
// The sentence is chosen by the refused operation and its code: a Retry's next step differs.
function startRefusalSummaryKey(
  code: string,
  operation: CodingWorkbenchMutationKind | null,
  modelRefusalReason?: CodingWorkbenchModelRefusalReason,
): CodingWorkbenchMessageKey {
  if (code === "CODING_RUNTIME_MODEL_UNAVAILABLE") {
    if (modelRefusalReason === "model-context-window-insufficient")
      return "codingWorkbench.alert.startRefusedModelWindow";
    if (modelRefusalReason === "model-verification-pending")
      return "codingWorkbench.alert.startRefusedModelVerificationPending";
    return "codingWorkbench.alert.startRefusedModelUnavailable";
  }
  return (
    START_REFUSAL_SUMMARY_KEYS.get(code) ??
    startRefusalDetailKey(code, operation) ??
    "codingWorkbench.alert.actionFailedCode"
  );
}

// A refused undo or restore is not a refused start: it says why no file changed.
function revertRefusalKey(
  mutationError: CodingWorkbenchClientError,
  operation: CodingWorkbenchMutationKind | null,
): CodingWorkbenchMessageKey | undefined {
  if (operation !== "revert" || mutationError.code !== "CODING_RUNTIME_INVALID_INTENT")
    return undefined;
  return `codingWorkbench.revert.refused.${mutationError.revertRefusalReason ?? "other"}`;
}

// messages.html: an undo that can't work is a calm hint; nothing failed and nothing waits.
function mutationTone(
  mutationError: CodingWorkbenchClientError,
  operation: CodingWorkbenchMutationKind | null,
): WorkbenchNoticeTone {
  if (revertRefusalKey(mutationError, operation) !== undefined) return "hint";
  return workbenchRunRefusalTone(mutationError.code) ?? "error";
}

function mutationFailureAlert(
  mutationError: CodingWorkbenchClientError,
  operation: CodingWorkbenchMutationKind | null,
  t: CodingWorkbenchTranslate,
  checkoutBranchChangedTo: string | null,
): string {
  // U-39 (#4491): a start refused for the selection, where the same repository's checkout moved
  // to another branch outside Keiko, says so instead of naming another repository.
  if (checkoutBranchChangedTo !== null && mutationError.code === SELECTION_MISMATCH_ERROR_CODE) {
    return actionFailureAlert("codingWorkbench.alert.startRefusedBranchChanged", mutationError, t, {
      branch: checkoutBranchChangedTo,
    });
  }
  // #4698: a Retry states no selection, so the one thing it can widen is its access mode.
  if (mutationError.widenedSelectionField !== undefined) {
    return actionFailureAlert("codingWorkbench.alert.startRefusedRetryWidened", mutationError, t);
  }
  const revertKey = revertRefusalKey(mutationError, operation);
  if (revertKey !== undefined) return actionFailureAlert(revertKey, mutationError, t);
  return actionFailureAlert(
    startRefusalSummaryKey(mutationError.code, operation, mutationError.modelRefusalReason),
    mutationError,
    t,
  );
}

export interface WorkbenchAlertNotice {
  readonly message: string;
  readonly tone: WorkbenchNoticeTone;
  readonly failure?: CodingWorkbenchClientError | null;
}

export function visibleWorkbenchNotice(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  setupVisible: boolean,
  authorityError: string | null = null,
  modelReadiness: WorkbenchModelReadiness | null = null,
  checkoutBranchChangedTo: string | null = null,
  setup: SetupCondition | null = null,
): WorkbenchAlertNotice | null {
  const mutationError = shownMutationError(state);
  if (mutationError) {
    return {
      message: mutationFailureAlert(mutationError, state.mutation.kind, t, checkoutBranchChangedTo),
      tone: mutationTone(mutationError, state.mutation.kind),
      failure: mutationError,
    };
  }
  const refreshAlert = refreshFailureAlert(state, t);
  if (refreshAlert !== null) return refreshAlert;
  if (!setupVisible && authorityError !== null) return { message: authorityError, tone: "error" };
  return standingConditionAlert(state, t, setupVisible, modelReadiness, setup);
}

export function visibleAlert(...args: Parameters<typeof visibleWorkbenchNotice>): string | null {
  return visibleWorkbenchNotice(...args)?.message ?? null;
}

// The same words as the setup hint: a model that is there but too small is not a missing model.
function modelSetupStepText(
  state: CodingWorkbenchRuntimeState,
  step: NonNullable<ReturnType<typeof modelSetupStep>>,
  t: CodingWorkbenchTranslate,
): string {
  const tooSmall =
    step === "choose-model" &&
    state.source.value?.unavailableReason === "model-context-window-insufficient";
  return t(
    tooSmall
      ? "codingWorkbench.source.unavailableReason.model-context-window-insufficient"
      : `codingWorkbench.setupHint.${step}.body`,
  );
}

export function startBlockedReason(
  state: CodingWorkbenchRuntimeState,
  t: CodingWorkbenchTranslate,
  setupVisible: boolean,
  authorityError: string | null = null,
  modelReadiness: WorkbenchModelReadiness | null = null,
  setup: SetupCondition | null = null,
): string | null {
  if (state.canStart) return null;
  const blocker = codingWorkbenchStartBlocker(state);
  if (blocker === "action-pending") return startBlockerText(state, blocker, t);
  const alert = visibleAlert(state, t, setupVisible, authorityError, modelReadiness, null, setup);
  if (alert !== null) return alert;
  const step = modelSetupStep(setup);
  if (step !== null) return modelSetupStepText(state, step, t);
  return blocker === null
    ? t("codingWorkbench.composer.blocked.notReady")
    : startBlockerText(state, blocker, t);
}
