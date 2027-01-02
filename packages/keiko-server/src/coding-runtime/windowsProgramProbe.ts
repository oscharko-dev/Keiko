import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { lstatSync } from "node:fs";
import {
  detachUnconfirmedWindowsProgram,
  waitForWindowsProgramStart,
  WINDOWS_PROGRAM_START_MS,
  windowsCreationUnavailable,
} from "@oscharko-dev/keiko-security";
import { raceAbort } from "../abort-race.js";
import { emitServerDiagnostic } from "../diagnostics-log.js";
import { sha256FileAsync } from "../file-sha256.js";
import { createCodingRuntimeStderrDrainer } from "./codingRuntimeProcessIo.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { processServerLogSink } from "../process-log-sink.js";
import { RUNTIME_WINDOWS_START_CHECK_OPERATION } from "./codingRuntimeActivityOperations.js";
import { HelperNotCreated } from "./nativeChildCreation.js";

/**
 * How long a start check may stay without a verdict. A slow start is no refusal, so no caller is told
 * anything before this: the same allowance a silent PowerShell host gets. A program that is still
 * silent then is treated like the message program application control puts in its place.
 */
export const WINDOWS_PROGRAM_VERDICT_MS = 60_000;

/** `probe-waiting`: the program gave no answer within {@link WINDOWS_PROGRAM_VERDICT_MS}. */
export type WindowsLaunchProbeOutcome =
  "started" | "spawn-refused" | "probe-failed" | "probe-waiting" | WindowsLaunchRefusal;

export type WindowsLaunchRefusal = "probe-mismatch" | "probe-silent-exit";

export function isWindowsProgramCreationRefusalCode(code: unknown): boolean {
  return code === "UNKNOWN" || code === "EACCES" || code === "EPERM";
}

export interface WindowsProbeSource {
  readonly path: string;
  readonly identity: string;
}

/** A program file Keiko ships: where it lies and the exact bytes the installation is bound to. */
export interface PinnedWindowsProgram {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

interface ProgramFileStat {
  /** The file object itself; it changes when another file takes the place. */
  readonly object: string;
  /** Moves with every write, and also when application control only looks at the file. */
  readonly times: string;
}

function programFileStat(program: PinnedWindowsProgram): ProgramFileStat | undefined {
  const stat = lstatSync(program.path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(program.sizeBytes))
    return undefined;
  return {
    object: [stat.dev, stat.ino, stat.size].join(":"),
    times: [stat.mtimeNs, stat.ctimeNs].join(":"),
  };
}

// The file state whose bytes were hashed and matched, so an untouched file is hashed once.
const verifiedPrograms = new Map<string, string>();

/**
 * Names a shipped program by its content, or answers `undefined` when the file in place is not that
 * program. Application control can move a file's change time while it decides about a start; that is
 * no other program (#4931). A moved time therefore only means that the bytes are read again.
 */
export async function pinnedWindowsProgramSource(
  program: PinnedWindowsProgram,
  correlationId?: string,
): Promise<WindowsProbeSource | undefined> {
  const probe = { correlationId };
  try {
    return await pinnedSource(program, probe);
  } catch (error) {
    recordProgramRefusal(correlationId, `PROGRAM_UNREADABLE${errorCodeSuffix(error)}`);
    throw error;
  }
}

async function pinnedSource(
  program: PinnedWindowsProgram,
  probe: Pick<WindowsProbe, "correlationId">,
): Promise<WindowsProbeSource | undefined> {
  const before = programFileStat(program);
  // The callers answer a closed refusal; which proof failed is told apart here.
  const refuse = (code: string): WindowsProbeSource | undefined => {
    recordProgramRefusal(probe.correlationId, code);
    return undefined;
  };
  if (before === undefined) return refuse("PROGRAM_OTHER_FILE");
  const key = JSON.stringify([program.path, program.sha256]);
  const state = JSON.stringify([before.object, before.times]);
  if (verifiedPrograms.get(key) !== state) {
    const known = verifiedPrograms.has(key);
    verifiedPrograms.delete(key);
    if ((await sha256FileAsync(program.path)) !== program.sha256)
      return refuse("PROGRAM_OTHER_BYTES");
    if (programFileStat(program)?.object !== before.object) return refuse("PROGRAM_EXCHANGED");
    verifiedPrograms.set(key, state);
    if (known) recordProbe(probe, "SAME_PROGRAM_NEW_TIME");
  }
  return { path: program.path, identity: [program.sha256, before.object].join(":") };
}

export type WindowsProbeTrigger = "use" | "workbench-open";

interface ProbeAttempt {
  readonly initial: Promise<WindowsLaunchProbeOutcome>;
  current?: WindowsLaunchProbeOutcome;
  /** The started program has not ended yet. A second one is never started beside it. */
  running: boolean;
}

// Source identity is independent of the private executable path used by one attempt.
const programProbes = new Map<string, ProbeAttempt>();
// Programs that stayed silent for the whole allowance, and the refusal that later ended such a wait.
// Asked again, such a program gets the short start limit to answer; after it the old refusal answers,
// so nobody waits a minute twice. A genuine answer replaces it.
const silentPrograms = new Set<string>();
const standingRefusals = new Map<string, WindowsLaunchProbeOutcome>();
let refusedLaunches = 0;
const runningCopies = new Map<string, Promise<void>>();
let closing = new AbortController();

/** Keiko is closing: a check still waiting for its program ends and no longer holds the process. */
export function releaseWindowsProgramProbes(): void {
  closing.abort();
  closing = new AbortController();
}

function definiteProbeRefusal(outcome: WindowsLaunchProbeOutcome | undefined): boolean {
  return outcome === "probe-mismatch" || outcome === "probe-silent-exit";
}

export function reopenWindowsProgramProbes(): void {
  for (const [key, probe] of programProbes) {
    if (probe.running || !definiteProbeRefusal(probe.current)) continue;
    keepRefusalWhileAsking(key, probe.current);
    programProbes.delete(key);
  }
}

function keepRefusalWhileAsking(key: string, refusal?: WindowsLaunchProbeOutcome): void {
  if (refusal !== undefined && silentPrograms.has(key)) standingRefusals.set(key, refusal);
}

function programProbeKey(source: WindowsProbeSource): string {
  return JSON.stringify([source.path, source.identity]);
}

export function rememberWindowsProgramRefusal(
  source: WindowsProbeSource,
  reason: WindowsLaunchRefusal,
): void {
  const refused = { initial: Promise.resolve(reason), current: reason, running: false };
  programProbes.set(programProbeKey(source), refused);
  refusedLaunches += 1;
}

/** A launch got no proof of the program after a good check: the next check asks it anew. */
export function forgetWindowsProgramStart(source: WindowsProbeSource): void {
  const key = programProbeKey(source);
  if (programProbes.get(key)?.current === "started") programProbes.delete(key);
  refusedLaunches += 1;
}

/** How often a launch got no proof after a good check: an earlier check then proves nothing. */
export function refusedWindowsLaunches(): number {
  return refusedLaunches;
}

// A caller may discard its copy as soon as it has a foreground outcome. The probe still
// owns that copy until the child and its pipes have closed.
export function releaseAfterWindowsProbe(path: string, remove: () => Promise<void>): Promise<void> {
  const running = runningCopies.get(path);
  if (running === undefined) return remove();
  void running.then(remove).catch(() => {
    recordProbe({ correlationId: undefined }, "COPY_CLEANUP_FAILED");
  });
  return Promise.resolve();
}

/** Which shipped program a start check is about; a closed name, never its path. */
export type WindowsProbedProgram = "runtime-supervisor" | "text-reader" | "step-node";

interface WindowsProbe {
  readonly program: WindowsProbedProgram;
  readonly activityLog?: ServerLogSink | undefined;
  readonly spawn: () => ChildProcessWithoutNullStreams;
  readonly expected: readonly Buffer[];
  readonly closeInput?: boolean;
  readonly isRefusalCode?: (code: string) => boolean;
  readonly correlationId?: string | undefined;
  readonly copyPath?: string | undefined;
}

function stableVerdict(outcome: WindowsLaunchProbeOutcome | undefined): boolean {
  return outcome === "started" || definiteProbeRefusal(outcome);
}

// A Workbench open asks a refused program again.
function retriesRefusal(
  trigger: WindowsProbeTrigger,
  key: string | undefined,
  old: ProbeAttempt | undefined,
): boolean {
  if (trigger !== "workbench-open" || old?.running !== false) return false;
  if (!definiteProbeRefusal(old.current)) return false;
  if (key !== undefined) keepRefusalWhileAsking(key, old.current);
  return true;
}

export async function probeWindowsProgram(
  probe: WindowsProbe,
  signal: AbortSignal,
  source?: WindowsProbeSource,
  trigger: WindowsProbeTrigger = "use",
): Promise<WindowsLaunchProbeOutcome> {
  signal.throwIfAborted();
  const key = source === undefined ? undefined : programProbeKey(source);
  const old = key === undefined ? undefined : programProbes.get(key);
  const retry = retriesRefusal(trigger, key, old);
  const attempt = old === undefined || retry ? startProbe(probe, key, signal) : old;
  return raceAbort(
    attempt.current === undefined ? attempt.initial : Promise.resolve(attempt.current),
    signal,
  );
}

function answerAfterStartLimit(
  standing: WindowsLaunchProbeOutcome | undefined,
  publish: (outcome: WindowsLaunchProbeOutcome) => void,
): ReturnType<typeof setTimeout> | undefined {
  if (standing === undefined) return undefined;
  return setTimeout(() => {
    publish(standing);
  }, WINDOWS_PROGRAM_START_MS);
}

function startProbe(
  probe: WindowsProbe,
  key: string | undefined,
  signal: AbortSignal,
): ProbeAttempt {
  let publish = (_outcome: WindowsLaunchProbeOutcome): void => undefined;
  let reject = (_error: unknown): void => undefined;
  const initial = new Promise<WindowsLaunchProbeOutcome>((resolve, fail) => {
    publish = resolve;
    reject = fail;
  });
  const standing = key === undefined ? undefined : standingRefusals.get(key);
  const attempt: ProbeAttempt = { initial, running: true };
  const fallback = answerAfterStartLimit(standing, publish);
  if (key !== undefined) programProbes.set(key, attempt);
  const forget = (): void => {
    if (key !== undefined && programProbes.get(key) === attempt) programProbes.delete(key);
  };
  const publishVerdict = (outcome: WindowsLaunchProbeOutcome): void => {
    clearTimeout(fallback);
    attempt.current = outcome;
    publish(outcome);
  };
  // Individual callers cannot abort a probe shared by other windows or tasks.
  const lifetime = key === undefined ? signal : closing.signal;
  const unanswered = (): void => {
    if (key !== undefined) silentPrograms.add(key);
    recordStartCheckTime(probe, "probe-waiting", WINDOWS_PROGRAM_VERDICT_MS);
    publishVerdict(standing ?? "probe-waiting");
  };
  void probeProgramOnce(probe, lifetime, unanswered).then(
    (outcome) => {
      attempt.running = false;
      if (key !== undefined) forgetSilence(key, outcome);
      publishVerdict(outcome);
      if (!stableVerdict(outcome)) forget();
    },
    (error: unknown) => {
      attempt.running = false;
      forget();
      // A person who ends the read is no failure of the program.
      if (!lifetime.aborted) recordProbeFailure(probe, error);
      clearTimeout(fallback);
      // An earlier refusal never stands in for a failure: that would let a run go on unguarded.
      // An ended wait rejects with one error, however far the program had got.
      reject(lifetime.aborted ? lifetime.reason : error);
    },
  );
  // With a standing refusal nobody waits for this verdict. Its failure is recorded above and must
  // not count as unhandled.
  initial.catch(() => undefined);
  return attempt;
}

function recordStartCheckTime(
  probe: WindowsProbe,
  outcome: WindowsLaunchProbeOutcome,
  elapsedMs: number,
): void {
  if (outcome === "probe-failed" || outcome === "spawn-refused") return;
  (probe.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      RUNTIME_WINDOWS_START_CHECK_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(probe.correlationId) },
      { program: probe.program, outcome, durationMs: Math.round(elapsedMs) },
    ),
  );
}

// The runs that went on without a guard because a start check gave no answer. Their notice says so
// instead of naming a block. Kept for this Keiko only; after a restart the general words remain.
const unansweredRuns = new Set<string>();

export function noteWindowsStartCheckUnanswered(runId: string): void {
  unansweredRuns.add(runId);
}

export function windowsStartCheckUnanswered(runId: string): boolean {
  return unansweredRuns.has(runId);
}

function forgetSilence(key: string, outcome: WindowsLaunchProbeOutcome): void {
  standingRefusals.delete(key);
  if (outcome === "started") silentPrograms.delete(key);
}

function canUnref(pipe: object): pipe is { unref(): void } {
  return "unref" in pipe && typeof pipe.unref === "function";
}

function waitWithoutKeepingKeikoAlive(child: ChildProcessWithoutNullStreams): void {
  for (const pipe of child.stdio) {
    if (pipe && canUnref(pipe)) pipe.unref();
  }
  child.unref();
}

function trackCopy(path: string | undefined, child: ChildProcessWithoutNullStreams): void {
  if (path === undefined) return;
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  runningCopies.set(path, closed);
  void closed.then(() => {
    if (runningCopies.get(path) === closed) runningCopies.delete(path);
  });
}

function recordProbe(probe: Pick<WindowsProbe, "correlationId">, code: string): void {
  recordProgramFact(probe.correlationId, code, "routine");
}

// A program that is not the shipped one, or that Windows would not start: a failure to look into,
// not an observation.
function recordProgramRefusal(correlationId: string | undefined, code: string): void {
  recordProgramFact(correlationId, code, undefined);
}

function recordProgramFact(
  correlationId: string | undefined,
  code: string,
  diagnosticOutcome: "routine" | undefined,
): void {
  emitServerDiagnostic(undefined, {
    correlationId: correlationIdOrUnknown(correlationId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.windows-program-probe",
    source: "windowsProgramProbe",
    message: "windows-program-probe",
    errorClass: "WindowsProgramProbe",
    code,
    ...(diagnosticOutcome === undefined ? {} : { diagnosticOutcome }),
  });
}

/** Another file took the program's place while its start was checked: that check proves nothing. */
export function discardWindowsProgramProbe(source: WindowsProbeSource): void {
  programProbes.delete(programProbeKey(source));
}

/**
 * How a start was spared a check of its own: `START_KNOWN` when it used a finished one,
 * `OPENING_AWAITED` when it began to wait for the one from the opening. When that one ends without a
 * verdict, or started the program but is outdated by then, the start checks after all, and its own
 * check follows in the log. A refusal it ends in is used to ask, without a second check.
 */
export function recordWindowsStartCheckReuse(
  correlationId: string | undefined,
  code: "START_KNOWN" | "OPENING_AWAITED",
): void {
  recordProgramFact(correlationId, code, "routine");
}

export function recordWindowsProgramExchanged(correlationId: string | undefined): void {
  recordProgramRefusal(correlationId, "PROGRAM_EXCHANGED");
}

/** `_EBUSY` for a system error, nothing for any other: a closed diagnostic code may name it. */
export function errorCodeSuffix(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/u.test(code) ? `_${code}` : "";
}

// The callers go on with a closed `probe-failed`; the cause stays here.
function recordProbeFailure(probe: WindowsProbe, error: unknown): void {
  recordProbe(probe, `FAILED${errorCodeSuffix(error)}`);
}

async function probeProgramOnce(
  probe: WindowsProbe,
  signal: AbortSignal,
  waiting: () => void,
): Promise<WindowsLaunchProbeOutcome> {
  const startedAt = performance.now();
  const deadlineAt = startedAt + WINDOWS_PROGRAM_VERDICT_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = probe.spawn();
  } catch (error) {
    const cause = error instanceof HelperNotCreated ? await error.creationError : error;
    if (
      windowsCreationUnavailable(cause, "no-pid") &&
      (probe.isRefusalCode?.(cause.code) ?? true)
    ) {
      // The verdict is closed; the system's code tells a block from a missing or locked file.
      recordProgramRefusal(probe.correlationId, `NOT_CREATED${errorCodeSuffix(cause)}`);
      return "spawn-refused";
    }
    throw cause;
  }
  trackCopy(probe.copyPath, child);
  const slow = setTimeout(() => {
    recordProbe(probe, "SLOW");
  }, WINDOWS_PROGRAM_START_MS);
  slow.unref();
  try {
    const outcome = await observeProbe(child, probe, signal, deadlineAt, waiting);
    recordStartCheckTime(probe, outcome, performance.now() - startedAt);
    return outcome;
  } finally {
    clearTimeout(slow);
  }
}

function drainProbeStderr(stderr: ChildProcessWithoutNullStreams["stderr"]): void {
  const drainer = createCodingRuntimeStderrDrainer();
  const drain = (chunk: Buffer | string): void => {
    drainer.push(chunk);
    if (!drainer.snapshot().overflowed) return;
    // Keep the pipe flowing past the inspection budget without retaining or inspecting output.
    stderr.off("data", drain).resume();
  };
  stderr.on("error", () => undefined);
  stderr.on("data", drain);
}

async function observeProbe(
  child: ChildProcessWithoutNullStreams,
  probe: WindowsProbe,
  signal: AbortSignal,
  deadlineAt: number,
  waiting: () => void,
): Promise<WindowsLaunchProbeOutcome> {
  const transport = new AbortController();
  const fail = (error: Error): void => {
    transport.abort(error);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  drainProbeStderr(child.stderr);
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const owner = AbortSignal.any([signal, transport.signal]);
  let pending = false;
  const wait = (): void => {
    if (pending) return;
    pending = true;
    waitWithoutKeepingKeikoAlive(child);
    recordProbe(probe, "WAITING");
    waiting();
  };
  // The program can close stdout before it ends. The foreground limit still applies while
  // we observe its exit; EOF alone is not a permanent refusal.
  const timer = setTimeout(wait, Math.max(0, deadlineAt - performance.now()));
  try {
    const proof = waitForWindowsProgramStart({
      output: child.stdout,
      expected: probe.expected,
      deadlineAt,
      onWaiting: wait,
      signal: owner,
    });
    if (probe.closeInput === true) child.stdin.end();
    const outcome = await proof;
    if (outcome === "ready") {
      recordProbe(probe, "READY");
      return "started";
    }
    detachUnconfirmedWindowsProgram(child);
    return recordProbeRefusal(probe, outcome, await raceAbort(exited, owner));
  } finally {
    clearTimeout(timer);
    detachUnconfirmedWindowsProgram(child);
  }
}

function recordProbeRefusal(
  probe: WindowsProbe,
  outcome: "silent-exit" | "unrecognized",
  code: number | null,
): WindowsLaunchRefusal {
  recordProbe(probe, outcome === "silent-exit" ? "NO_REPLY" : "WRONG_REPLY");
  recordProbe(probe, `EXIT_${code === null ? "SIGNAL" : String(code)}`);
  return outcome === "silent-exit" ? "probe-silent-exit" : "probe-mismatch";
}
