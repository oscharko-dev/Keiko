import { resolve } from "node:path";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { OpenCodeNativeSessionRelation } from "./opencodeNativePolicy.js";
import type { OpenCodeReconciliationEvent } from "./opencodeReconciler.js";
import type { OpenCodeV2HistoryProjection, OpenCodeV2HistoryWindow } from "./opencodeV2History.js";
import type { OpenCodeV2HttpClient } from "./opencodeV2HttpClient.js";

/**
 * The run's native session tree (#3897 review, PR #4064): the one session the Workbench created and
 * the child sessions (subagents) the original runtime opened under it. The runtime hosts them all in
 * one process, so what the run owns is decided here, once: a session is the run's own when it is the
 * primary session or its `parentID` chain reaches the primary within a bounded depth, every session on
 * the chain located in the run's workspace. The proof is read from the runtime's own session list and
 * cached; a session that is not proven is never the run's, so an unrelated session can neither ask
 * the human a question nor keep a run alive.
 */
export const NATIVE_CHILD_SESSION_MAX = 64;
export const NATIVE_SESSION_ANCESTRY_MAX_DEPTH = 8;
/** How many directories inside the workspace a run's sessions may move to (#3903 AC4). */
export const NATIVE_SESSION_LOCATION_MAX = 8;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;
// A fan-out settles on the second inactive read: the runtime ends a child and starts the parent's
// notification turn in one step, and a single read can fall between the two.
const INACTIVE_READS_TO_SETTLE = 2;

// The run's native session tree (a primary session and the subagent sessions under it). A line is
// written when the tree's state changes, never per poll: `held` is the moment the run's primary went
// idle while an owned child session or a background shell job of the run was still active, so the
// run was kept alive; `released` the moment that stopped being true (the child or job ended, or its
// notification started the primary again); `interrupted` a stop or turn replacement that sent
// interrupts to owned children or stopped the run's background jobs; `unsettled` (a warning) such an
// interrupt whose time ran out while the tree was not yet proven inactive.
const NATIVE_SESSION_TREE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-session-tree.observed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeNativeSessionTree.recordNativeSessionTree",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["held", "interrupted", "released", "unsettled"],
    },
    // Whether the run's primary session was running; absent on `interrupted`, which concerns the
    // children it interrupted, and on `unsettled` when no read of the tree completed.
    primaryActive: { type: "boolean", dataClass: "closed-enum", required: false },
    // The owned children active when the line was written; for `interrupted`, the ones interrupted;
    // for `unsettled`, the ones active at the last completed read.
    activeChildCount: { type: "integer", dataClass: "count", required: true },
    ownedChildCount: { type: "integer", dataClass: "count", required: true },
    // #3901 AC3: the run's background shell jobs running when the line was written; for
    // `interrupted`, the ones stopped. Absent when there were none.
    activeShellCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-session-continuity"],
  proofIds: ["coding-runtime.native-session-tree.observed.emitted-line"],
  releaseImpact: "patch",
});

type SessionRecord = Readonly<Record<string, unknown>>;

/** The part of the HTTP client the tree reads and drives. */
export type NativeSessionTreeClient = Pick<
  OpenCodeV2HttpClient,
  "active" | "interrupt" | "sessions" | "shells" | "removeShell"
>;

/** The run's identity in the tree; `children` is the run's admission cache, shared by reference. */
export interface NativeSessionTreeRun {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly children: Set<string>;
  /**
   * The directories inside the workspace that the run's sessions moved to through Code Mode's
   * admitted `session_move` (#3903 AC4), the run's record shared by reference. The workspace root
   * is always a location of the tree; without this set no move is admitted.
   */
  readonly locations?: Set<string> | undefined;
}

/** A background shell job of the run and the directory the runtime lists it under. */
export interface NativeShellJob {
  readonly id: string;
  readonly directory: string;
}

/**
 * What is running now: the primary, the owned children among the active sessions, and the run's
 * background shell jobs (#3901 AC3), which outlive the turn that started them.
 */
export interface NativeTreeActivity {
  readonly primaryActive: boolean;
  readonly activeChildren: readonly string[];
  readonly activeShells: readonly NativeShellJob[];
  readonly ownedChildCount: number;
}

/** True when `sessionID`'s parent chain reaches `primaryId` inside the workspace (pure, bounded). */
export function nativeSessionDescendsFromRun(
  sessions: readonly SessionRecord[],
  sessionID: string,
  primaryId: string,
  workspaceRoot: string,
  moved?: ReadonlySet<string>,
): boolean {
  const byId = new Map(sessions.map((session) => [session.id, session] as const));
  let current = sessionID;
  for (let depth = 0; depth < NATIVE_SESSION_ANCESTRY_MAX_DEPTH; depth += 1) {
    const session = byId.get(current);
    if (session === undefined || !nativeSessionLocated(session, workspaceRoot, moved)) return false;
    const parent = session.parentID;
    if (typeof parent !== "string" || parent.length === 0 || parent === current) return false;
    if (parent === primaryId) return true;
    current = parent;
  }
  return false;
}

// At the workspace root, or at a directory a session of the run was admitted to move to.
function nativeSessionLocated(
  session: SessionRecord,
  workspaceRoot: string,
  moved: ReadonlySet<string> | undefined,
): boolean {
  const location = session.location;
  const directory =
    typeof location === "object" && location !== null
      ? (location as Readonly<Record<string, unknown>>).directory
      : undefined;
  if (typeof directory !== "string") return false;
  const located = resolve(directory);
  return located === resolve(workspaceRoot) || moved?.has(located) === true;
}

/**
 * Records the directory an admitted own-session move names, before the move happens, so the tree
 * follows the session: the children it opens and the jobs it starts there stay the run's. False when
 * the tree has no record of moves or already holds its bound of directories and this one is new;
 * the move is then refused rather than lost track of.
 */
export function admitNativeSessionLocation(run: NativeSessionTreeRun, directory: string): boolean {
  const location = resolve(directory);
  if (location === resolve(run.workspaceRoot) || run.locations?.has(location) === true) return true;
  if (run.locations === undefined || run.locations.size >= NATIVE_SESSION_LOCATION_MAX)
    return false;
  run.locations.add(location);
  return true;
}

/** The directories the runtime lists the run's jobs under: the workspace root, then every move. */
function treeLocations(run: NativeSessionTreeRun): readonly string[] {
  return [run.workspaceRoot, ...(run.locations ?? [])];
}

/**
 * The candidates the run owns. A child proven once stays admitted (a session never changes its
 * parent); the session list is read at most once per call and only for candidates not yet proven.
 * The admission cache holds at most `NATIVE_CHILD_SESSION_MAX` children; a descendant proven when it
 * is full is still the run's, it is just proven again on its next appearance (#3897 review: a full
 * cache that skipped the proof let a 65th active child look like no activity, so the tree read as
 * terminal while it ran). A failed read throws: the caller decides what an unproven session means,
 * because refusing an ask and keeping a run alive are different questions.
 */
export async function admitNativeChildren(
  client: Pick<NativeSessionTreeClient, "sessions">,
  run: NativeSessionTreeRun,
  candidates: readonly string[],
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  const owned: string[] = [];
  const unproven = candidates.some(
    (candidate) => candidate !== run.sessionId && !run.children.has(candidate),
  );
  const sessions = unproven ? await client.sessions(signal) : [];
  for (const candidate of candidates) {
    if (candidate === run.sessionId) continue;
    if (run.children.has(candidate)) {
      owned.push(candidate);
      continue;
    }
    if (
      !nativeSessionDescendsFromRun(
        sessions,
        candidate,
        run.sessionId,
        run.workspaceRoot,
        run.locations,
      )
    )
      continue;
    if (run.children.size < NATIVE_CHILD_SESSION_MAX) run.children.add(candidate);
    owned.push(candidate);
  }
  return owned;
}

/** The relation of one session to the run, or `undefined` when it is not the run's. */
export async function classifyNativeSession(
  client: Pick<NativeSessionTreeClient, "sessions">,
  run: NativeSessionTreeRun,
  sessionID: string,
  signal: AbortSignal | undefined,
): Promise<OpenCodeNativeSessionRelation | undefined> {
  if (sessionID === run.sessionId) return "primary";
  return (await admitNativeChildren(client, run, [sessionID], signal)).length === 1
    ? "child"
    : undefined;
}

/**
 * The sessions the runtime reports active, split into the run's primary and its owned children, and
 * the run's background shell jobs. An active session that is not the run's is ignored: it cannot
 * extend the run. A job's session is proven by the same ancestry proof as an active one, read once
 * for both: the admission cache only spares that read, it never decides ownership, so a job of a
 * descendant the full cache does not hold stays the run's after its session went idle (#4698). A
 * failed read throws.
 */
export async function nativeTreeActivity(
  client: Pick<NativeSessionTreeClient, "active" | "sessions" | "shells">,
  run: NativeSessionTreeRun,
  signal: AbortSignal | undefined,
): Promise<NativeTreeActivity> {
  const active = await client.active(signal);
  const listed = await listTreeShells(client, run, signal);
  const others = Object.keys(active).filter((id) => id !== run.sessionId && SESSION_ID.test(id));
  const jobSessions = listed.flatMap(({ shells }) =>
    shells.flatMap((shell) => (shell.sessionId === undefined ? [] : [shell.sessionId])),
  );
  const owned = new Set(
    await admitNativeChildren(client, run, [...new Set([...others, ...jobSessions])], signal),
  );
  return {
    primaryActive: Object.hasOwn(active, run.sessionId),
    activeChildren: others.filter((id) => owned.has(id)),
    activeShells: ownedTreeShells(run, listed, owned),
    ownedChildCount: run.children.size,
  };
}

type ListedTreeShells = readonly {
  readonly directory: string;
  readonly shells: Awaited<ReturnType<NativeSessionTreeClient["shells"]>>;
}[];

// The jobs listed in every directory the run's sessions are located at.
function listTreeShells(
  client: Pick<NativeSessionTreeClient, "shells">,
  run: NativeSessionTreeRun,
  signal: AbortSignal | undefined,
): Promise<ListedTreeShells> {
  return Promise.all(
    treeLocations(run).map(async (directory) => ({
      directory,
      shells: await client.shells(directory, signal),
    })),
  );
}

// The run's jobs, each once. The run's runtime hosts this run alone; a job a session of another tree
// started is not the run's, and a job the runtime names no session for is held as the run's.
function ownedTreeShells(
  run: NativeSessionTreeRun,
  listed: ListedTreeShells,
  owned: ReadonlySet<string>,
): readonly NativeShellJob[] {
  const jobs = new Map<string, NativeShellJob>();
  for (const { directory, shells } of listed) {
    for (const shell of shells) {
      const session = shell.sessionId;
      const mine = session === undefined || session === run.sessionId || owned.has(session);
      if (mine && !jobs.has(shell.id)) jobs.set(shell.id, { id: shell.id, directory });
    }
  }
  return [...jobs.values()];
}

/** A run's tree is terminal only when its primary, every owned child and every job are inactive. */
export function nativeTreeInactive(activity: NativeTreeActivity): boolean {
  return (
    !activity.primaryActive &&
    activity.activeChildren.length === 0 &&
    activity.activeShells.length === 0
  );
}

export interface NativeTreeInterruptOutcome {
  /** The owned children an interrupt was sent to (each counted once, however often it was sent). */
  readonly interruptedChildren: number;
  /** The run's background shell jobs stopped (#3901 AC3). */
  readonly stoppedShells: number;
  /** Whether the whole tree was inactive before the signal ended. */
  readonly settled: boolean;
}

export interface NativeTreeInterruptOptions {
  readonly signal: AbortSignal;
  /** Waits between two reads and resolves `false` once `signal` ended. */
  readonly pause: (signal: AbortSignal) => Promise<boolean>;
  readonly runId: string;
  readonly activityLog: ServerLogSink | undefined;
}

/**
 * How long a Stop waits for the interrupted turn to settle before it ends the process anyway. The
 * run's authority is already revoked by then, so the wait only decides whether the task keeps its
 * native history.
 */
export const OPENCODE_STOP_QUIESCE_TIMEOUT_MS = 3_000;

/**
 * Stops the run's turn across its whole tree. The primary is interrupted first, as it always was;
 * then every owned child that is still active is interrupted, and so is the primary again when it
 * came back after being idle: the runtime tells a parent that a child it launched in the background
 * ended, and the parent then runs a turn of its own to read that, so interrupting only the sessions
 * that were active at the first read would leave that turn running. The loop ends when nothing of
 * the run is active on two consecutive reads (`settled`) or `signal` ends, also in the middle of a
 * request; any other failed request throws. One line records the children interrupted, and one a tree
 * that did not settle in time.
 */
export async function interruptNativeTree(
  client: NativeSessionTreeClient,
  run: NativeSessionTreeRun,
  options: NativeTreeInterruptOptions,
): Promise<NativeTreeInterruptOutcome> {
  const fanOut: FanOutState = {
    interrupted: new Set(),
    stopped: new Set(),
    primaryIdleSeen: false,
    inactiveReads: 0,
    lastActivity: undefined,
  };
  const settled = await settleTree(client, run, options, fanOut);
  if (fanOut.interrupted.size > 0 || fanOut.stopped.size > 0)
    recordNativeSessionTree(options.activityLog, options.runId, "interrupted", {
      activeChildCount: fanOut.interrupted.size,
      ownedChildCount: run.children.size,
      activeShellCount: fanOut.stopped.size,
    });
  if (!settled) recordUnsettledTree(options, run, fanOut.lastActivity);
  return {
    interruptedChildren: fanOut.interrupted.size,
    stoppedShells: fanOut.stopped.size,
    settled,
  };
}

interface FanOutState {
  readonly interrupted: Set<string>;
  /** The run's background shell jobs already stopped. */
  readonly stopped: Set<string>;
  // The primary is interrupted again only when it came back after being seen idle, which is the
  // notification turn of a child the loop just ended; an execution still running from the first
  // interrupt is not asked twice.
  primaryIdleSeen: boolean;
  inactiveReads: number;
  /** The last completed read, for the line of a tree that did not settle. */
  lastActivity: NativeTreeActivity | undefined;
}

// The interrupts and reads of `interruptNativeTree`; false when the signal ended first.
async function settleTree(
  client: NativeSessionTreeClient,
  run: NativeSessionTreeRun,
  { signal, pause }: NativeTreeInterruptOptions,
  fanOut: FanOutState,
): Promise<boolean> {
  try {
    await client.interrupt(run.sessionId, signal);
    while (!signal.aborted) {
      if (await fanOutStep(client, run, signal, fanOut)) return true;
      if (!(await pause(signal))) break;
    }
  } catch (error) {
    // The end of the wait cuts the request in flight: that is an unsettled tree, not a failure. An
    // answer that failed on its own stays one, also when the wait ended meanwhile.
    if (!signal.aborted || error !== signal.reason) throw error;
  }
  return false;
}

function recordUnsettledTree(
  options: NativeTreeInterruptOptions,
  run: NativeSessionTreeRun,
  last: NativeTreeActivity | undefined,
): void {
  recordNativeSessionTree(options.activityLog, options.runId, "unsettled", {
    ...(last === undefined ? {} : { primaryActive: last.primaryActive }),
    activeChildCount: last?.activeChildren.length ?? 0,
    ownedChildCount: run.children.size,
    activeShellCount: last?.activeShells.length,
  });
}

// One read of what is active and the interrupts it calls for; true once the tree stayed inactive.
async function fanOutStep(
  client: NativeSessionTreeClient,
  run: NativeSessionTreeRun,
  signal: AbortSignal,
  fanOut: FanOutState,
): Promise<boolean> {
  const activity = await nativeTreeActivity(client, run, signal);
  fanOut.lastActivity = activity;
  if (!activity.primaryActive) fanOut.primaryIdleSeen = true;
  if (nativeTreeInactive(activity)) {
    fanOut.inactiveReads += 1;
    return fanOut.inactiveReads >= INACTIVE_READS_TO_SETTLE;
  }
  fanOut.inactiveReads = 0;
  // The children are independent sessions: their interrupts go out together, in order.
  const pending = activity.activeChildren.filter((id) => !fanOut.interrupted.has(id));
  await Promise.all(pending.map((child) => client.interrupt(child, signal)));
  for (const child of pending) fanOut.interrupted.add(child);
  // A background job outlives an interrupt of its session; stopping the turn stops it too.
  const jobs = activity.activeShells.filter((job) => !fanOut.stopped.has(job.id));
  await Promise.all(jobs.map((job) => client.removeShell(job.id, job.directory, signal)));
  for (const job of jobs) fanOut.stopped.add(job.id);
  if (activity.primaryActive && fanOut.primaryIdleSeen) {
    await client.interrupt(run.sessionId, signal);
    fanOut.primaryIdleSeen = false;
  }
  return false;
}

export interface NativeTreeStatusDeps {
  readonly runId: string;
  readonly client: Pick<NativeSessionTreeClient, "active" | "sessions" | "shells">;
  /** The run's tree, for the primary session the adapter asks about. */
  readonly tree: (sessionId: string) => NativeSessionTreeRun;
  readonly activityLog: ServerLogSink | undefined;
  /**
   * Told how many owned subagent sessions work while the run's primary session is idle, whenever
   * that count changes (never per poll; zero once they end or the primary runs again).
   */
  readonly onActiveSubagents?: ((count: number) => void) | undefined;
}

/**
 * The run's liveness as the adapter polls it: `activity` while the primary session runs, `held` when
 * it is idle but a session the run owns or a background shell job of the run still runs, and
 * `terminal` only when nothing of the run runs. A background subagent or job keeps working after its
 * parent went idle, so the parent's idleness alone is not the end of the run (#3901 AC3); a session
 * that is not the run's never keeps it alive. A line is written when the run starts being held for an owned child and when it
 * stops (never per poll). A failed read throws: an unproven state is not a terminal one.
 */
export function createNativeTreeStatusPort(
  deps: NativeTreeStatusDeps,
): (sessionId: string, signal: AbortSignal) => Promise<"activity" | "held" | "terminal"> {
  let holding = false;
  let reportedSubagents = 0;
  return async (sessionId, signal) => {
    const activity = await nativeTreeActivity(deps.client, deps.tree(sessionId), signal);
    const subagents = activity.primaryActive ? 0 : activity.activeChildren.length;
    if (subagents !== reportedSubagents) {
      reportedSubagents = subagents;
      deps.onActiveSubagents?.(subagents);
    }
    const held = !activity.primaryActive && !nativeTreeInactive(activity);
    if (held !== holding) {
      holding = held;
      recordNativeSessionTree(deps.activityLog, deps.runId, held ? "held" : "released", {
        primaryActive: activity.primaryActive,
        activeChildCount: activity.activeChildren.length,
        ownedChildCount: activity.ownedChildCount,
        activeShellCount: activity.activeShells.length,
      });
    }
    if (activity.primaryActive) return "activity";
    return held ? "held" : "terminal";
  };
}

interface NativeSessionTreeFacts {
  readonly primaryActive?: boolean;
  readonly activeChildCount: number;
  readonly ownedChildCount: number;
  readonly activeShellCount?: number | undefined;
}

function recordNativeSessionTree(
  activityLog: ServerLogSink | undefined,
  runId: string,
  phase: "held" | "interrupted" | "released" | "unsettled",
  facts: NativeSessionTreeFacts,
): void {
  activityLog?.write(
    activityLogEvent(
      NATIVE_SESSION_TREE_OPERATION,
      {
        correlationId: runId,
        ...(phase === "unsettled" ? { level: "warn", errorKind: "timeout" } : {}),
      },
      {
        phase,
        ...(facts.primaryActive === undefined ? {} : { primaryActive: facts.primaryActive }),
        activeChildCount: facts.activeChildCount,
        ownedChildCount: facts.ownedChildCount,
        ...(facts.activeShellCount === undefined || facts.activeShellCount === 0
          ? {}
          : { activeShellCount: facts.activeShellCount }),
      },
    ),
  );
}

/**
 * The children a parent still owes a report for that will never send one (#4546): each no longer
 * runs, and its newest message is an assistant step that ended in an error, so its round ended
 * without the idle message after which the runtime reports (2.4.1 ends a child's round this way,
 * with `finish: "error"`, when the human dismisses its question). A child that runs, that has no
 * message yet, whose newest message is an idle message (its report follows), or whose newest step
 * ended normally (the runtime may stop listing it a moment before it appends that idle message) is
 * not silent. Read only once the parent's newest message is an idle message, so a working parent
 * costs nothing; a failed read throws, as an unproven state is not a silent one.
 */
export async function silentNativeChildren(
  client: Pick<OpenCodeV2HttpClient, "active" | "recentMessages">,
  owed: ReadonlySet<string>,
  parentMessages: readonly Readonly<Record<string, unknown>>[],
  signal: AbortSignal | undefined,
): Promise<ReadonlySet<string>> {
  if (owed.size === 0 || parentMessages.at(-1)?.type !== "idle") return new Set();
  const active = await client.active(signal);
  const ended = [...owed].filter((child) => !Object.hasOwn(active, child));
  const reads = await Promise.all(ended.map((child) => client.recentMessages(child, signal)));
  return new Set(ended.filter((_child, index) => interruptedStep(reads[index]?.messages.at(-1))));
}

function interruptedStep(newest: Readonly<Record<string, unknown>> | undefined): boolean {
  return newest?.type === "assistant" && newest.finish === "error";
}

/**
 * One history sync of a native parent session: the children it owes a report for that went silent
 * are named to the projection, so a held idle message is released only when none can still report.
 */
export async function projectNativeParentHistory(
  input: {
    readonly client: Pick<OpenCodeV2HttpClient, "active" | "recentMessages">;
    readonly history: Pick<OpenCodeV2HistoryProjection, "owedChildren" | "project">;
    readonly sessionId: string;
    readonly messages: readonly Readonly<Record<string, unknown>>[];
    readonly checkpoint: number | undefined;
    readonly window?: Omit<OpenCodeV2HistoryWindow, "silentChildren"> | undefined;
  },
  signal: AbortSignal | undefined,
): Promise<readonly OpenCodeReconciliationEvent[]> {
  const { client, history, sessionId, messages, checkpoint, window } = input;
  const silentChildren = await silentNativeChildren(
    client,
    history.owedChildren(messages, checkpoint, window),
    messages,
    signal,
  );
  return history.project(sessionId, messages, checkpoint, {
    ...window,
    ...(silentChildren.size === 0 ? {} : { silentChildren }),
  });
}
