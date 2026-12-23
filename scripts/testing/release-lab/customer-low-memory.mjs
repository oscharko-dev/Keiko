// A PC whose other programs leave Keiko little memory (#4936): a run starts while about two
// gibibytes are free, while about half a gibibyte is free, and it goes on when the memory gets
// short only after its start. Every way prints how long the start was held and what became of the
// run; a measurement, not a profile of the release gate.
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { stopUnfinishedRun, TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { withoutPaths } from "./customer-coding-task.mjs";
import { withLittleMemory } from "./customer-memory.mjs";
import { admitted, observeRun, prepareWorkbench, startSimpleRun } from "./customer-workbench.mjs";

// Keiko promises a start after one minute at the latest; the rest is for the start itself.
const LONGEST_HOLD_MS = 60_000;
const HOLD_SLACK_MS = 10_000;
const RUN_MS = 240_000;
// The model's answer comes only after the memory got short.
const SHORT_AFTER_START_MS = 150_000;
const STOP_MS = 60_000;
const ADMISSION = "coding-runtime.host-memory-admission";
export const FREE = Object.freeze({ "two-gib": 2, "half-gib": 0.5, "during-run": 0.5 });

/** What Keiko recorded about the memory at the start of one run. */
export function admissionFacts(lines, runId) {
  const ours = lines
    .filter(({ op, correlationId }) => op === ADMISSION && correlationId === runId)
    .map((line) => ({ ...line, ...line.extra }));
  const admittedLine = ours.find(({ state }) => state === "admitted");
  return {
    held: ours.find(({ state }) => state === "queued")?.reason,
    admitted: admittedLine !== undefined,
    waitedMs: admittedLine?.waitedMs,
    holdEnded: admittedLine?.holdEnded,
  };
}

const isMeasured = ({ reached, overlapped = true, admitted: started, held, waitedMs }) =>
  // Without its own figure nobody can say how long Keiko held the start.
  Boolean(reached && overlapped && started) && (held === undefined || waitedMs !== undefined);

/** Why a run with little memory did not go well, or `undefined`. */
export function memoryDefect(way, facts) {
  if (!facts.admitted && facts.held !== undefined) return "start-held";
  if (!isMeasured(facts)) return "not-measured";
  if (facts.keikoAnswers === false) return "keiko-lost";
  return heldTooLong(way, facts.waitedMs ?? 0) ?? endDefect(facts.state);
}

const endDefect = (state) => (state === "succeeded" ? undefined : `run-${state}`);

function heldTooLong(way, waitedMs) {
  if (waitedMs > LONGEST_HOLD_MS + HOLD_SLACK_MS) return "start-held-too-long";
  return way === "two-gib" && waitedMs > HOLD_SLACK_MS ? "start-held-with-room" : undefined;
}

/** The run's state; a machine that short of memory may miss an answer. */
const stateOf = async (session, runId) =>
  (await observeRun(session, runId).catch(() => undefined))?.state ?? "unread";

/** A state that could not be read proves nothing. */
export const isGoingOn = (state) => state !== "unread" && !TERMINAL_STATES.includes(state);

async function followFor(session, runId, durationMs) {
  const deadline = Date.now() + durationMs;
  let state = "unread";
  while (Date.now() < deadline && !TERMINAL_STATES.includes(state)) {
    state = await stateOf(session, runId);
    await sleep(500);
  }
  return state;
}

/** Follows the run; one that does not end is stopped, so that the next one can start. */
async function runToItsEnd(session, runId) {
  const state = await followFor(session, runId, RUN_MS);
  if (TERMINAL_STATES.includes(state)) return { state };
  try {
    const post = (path, body) => session.request("POST", path, body);
    await stopUnfinishedRun(post, runId, await observeRun(session, runId));
  } catch (error) {
    process.stdout.write(`the run was not stopped: ${shortly(error)}\n`);
  }
  return { state, stoppedAs: await followFor(session, runId, STOP_MS) };
}

const shortly = (error) => withoutPaths(String(error.message)).slice(0, 300);

async function measureWay(context, session, way) {
  const start = async () => admitted(await startSimpleRun(session, context.repository)).runId;
  const run = { from: Date.now() };
  const during = way === "during-run";
  if (during) {
    context.twin.delayAcceptedStreamingBy(SHORT_AFTER_START_MS);
    run.runId = await start();
  }
  try {
    const memory = await withLittleMemory(FREE[way], async () => {
      if (!during) run.from = Date.now();
      // The memory has to be short while the run still goes on.
      else run.overlapped = isGoingOn(await stateOf(session, run.runId));
      run.runId ??= await start();
      Object.assign(run, await runToItsEnd(session, run.runId));
    });
    Object.assign(run, memory);
  } finally {
    context.twin.delayAcceptedStreamingBy(0);
  }
  run.seconds = Math.round((Date.now() - run.from) / 1_000);
  // Whether Keiko itself outlived the shortage.
  run.keikoAnswers = (await stateOf(session, run.runId)) !== "unread";
  const recorded = admissionFacts(activityLogLines(context.stateDir), run.runId);
  return { ...run, from: undefined, ...recorded };
}

export async function qualifyLittleMemory(context) {
  const session = await prepareWorkbench(context);
  const defects = [];
  for (const way of Object.keys(FREE)) {
    let facts;
    let defect;
    try {
      facts = await measureWay(context, session, way);
      defect = memoryDefect(way, facts);
    } catch (error) {
      facts = { reason: shortly(error) };
      defect = "broke";
    }
    process.stdout.write(`${JSON.stringify({ way, defect, ...facts })}\n`);
    if (defect !== undefined) defects.push(defect);
  }
  if (defects.length === 0) return "starts-with-little-memory";
  return defects.some((defect) => defect.startsWith("start-held")) ? "start-held" : "not-measured";
}
