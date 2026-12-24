import type { CodingWorkbenchRuntimeState } from "@/lib/coding-workbench-live-state";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityFeed,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchVerificationGap,
} from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

/**
 * What a live run is doing right now, as far as the Workbench can tell (#3873 live review: with a
 * model that takes minutes per turn, "Running" alone left the operator guessing). `decision` is
 * any human decision the run waits for: an approval, a changeset review, a question or a pause
 * reason only an operator can resolve. `gateway` is a model gateway that is unavailable and being
 * retried (#3873 review: an outage rides on for minutes, and "Waiting for the model" read the same
 * as a slow generation).
 */
export type CodingWorkbenchRunPhase =
  "decision" | "gateway" | "mcp" | "verifier" | "tool" | "subagents" | "model";

export interface CodingWorkbenchRunPhaseInput {
  readonly snapshot: CodingWorkbenchRuntimeSnapshot | null;
  readonly feed: AvailableCodingSafeActivityFeed | null;
  /** The run's runtime events the Workbench holds; the gateway facts among them decide `gateway`. */
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
  /** True while a question or a changeset review waits for the operator. */
  readonly pendingDecision: boolean;
}

/** The turn stays in its first-step wait until it has an assistant message or a tool call. */
export function awaitedFirstStep(
  feed: AvailableCodingSafeActivityFeed | null,
  generating: boolean,
): string | undefined {
  if (!generating) return undefined;
  const turn = feed?.turns.at(-1);
  if (turn === undefined) return "run-start";
  const answered =
    turn.tools.length > 0 || turn.messages.some((message) => message.role === "assistant");
  return answered ? undefined : turn.turnId;
}

/** Before the first step, the transcript owns the more specific model or MCP wait. */
export function runDockPhase(
  phase: CodingWorkbenchRunPhase | null,
  feed: AvailableCodingSafeActivityFeed | null,
): CodingWorkbenchRunPhase | null {
  const firstStepPhase = phase === "model" || phase === "mcp";
  return firstStepPhase && awaitedFirstStep(feed, true) !== undefined ? null : phase;
}

// The vetted verifier tool (opencodeToolSchemas.ts); any other tool is ordinary tool work.
const VERIFIER_TOOL = "keiko_verification";
const UNSETTLED_TOOL_STATES: ReadonlySet<string> = new Set(["pending", "running"]);
const TERMINAL_RUN_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
]);

/** True for a run that has settled: it will not change again. */
export function settledRunState(state: CodingWorkbenchRuntimeStateName): boolean {
  return TERMINAL_RUN_STATES.has(state);
}

const UNCHECKED_GAPS: ReadonlySet<CodingWorkbenchVerificationGap> = new Set([
  "check-not-started",
  "no-check-run",
  "budget-exhausted",
]);

/**
 * A run that did its work but whose last change no check covered. The server settles it `failed`,
 * because nothing evidences the change; for the person it is done and unchecked, never a failure
 * (#4878). A check that ran and failed stays one.
 */
export function runEndedUnchecked(
  status: Pick<CodingWorkbenchRuntimeSnapshot, "state" | "failureCode" | "verificationGap"> | null,
): boolean {
  return (
    status?.state === "failed" &&
    status.failureCode === "verification-not-evidenced" &&
    status.verificationGap !== undefined &&
    UNCHECKED_GAPS.has(status.verificationGap)
  );
}

/**
 * A run that did its work but reached for a commit and has none. The server settles it `failed`,
 * because nothing evidences the delivery; where a missed step says which one and why, the run is
 * done with a step open. Without one the settlement stays what it is.
 */
export function runLacksDelivery(
  status: Pick<CodingWorkbenchRuntimeSnapshot, "state" | "failureCode"> | null,
  missedStepCount: number,
): boolean {
  return (
    missedStepCount > 0 &&
    status?.state === "failed" &&
    status.failureCode === "delivery-not-evidenced"
  );
}

export function verificationCounts(
  summary: NonNullable<
    Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>["verificationSummary"]
  >,
): {
  readonly failed: number;
  readonly unrun: number;
} {
  const unrun = summary.notRunCount ?? summary.deniedCount ?? 0;
  return { failed: summary.failedCount - unrun, unrun };
}

export function runCanAwaitDecision(state: CodingWorkbenchRuntimeStateName | undefined): boolean {
  return state === "running" || state === "paused" || state === "awaiting-approval";
}

function awaitsDecision(input: CodingWorkbenchRunPhaseInput): boolean {
  const snapshot = input.snapshot;
  if (snapshot === null || !runCanAwaitDecision(snapshot.state)) return false;
  if (input.pendingDecision || snapshot.pendingPermission !== undefined) return true;
  if (snapshot.state === "awaiting-approval") return true;
  return snapshot.state === "paused" && snapshot.pauseReason !== undefined;
}

// Only the newest turn counts: a tool an older turn never settled is not what the run does now.
function unsettledTool(input: CodingWorkbenchRunPhaseInput): string | undefined {
  const feed = input.feed;
  if (feed === null || feed.runId !== input.snapshot?.runId) return undefined;
  const tools = feed.turns.at(-1)?.tools ?? [];
  return tools.findLast((tool) => UNSETTLED_TOOL_STATES.has(tool.state))?.tool;
}

/**
 * True while the run's model gateway is being retried: the newest event the Workbench holds for the
 * run is the `model-gateway-retrying` fact. The answer that ends an outage publishes
 * `model-gateway-recovered`, a call the run cancelled while it was retried publishes
 * `model-gateway-retry-stopped`, and any later event of the run — a failed turn, a pause, a
 * settlement — is newer still, so a lost closing frame cannot leave the status claiming an outage
 * for good. The sidecar route publishes the retrying fact again when a later frame ended the phase
 * while the call kept retrying, so the status follows the retry for as long as it lasts.
 */
export function modelGatewayRetrying(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  runId: string | undefined,
): boolean {
  if (runId === undefined) return false;
  const newest = events.findLast((event) => event.runId === runId);
  return newest?.kind === "runtime-event" && newest.eventKind === "model-gateway-retrying";
}

/** Native OpenCode attempt/schedule only; gateway retries never supply these physical facts. */
export function nativeRunRetry(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): NonNullable<
  Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>["nativeRetry"]
> | null {
  if (snapshot?.state !== "running" || snapshot.runId === undefined) return null;
  const fact = events.findLast(
    (event) =>
      event.runId === snapshot.runId &&
      event.kind === "runtime-event" &&
      event.eventKind === "native-retry-changed",
  );
  return fact?.kind === "runtime-event" ? (fact.nativeRetry ?? null) : null;
}

/**
 * How many of the run's subagents work while its own session is idle (U-52): the newest
 * `native-subagents-changed` fact of the running run, zero without one. A background subagent keeps
 * working after its parent went idle, so the run is not waiting for the model then.
 */
export function activeSubagentCount(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): number {
  if (snapshot?.state !== "running" || snapshot.runId === undefined) return 0;
  const fact = events.findLast(
    (event) =>
      event.runId === snapshot.runId &&
      event.kind === "runtime-event" &&
      event.eventKind === "native-subagents-changed",
  );
  return fact?.kind === "runtime-event" ? (fact.activeSubagentCount ?? 0) : 0;
}

/**
 * How many of the MCP servers selected for the run are still starting while Keiko holds the run's
 * first prompt for their tools: the newest `native-mcp-starting-changed` fact of the running run,
 * zero without one. Keiko keeps waiting for a slow server (owner decision 2026-12-12), so the run
 * is not waiting for the model then.
 */
export function startingMcpServerCount(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): number {
  if (snapshot?.state !== "running" || snapshot.runId === undefined) return 0;
  return runStartingMcpServers(events, snapshot.runId);
}

/** The newest starting MCP server count the events report for `runId`; zero without one. */
export function runStartingMcpServers(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  runId: string | undefined,
): number {
  if (runId === undefined) return 0;
  const fact = events.findLast(
    (event) =>
      event.runId === runId &&
      event.kind === "runtime-event" &&
      event.eventKind === "native-mcp-starting-changed",
  );
  return fact?.kind === "runtime-event" ? (fact.startingMcpServerCount ?? 0) : 0;
}

/**
 * True for a Build run that settled successfully although the model never used a tool: the feed of
 * the run is whole and holds no tool call and no plan, so no file was edited and no command ran. A
 * display fact over counts the run already has, never a change to its outcome. The agent is the
 * run's own, never the picker for the next turn, and an unreported agent counts as not Build. A
 * Plan or custom agent is excluded: answering without edits is what a planning turn does. A feed
 * that lost turns or dropped signals proves nothing, and a plan tool becomes a plan, not a tool.
 * The runtime status and the activity feed arrive separately, so a feed still held from before the
 * settlement can predate a tool call: only a feed read after the run settled (`finalConfirmed`)
 * proves the absence.
 */
export function answeredWithoutTools(
  state: CodingWorkbenchRuntimeState,
  feed: CodingSafeActivityFeed | null,
  finalConfirmed: boolean,
): boolean {
  const run = state.run.value;
  if (!finalConfirmed || run?.state !== "succeeded" || run.agent !== "build") return false;
  if (feed?.availability !== "available" || feed.runId !== run.runId) return false;
  return feedProvesNoTools(feed);
}

// A whole feed (no evicted turn, no dropped signal) with turns, no plan and no tool in any turn.
function feedProvesNoTools(feed: AvailableCodingSafeActivityFeed): boolean {
  if (feed.truncated || feed.droppedEventCount !== 0 || feed.plan !== undefined) return false;
  return feed.turns.length > 0 && feed.turns.every((turn) => turn.tools.length === 0);
}

/** The current phase of the run, or null when the run is not live or its phase is not known. */
export function runPhase(input: CodingWorkbenchRunPhaseInput): CodingWorkbenchRunPhase | null {
  if (awaitsDecision(input)) return "decision";
  if (input.snapshot?.state !== "running") return null;
  if (modelGatewayRetrying(input.events, input.snapshot.runId)) return "gateway";
  if (startingMcpServerCount(input.snapshot, input.events) > 0) return "mcp";
  const tool = unsettledTool(input);
  if (tool === undefined) {
    return activeSubagentCount(input.snapshot, input.events) > 0 ? "subagents" : "model";
  }
  return tool === VERIFIER_TOOL ? "verifier" : "tool";
}

// The tool whose file change the person reviews: the bridge hands the diff to the review panel
// without naming the call, so the held call is the newest unsettled change-files call of the run.
const CHANGESET_EDIT_TOOL = "keiko_changeset_edit";

/**
 * The call a pending changeset review holds, or undefined when no review waits or the live feed
 * names no such open call. Only the newest turn counts, as in `unsettledTool`.
 */
export function heldChangesetCallId(
  feed: AvailableCodingSafeActivityFeed | null,
  runId: string | undefined,
  reviewPending: boolean,
): string | undefined {
  if (!reviewPending || feed === null || feed.runId !== runId) return undefined;
  const tools = feed.turns.at(-1)?.tools ?? [];
  return tools.findLast(
    (tool) => tool.tool === CHANGESET_EDIT_TOOL && UNSETTLED_TOOL_STATES.has(tool.state),
  )?.callId;
}

function instant(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function runEvents(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  runId: string,
): readonly CodingWorkbenchRuntimeSseEvent[] {
  return events.filter((event) => event.runId === runId);
}

/**
 * When the run started, from the events the Workbench already receives: the run's first published
 * event (sequence 0) or its `starting` status. No other event can stand in for the start — the
 * earliest retained event of a long run is not its start — so an unknown start stays unknown.
 */
export function runStartedAt(
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  runId: string,
): number | null {
  const start = runEvents(events, runId).find(
    (event) => event.sequence === 0 || (event.kind === "status" && event.state === "starting"),
  );
  return start === undefined ? null : instant(start.occurredAt);
}

/**
 * When a settled run settled: its terminal status event, else the time the snapshot names. An undo
 * after the run moves `updatedAt`, so a snapshot changed since carries its own `settledAt`.
 */
export function runSettledAt(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): number | null {
  if (snapshot?.runId === undefined || !TERMINAL_RUN_STATES.has(snapshot.state)) return null;
  const terminal = runEvents(events, snapshot.runId).find(
    (event) => event.kind === "status" && TERMINAL_RUN_STATES.has(event.state),
  );
  return instant(terminal?.occurredAt ?? snapshot.settledAt ?? snapshot.updatedAt);
}

/** A run duration in the operator's language: "45 s", "2 min 14 s", "1 h 3 min". */
export function formatRunDuration(milliseconds: number, t: CodingWorkbenchTranslate): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (hours > 0) return t("codingWorkbench.runStatus.duration.hours", { hours, minutes });
  if (minutes > 0) return t("codingWorkbench.runStatus.duration.minutes", { minutes, seconds });
  return t("codingWorkbench.runStatus.duration.seconds", { seconds });
}
