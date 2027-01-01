import { rmSync } from "node:fs";
import { join } from "node:path";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { MemoryScope } from "@oscharko-dev/keiko-contracts";
import { isCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import {
  memoryContinuationRefusal,
  NO_MEMORY_PROVENANCE,
  recordSessionContinuity,
  type CodingSessionContinuity,
  type ContinuityIntent,
  type ContinuityOutcome,
  type ContinuityReason,
  blockedWakeMayRetry,
  type ForkBoundary,
  type RetainedMemoryProvenance,
  type SessionContinuityRecord,
} from "./codingSessionContinuity.js";
import { OPENCODE_RUNTIME_READINESS_PROMPT } from "./opencodeLaunchProfile.js";
import { NATIVE_SESSION_ANCESTRY_MAX_DEPTH } from "./opencodeNativeSessionTree.js";
import { holdSchedulerLease, removeInheritedSchedules } from "./opencodeScheduleLease.js";
import type { ScheduledWakeHandoff } from "./opencodeScheduledWakeTurn.js";
import type {
  CheckoutResult,
  RetainedSessionBinding,
  RetainedSessionSource,
  RetainedSessionStore,
  RetainedWakePredecessor,
} from "./opencodeSessionRetention.js";
import { openCodePromptKind } from "./opencodeTurnOrigin.js";
import type { OpenCodeV2HttpClient } from "./opencodeV2HttpClient.js";
import { codingRuntimeFactDigest } from "./runtimeAuthorityService.js";

/**
 * The composition's half of native session continuity (S02/S03, #3904, ADR-0137 D10): seeding a
 * run's private runtime database from the task's retained entry before the runtime starts, binding
 * the run to the retained (or forked) session once it is up, and retaining the database of a run
 * that settled normally. Everything that decides whether a retained entry may be used lives in the
 * store (`opencodeSessionRetention.ts`); this module only asks, and every refusal leaves the run
 * exactly as a fresh one: its own empty session and the task's history context. A run that was
 * continued mints and holds its authority like any other; nothing in the database is read as such.
 */

/** What the composition hands in about the run it prepares and the runtime it launches. */
export interface SessionContinuationContext {
  readonly continuationRouteDigest?: string | undefined;
  readonly service: CodingSessionContinuity;
  /** Completed provider reasoning is transient; native history alone cannot restore that contract. */
  readonly freshReasoningHistory?: boolean | undefined;
  readonly workspaceId: string;
  readonly runtimeVersion: string;
  /** The input window of the run's model, the bound a retained history must fit. */
  readonly maxInputTokens: number;
  readonly activityLog: ServerLogSink | undefined;
  /**
   * The managed workspace the run's own one was provisioned from (#3903 AC4, #3902 AC3), as its
   * retained entries are bound: a fork may continue a task retained there. Absent, a fork continues
   * only a task retained in the run's own workspace.
   */
  readonly forkSource?: (() => RetainedSessionSource | undefined) | undefined;
  /**
   * The scopes the run may use memory in, as its start decided; none when it may not. A retained
   * session's memory text continues only if it still holds within them (#4698 review).
   */
  readonly memoryScopes?: readonly MemoryScope[] | undefined;
}

export interface ContinuedRunLocation {
  readonly runId: string;
  readonly runRoot: string;
  readonly workspaceRoot: string;
}

/** A run whose private database was seeded from a retained entry. */
export interface RunContinuation {
  readonly intent: ContinuityIntent;
  /** The task whose entry seeded the database. */
  readonly taskId: string;
  /** The retained session inside the seeded database. */
  readonly sessionId: string;
  readonly databaseBytes: number;
  readonly messageCount: number;
  readonly ageMs: number;
  /** Set once the session is bound: the messages of the session at that moment. */
  baselineIds?: ReadonlySet<string> | undefined;
  /** The fork source's location, where the retained session still is until it is moved. */
  readonly sourceDirectory?: string | undefined;
  readonly fenceWakePredecessor?: () => RetainedWakePredecessor;
}

const BENIGN_REASONS: ReadonlySet<ContinuityReason> = new Set([
  "reasoning-history-unavailable",
  "disabled",
  "not-native-profile",
  "no-retained-state",
  "memory-withdrawn",
  "memory-provenance-unknown",
]);

export function runtimeDatabasePath(runRoot: string): string {
  return join(runRoot, "state", "opencode.db");
}

/** The key a workspace's retained entries are bound to: a digest of its id and its root. */
export function continuationWorkspaceKey(workspaceId: string, workspaceRoot: string): string {
  return codingRuntimeFactDigest([
    "keiko.retained-session.workspace.v1",
    workspaceId,
    workspaceRoot,
  ]);
}

function bindingOf(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  taskId: string,
): RetainedSessionBinding {
  return {
    taskId,
    ...(context.continuationRouteDigest === undefined
      ? {}
      : { continuationRouteDigest: context.continuationRouteDigest }),
    workspaceKey: continuationWorkspaceKey(context.workspaceId, location.workspaceRoot),
    runtimeVersion: context.runtimeVersion,
    maxInputTokens: context.maxInputTokens,
  };
}

function boundaryKind(intent: ContinuityIntent): ForkBoundary["kind"] | undefined {
  return intent.kind === "fork" ? intent.boundary.kind : undefined;
}

function lineOf(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  intent: ContinuityIntent,
): Pick<SessionContinuityRecord, "runId" | "action" | "taskId" | "sourceTaskId" | "boundary"> {
  const boundary = boundaryKind(intent);
  const taskId =
    intent.kind === "resume" ? intent.taskId : context.service.taskOfRun(location.runId);
  return {
    runId: location.runId,
    action: intent.kind,
    ...(taskId === undefined ? {} : { taskId }),
    ...(intent.kind === "fork" ? { sourceTaskId: intent.sourceTaskId } : {}),
    ...(boundary === undefined ? {} : { boundary }),
  };
}

/**
 * Takes the run's declaration and, when the run asked to continue a task, seeds its private runtime
 * database from the task's retained entry. Returns the continuation, or `undefined` when the run
 * proceeds with a fresh session (nothing was asked, or the entry was refused with a recorded reason).
 */
export function seedContinuation(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
): RunContinuation | undefined {
  const continuation = seedOrFallBack(context, location);
  if (continuation === undefined && context.service.outcome(location.runId)?.kind === "blocked")
    throw new ScheduledWakeBlockedError();
  return continuation;
}

/**
 * A scheduled wake posts no prompt and needs its retained session's schedules: one whose session
 * cannot be continued does not start fresh. Its run fails before the runtime launches, and the
 * task's retained entry with its schedules stays for the person to decide (#4698 review).
 */
export class ScheduledWakeBlockedError extends Error {
  public constructor() {
    super("scheduled-wake-blocked");
    this.name = "ScheduledWakeBlockedError";
  }
}

function isScheduledWake(intent: ContinuityIntent | undefined): boolean {
  return intent?.kind === "resume" && intent.scheduled === true;
}

function seedOrFallBack(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
): RunContinuation | undefined {
  const intent = context.service.take(location.runId);
  if (intent === undefined) return undefined;
  // Retention switched off is the configuration's own choice and is named first; a model profile
  // whose reasoning history cannot be replayed comes next, with its own truthful notice (#4698).
  const store = context.service.store;
  if (store === undefined) {
    recordFallBack(context, location, intent, "disabled");
    return undefined;
  }
  if (context.freshReasoningHistory === true) {
    recordFallBack(context, location, intent, "reasoning-history-unavailable");
    return undefined;
  }
  const taskId = intent.kind === "resume" ? intent.taskId : intent.sourceTaskId;
  let checkout: CheckoutResult;
  try {
    checkout = store.checkout(checkoutInput(context, location, intent, taskId));
  } catch (error) {
    // A filesystem or database failure of the copy: the run starts fresh and the line carries it.
    recordFallBack(context, location, intent, "copy-failed", error);
    return undefined;
  }
  if (!checkout.ok) {
    recordFallBack(context, location, intent, checkout.reason);
    return undefined;
  }
  if (!admitSeededCopy(context, location, intent, checkout.memoryProvenance)) return undefined;
  const { sessionId, databaseBytes, messageCount, ageMs, sourceDirectory, fenceWakePredecessor } =
    checkout;
  return {
    intent,
    taskId,
    sessionId,
    databaseBytes,
    messageCount,
    ageMs,
    ...(sourceDirectory === undefined ? {} : { sourceDirectory }),
    ...(fenceWakePredecessor === undefined ? {} : { fenceWakePredecessor }),
  };
}

/**
 * Whether the seeded copy may open: its memory text still holds and its schedules are held. From
 * then on the run's session holds that memory text, so Memory names it as the run's own (#4698
 * review). A refused copy is removed with its recorded reason.
 */
function admitSeededCopy(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  intent: ContinuityIntent,
  provenance: RetainedMemoryProvenance | undefined,
): boolean {
  let memoryProvenance: RetainedMemoryProvenance | undefined;
  try {
    memoryProvenance = continuableMemory(context, location, intent, provenance);
    if (memoryProvenance === undefined) return false;
    holdRetainedSchedules(runtimeDatabasePath(location.runRoot), intent);
  } catch (error) {
    // Both Memory validation and the schedule hold must succeed before the runtime can open the copy.
    rmSync(runtimeDatabasePath(location.runRoot), { force: true });
    recordFallBack(context, location, intent, "copy-failed", error);
    return false;
  }
  // A fork copies its source's whole provenance before the runtime chooses the fork's boundary:
  // the whole source decides whether the copy may open, but the run only possibly holds it.
  context.service
    .memory()
    ?.inherit(
      location.runId,
      context.memoryScopes ?? [],
      memoryProvenance,
      intent.kind === "fork" ? "possible" : "certain",
    );
  return true;
}

/**
 * OpenCode sends a session's earlier tool results and context to the model again, and its history
 * cannot be scrubbed through public surfaces. So a retained session whose memory text no longer
 * holds for this run (forgotten, edited, expired, moved, Memory off or not chosen for this run), or
 * whose memory text Keiko cannot name, is not continued: the copy is removed and the run starts with
 * a fresh session and the task's history context, and the person is told why (#4698 review).
 */
function continuableMemory(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  intent: ContinuityIntent,
  provenance: RetainedMemoryProvenance | undefined,
): RetainedMemoryProvenance | undefined {
  const memory = context.service.memory();
  const refusal = memoryContinuationRefusal(memory, provenance, context.memoryScopes ?? []);
  if (refusal === undefined && provenance !== undefined) return provenance;
  rmSync(runtimeDatabasePath(location.runRoot), { force: true });
  recordFallBack(context, location, intent, refusal ?? "memory-provenance-unknown");
  return undefined;
}

/**
 * Before the runtime opens a retained copy, which fires a due schedule at its boot: the copy carries
 * Keiko's scheduler lease (`opencodeScheduleLease.ts`), and a fork drops its source's schedules.
 */
function holdRetainedSchedules(database: string, intent: ContinuityIntent): void {
  holdSchedulerLease(database);
  if (intent.kind === "fork") removeInheritedSchedules(database);
}

/** What a run asks the store for: its own binding, and for a fork the provisioning source too. */
function checkoutInput(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  intent: ContinuityIntent,
  taskId: string,
): Parameters<RetainedSessionStore["checkout"]>[0] {
  const source = intent.kind === "fork" ? context.forkSource?.() : undefined;
  const purpose = checkoutPurpose(intent);
  return {
    binding: bindingOf(context, location, taskId),
    directory: location.workspaceRoot,
    destinationDatabase: runtimeDatabasePath(location.runRoot),
    refuseMemory: (provenance) =>
      memoryContinuationRefusal(context.service.memory(), provenance, context.memoryScopes ?? []),
    ...(purpose === undefined ? {} : { purpose }),
    ...(source === undefined ? {} : { source }),
  };
}

function checkoutPurpose(
  intent: ContinuityIntent,
): Parameters<RetainedSessionStore["checkout"]>[0]["purpose"] {
  if (intent.kind === "fork") return "fork";
  return isScheduledWake(intent) ? "schedule-wake" : undefined;
}

function recordFallBack(
  context: SessionContinuationContext,
  location: ContinuedRunLocation,
  intent: ContinuityIntent,
  reason: ContinuityReason,
  error?: unknown,
): void {
  const blocked = isScheduledWake(intent);
  context.service.settle(location.runId, { kind: blocked ? "blocked" : "fresh", reason });
  const outcome = blocked && !blockedWakeMayRetry(reason) ? "blocked" : freshOutcome(reason);
  recordSessionContinuity(context.activityLog, {
    ...lineOf(context, location, intent),
    outcome,
    reason,
    ...(error === undefined ? {} : { error }),
  });
}

/** A benign reason falls back fresh; a failed copy failed; anything else was refused. */
function freshOutcome(reason: ContinuityReason): "failed" | "fresh" | "refused" {
  if (BENIGN_REASONS.has(reason)) return "fresh";
  return reason === "copy-failed" ? "failed" : "refused";
}

/** The part of the runtime client the session binding uses. */
export type ContinuationClient = Pick<
  OpenCodeV2HttpClient,
  | "sessions"
  | "messages"
  | "forkSession"
  | "removeSession"
  | "switchAgent"
  | "createSession"
  | "moveSession"
>;

export type ContinuedSession =
  | { readonly ok: true; readonly sessionId: string; readonly baselineIds: ReadonlySet<string> }
  | { readonly ok: false; readonly reason: ContinuityReason; readonly error?: unknown };

class ContinuationRefused extends Error {
  public constructor(
    public readonly reason: ContinuityReason,
    options?: ErrorOptions,
  ) {
    super("opencode-session-continuation-refused", options);
    this.name = "ContinuationRefused";
  }
}

/**
 * Binds the started runtime to the session the run continues. A resume uses the retained session as
 * it is; a fork copies it (to just before a user turn, or through its end) into a new session and
 * removes the source, and with it the subagent sessions under it, from this run's private database,
 * so the run holds exactly one session and the retained entry of the source task is untouched. Either way the session must be the retained one in
 * the run's own workspace; anything else is a refusal. A session retained at the fork source's
 * location is first moved to the run's own workspace by the runtime itself (`session.move`).
 */
export async function bindContinuedSession(
  client: ContinuationClient,
  continuation: RunContinuation,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<ContinuedSession> {
  try {
    const retained = await relocatedSession(client, continuation, directory, signal);
    const sessionId =
      continuation.intent.kind === "fork"
        ? await forkAndReplace(client, continuation.intent.boundary, retained, directory, signal)
        : retained.id;
    const baselineIds = await messageIds(client, sessionId, signal);
    await resetAgent(client, sessionId, retained.agent, continuation.intent.kind, signal);
    return { ok: true, sessionId, baselineIds };
  } catch (error) {
    if (error instanceof ContinuationRefused) {
      return { ok: false, reason: error.reason, error: error.cause ?? error };
    }
    // Anything else is not a refusal: it propagates to the composition, which records it.
    throw error;
  }
}

interface RetainedSessionView {
  readonly id: string;
  readonly agent: unknown;
}

type ListedSession = Readonly<Record<string, unknown>>;

function listedParent(session: ListedSession): unknown {
  return session.parentID ?? undefined;
}

/** True when the listed session's parent chain reaches `rootId` within the session tree's bound. */
function descendsFrom(
  sessions: readonly ListedSession[],
  session: ListedSession,
  rootId: string,
): boolean {
  const byId = new Map(sessions.map((entry) => [entry.id, entry] as const));
  let current: ListedSession | undefined = session;
  for (
    let depth = 0;
    depth < NATIVE_SESSION_ANCESTRY_MAX_DEPTH && current !== undefined;
    depth += 1
  ) {
    const parent = listedParent(current);
    if (typeof parent !== "string" || parent === current.id) return false;
    if (parent === rootId) return true;
    current = byId.get(parent);
  }
  return false;
}

/**
 * The run's session and where the runtime says it is. It is the one root session the runtime
 * lists; every other session is a subagent session whose parent chain reaches it, as the retained
 * database's audit proved (#4546). Anything else is a refusal.
 */
async function locatedSession(
  client: ContinuationClient,
  expectedId: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly view: RetainedSessionView; readonly directory: unknown }> {
  const sessions = await client.sessions(signal);
  const roots = sessions.filter((entry) => listedParent(entry) === undefined);
  const session = roots[0];
  if (
    new Set(sessions.map((entry) => entry.id)).size !== sessions.length ||
    roots.length !== 1 ||
    session?.id !== expectedId ||
    !sessions.every((entry) => entry === session || descendsFrom(sessions, entry, expectedId))
  ) {
    throw new ContinuationRefused("session-mismatch");
  }
  const location = session.location;
  return {
    view: { id: expectedId, agent: session.agent },
    directory:
      typeof location === "object" && location !== null && "directory" in location
        ? location.directory
        : undefined,
  };
}

async function runSessionAt(
  client: ContinuationClient,
  expectedId: string,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<RetainedSessionView> {
  const located = await locatedSession(client, expectedId, signal);
  if (located.directory !== directory) throw new ContinuationRefused("session-mismatch");
  return located.view;
}

export const SESSION_MOVE_ARRIVAL_TIMEOUT_MS = 10_000;
const SESSION_MOVE_ARRIVAL_POLL_MS = 50;

/**
 * The runtime answers `session.move` before the session has arrived: its first move into a root also
 * registers that worktree. So only a session still at its source is waited for, and only up to the
 * bound; one that turns up anywhere else is refused at once (#4068).
 */
async function arrivedSession(
  client: ContinuationClient,
  expectedId: string,
  source: string,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<RetainedSessionView> {
  const deadline = Date.now() + SESSION_MOVE_ARRIVAL_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const located = await locatedSession(client, expectedId, signal); // NOSONAR typescript:S9382 -- a readiness poll: each read decides whether another is needed
    if (located.directory === directory) return located.view;
    if (located.directory !== source || Date.now() >= deadline) {
      throw new ContinuationRefused("session-mismatch");
    }
    await new Promise((resolve) => setTimeout(resolve, SESSION_MOVE_ARRIVAL_POLL_MS)); // NOSONAR typescript:S9382 -- the poll interval between dependent reads
  }
}

/**
 * The retained session in the run's own workspace (#3903 AC4, #3902 AC3). One retained at the fork
 * source's location is moved by the runtime's own `session.move` into this run's root, the only
 * root its sandbox and authority bind, and must then be there; it is never used where it was.
 */
async function relocatedSession(
  client: ContinuationClient,
  continuation: RunContinuation,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<RetainedSessionView> {
  const source = continuation.sourceDirectory;
  if (source === undefined) return runSessionAt(client, continuation.sessionId, directory, signal);
  await runSessionAt(client, continuation.sessionId, source, signal);
  try {
    await client.moveSession(continuation.sessionId, directory, signal);
  } catch (error) {
    throw new ContinuationRefused("move-failed", { cause: error });
  }
  return arrivedSession(client, continuation.sessionId, source, directory, signal);
}

/** Only the complete reader's two size limits justify refusing the retained history. */
async function continuationMessages(
  client: ContinuationClient,
  sessionId: string,
  signal: AbortSignal | undefined,
): ReturnType<ContinuationClient["messages"]> {
  try {
    return await client.messages(sessionId, signal);
  } catch (error) {
    if (
      error instanceof Error &&
      error !== signal?.reason &&
      (error.message === "opencode-v2-history-oversized" ||
        error.message === "opencode-v2-response-oversized")
    ) {
      throw new ContinuationRefused("history-oversized", { cause: error });
    }
    throw error;
  }
}

async function messageIds(
  client: ContinuationClient,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<ReadonlySet<string>> {
  const messages = await continuationMessages(client, sessionId, signal);
  return new Set(
    messages.flatMap((message) => (typeof message.id === "string" ? [message.id] : [])),
  );
}

/**
 * A resumed run starts under the launch profile's default agent, as a fresh one does: the agent the
 * previous run ended under is not carried over (a read-only `plan` run must not silently turn the
 * next task into one, and an editing agent must not turn up where `plan` was asked for).
 */
async function resetAgent(
  client: ContinuationClient,
  sessionId: string,
  agent: unknown,
  kind: ContinuityIntent["kind"],
  signal: AbortSignal | undefined,
): Promise<void> {
  if (kind === "fork" || agent === undefined || agent === null || agent === "build") return;
  try {
    await client.switchAgent(sessionId, "build", signal);
  } catch (error) {
    throw new ContinuationRefused("agent-reset-failed", { cause: error });
  }
}

async function forkAndReplace(
  client: ContinuationClient,
  boundary: ForkBoundary,
  source: RetainedSessionView,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const before = await forkPoint(client, source.id, boundary, signal);
  let forked: Awaited<ReturnType<ContinuationClient["forkSession"]>>;
  try {
    forked = await client.forkSession(source.id, before, signal);
  } catch (error) {
    throw new ContinuationRefused("fork-failed", { cause: error });
  }
  const expected = before === undefined ? "through" : "before";
  if (
    forked.sourceSessionId !== source.id ||
    forked.directory !== directory ||
    forked.boundary.type !== expected ||
    (before !== undefined && forked.boundary.messageId !== before)
  ) {
    throw new ContinuationRefused("fork-failed");
  }
  try {
    await client.removeSession(source.id, signal);
  } catch (error) {
    throw new ContinuationRefused("fork-failed", { cause: error });
  }
  await runSessionAt(client, forked.id, directory, signal);
  return forked.id;
}

/**
 * The runtime message a turn boundary names. Coding History and the runtime's own history count the
 * same user turns; the runtime's readiness handshake is not one of them. A disagreement in the number
 * of turns means the two cannot be aligned, and no boundary is guessed.
 */
async function forkPoint(
  client: ContinuationClient,
  sessionId: string,
  boundary: ForkBoundary,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (boundary.kind === "end") return undefined;
  const messages = await continuationMessages(client, sessionId, signal);
  // Coding History counts scheduled intents too. They occupy a position, but the operator
  // can only choose a real user prompt as the boundary of a fork.
  const turns = messages.filter(isHistoryTurn);
  const before = turns[boundary.ordinal];
  if (
    turns.length !== boundary.userTurnCount ||
    before?.type !== "user" ||
    typeof before.id !== "string"
  ) {
    throw new ContinuationRefused("fork-boundary-unresolved");
  }
  return before.id;
}

function isHistoryTurn(message: Readonly<Record<string, unknown>>): boolean {
  const prompt = openCodePromptKind(message);
  if (prompt === undefined) return false;
  if (prompt === "invalid" || typeof message.id !== "string" || typeof message.text !== "string")
    throw new ContinuationRefused("fork-boundary-unresolved");
  return prompt === "automation" || message.text.trim() !== OPENCODE_RUNTIME_READINESS_PROMPT;
}

/** Removes the messages a continued session already held: they belong to earlier runs. */
export function withoutBaseline<Message extends { readonly id?: unknown }>(
  messages: readonly Message[],
  baselineIds: ReadonlySet<string> | undefined,
): readonly Message[] {
  if (baselineIds === undefined || baselineIds.size === 0) return messages;
  return messages.filter(
    (message) => typeof message.id !== "string" || !baselineIds.has(message.id),
  );
}

/** What the composition knows about a run when it is disposed. */
export interface SettledContinuedRun {
  readonly runId: string;
  readonly runRoot: string;
  readonly workspaceRoot: string;
  readonly sessionId: string | undefined;
  readonly continuationIntent?: ContinuityIntent | undefined;
  readonly scheduledWakeHandoff?: ScheduledWakeHandoff | undefined;
  /** The run's effective mode when it settled: the consent its new schedules are recorded with. */
  readonly mode?: string | undefined;
}

type SessionRetentionLogContext = Pick<SessionContinuityRecord, "runId" | "action" | "taskId">;

/**
 * After the runtime is reaped, submits a terminal run's database to the existing strict audit.
 * Failed and cancelled turns may retain safe native history, without retaining authority or
 * pending effects. The previous entry stays until a continuation has successfully started.
 * A scheduled wake keeps its predecessor fenced through disposal. Only a verified successor in
 * the retained store supersedes that copy.
 * Unsettled runs never retain. Never throws: a failure is one `failed` line with its cause.
 */
export function retainSettledRun(
  context: SessionContinuationContext,
  run: SettledContinuedRun,
  terminalStatus: string | undefined,
): void {
  const store = context.service.store;
  const taskId = context.service.taskOfRun(run.runId);
  const line = {
    runId: run.runId,
    action: "retain" as const,
    ...(taskId === undefined ? {} : { taskId }),
  };
  const outcome = context.service.outcome(run.runId);
  const reason = retainSkipReason(store, run, taskId, terminalStatus, outcome);
  if (reason === undefined && store !== undefined && taskId !== undefined) {
    attemptRetain(context, store, run, taskId, line);
    return;
  }
  // An unstarted continuation only touched a private copy. A wake that reached handoff
  // already moved the predecessor aside and must leave any later entry alone.
  if (store !== undefined && taskId !== undefined && !preservePriorEntry(run, reason, outcome))
    removeEntry(context, store, taskId, line);
  recordSessionContinuity(context.activityLog, {
    ...line,
    outcome: reason === "wake-handoff-uncertain" ? "refused" : "skipped",
    reason: reason ?? "no-task",
  });
}

function preservePriorEntry(
  run: SettledContinuedRun,
  reason: ContinuityReason | undefined,
  outcome: ContinuityOutcome | undefined,
): boolean {
  return (
    reason === "wake-blocked" ||
    run.scheduledWakeHandoff !== undefined ||
    (run.sessionId === undefined &&
      (run.continuationIntent !== undefined || outcome?.kind === "fresh"))
  );
}

/**
 * The memory text the retained session may hold, as Memory names it for the run: what its seeded
 * database held and what the run received since. Without a memory vault no memory text can have
 * reached the run.
 */
function retainedMemoryProvenance(
  context: SessionContinuationContext,
  run: SettledContinuedRun,
): RetainedMemoryProvenance {
  return context.service.memory()?.provenanceOf(run.runId) ?? NO_MEMORY_PROVENANCE;
}

/** Removes a task's entry; a removal that fails is one `failed` line, never a failed disposal. */
function removeEntry(
  context: SessionContinuationContext,
  store: NonNullable<CodingSessionContinuity["store"]>,
  taskId: string,
  line: SessionRetentionLogContext,
): void {
  try {
    store.remove(taskId, { preserveFencedWake: true });
  } catch (error) {
    recordSessionContinuity(context.activityLog, {
      ...line,
      outcome: "failed",
      reason: "copy-failed",
      error,
    });
  }
}

/** An unstarted wake kept the original. An uncertain wake must leave the predecessor fenced. */
function retainSkipReason(
  store: CodingSessionContinuity["store"],
  run: SettledContinuedRun,
  taskId: string | undefined,
  terminalStatus: string | undefined,
  outcome: ContinuityOutcome | undefined,
): ContinuityReason | undefined {
  if (run.scheduledWakeHandoff?.disposition === "uncertain") return "wake-handoff-uncertain";
  if (
    outcome?.kind === "blocked" ||
    (isScheduledWake(run.continuationIntent) && run.scheduledWakeHandoff === undefined)
  ) {
    return "wake-blocked";
  }
  return skipReason(store, run, taskId, terminalStatus);
}

function skipReason(
  store: CodingSessionContinuity["store"],
  run: SettledContinuedRun,
  taskId: string | undefined,
  terminalStatus: string | undefined,
): ContinuityReason | undefined {
  if (store === undefined) return "disabled";
  if (
    terminalStatus !== "succeeded" &&
    terminalStatus !== "failed" &&
    terminalStatus !== "cancelled"
  ) {
    return "not-succeeded";
  }
  if (run.sessionId === undefined) return "no-session";
  return taskId === undefined ? "no-task" : undefined;
}

/** What a settled run hands the store: its binding, its database and the memory text it holds. */
function retainInput(
  context: SessionContinuationContext,
  run: SettledContinuedRun,
  taskId: string,
): Parameters<NonNullable<CodingSessionContinuity["store"]>["retain"]>[0] {
  const handoff = run.scheduledWakeHandoff;
  const wakePredecessor = handoff?.disposition === "released" ? handoff.predecessor : undefined;
  return {
    binding: bindingOf(
      context,
      { runId: run.runId, runRoot: run.runRoot, workspaceRoot: run.workspaceRoot },
      taskId,
    ),
    sessionId: run.sessionId ?? "",
    directory: run.workspaceRoot,
    sourceDatabase: runtimeDatabasePath(run.runRoot),
    retainedByRunId: run.runId,
    ...(wakePredecessor === undefined ? {} : { wakePredecessor }),
    ...(isCodingWorkbenchMode(run.mode) ? { scheduleConsentMode: run.mode } : {}),
    memoryProvenance: retainedMemoryProvenance(context, run),
  };
}

function attemptRetain(
  context: SessionContinuationContext,
  store: NonNullable<CodingSessionContinuity["store"]>,
  run: SettledContinuedRun,
  taskId: string,
  line: SessionRetentionLogContext,
): void {
  const mayRemove = run.scheduledWakeHandoff === undefined;
  try {
    const result = store.retain(retainInput(context, run, taskId));
    if (result.ok) {
      recordSessionContinuity(context.activityLog, {
        ...line,
        outcome: "retained",
        databaseBytes: result.databaseBytes,
        messageCount: result.messageCount,
        subagentSessionCount: result.subagentSessionCount,
        entryCount: result.entryCount,
        prunedCount: result.prunedCount,
        blockedCount: result.blockedCount,
      });
      return;
    }
    if (mayRemove) removeEntry(context, store, taskId, line);
    recordSessionContinuity(context.activityLog, {
      ...line,
      outcome: "refused",
      reason: result.reason,
      ...(result.check === undefined ? {} : { auditCheck: result.check }),
    });
  } catch (error) {
    // A wake's fenced predecessor remains until verified replacement or normal store pruning.
    if (mayRemove) removeEntry(context, store, taskId, line);
    recordSessionContinuity(context.activityLog, {
      ...line,
      outcome: "failed",
      reason: "copy-failed",
      error,
    });
  }
}
