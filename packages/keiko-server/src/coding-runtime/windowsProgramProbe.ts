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
import { HelperNotCreated } from "./nativeChildCreation.js";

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
}

// Source identity is independent of the private executable path used by one attempt.
const programProbes = new Map<string, ProbeAttempt>();
const runningCopies = new Map<string, Promise<void>>();

function definiteProbeRefusal(outcome: WindowsLaunchProbeOutcome | undefined): boolean {
  return outcome === "probe-mismatch" || outcome === "probe-silent-exit";
}

export function reopenWindowsProgramProbes(): void {
  for (const [key, probe] of programProbes) {
    if (definiteProbeRefusal(probe.current)) programProbes.delete(key);
  }
}

function programProbeKey(source: WindowsProbeSource): string {
  return JSON.stringify([source.path, source.identity]);
}

export function rememberWindowsProgramRefusal(
  source: WindowsProbeSource,
  reason: WindowsLaunchRefusal,
): void {
  programProbes.set(programProbeKey(source), { initial: Promise.resolve(reason), current: reason });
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

interface WindowsProbe {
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

export async function probeWindowsProgram(
  probe: WindowsProbe,
  signal: AbortSignal,
  source?: WindowsProbeSource,
  trigger: WindowsProbeTrigger = "use",
): Promise<WindowsLaunchProbeOutcome> {
  signal.throwIfAborted();
  const key = source === undefined ? undefined : programProbeKey(source);
  const old = key === undefined ? undefined : programProbes.get(key);
  const retry = trigger === "workbench-open" && definiteProbeRefusal(old?.current);
  const attempt = old === undefined || retry ? startProbe(probe, key, signal) : old;
  return raceAbort(
    attempt.current === undefined ? attempt.initial : Promise.resolve(attempt.current),
    signal,
  );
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
  const attempt: ProbeAttempt = { initial };
  if (key !== undefined) programProbes.set(key, attempt);
  const forget = (): void => {
    if (key !== undefined && programProbes.get(key) === attempt) programProbes.delete(key);
  };
  const publishVerdict = (outcome: WindowsLaunchProbeOutcome): void => {
    attempt.current = outcome;
    publish(outcome);
  };
  // Individual callers cannot abort a probe shared by other windows or tasks.
  const lifetime = key === undefined ? signal : new AbortController().signal;
  void probeProgramOnce(probe, lifetime, (): void => {
    publishVerdict("probe-waiting");
  }).then(
    (outcome) => {
      publishVerdict(outcome);
      if (!stableVerdict(outcome)) forget();
    },
    (error: unknown) => {
      forget();
      // A person who ends the read is no failure of the program.
      if (!lifetime.aborted) recordProbeFailure(probe, error);
      reject(error);
    },
  );
  return attempt;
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

// The shipped program is not the file in its place: a failure to look into, not an observation.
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
  const deadlineAt = performance.now() + WINDOWS_PROGRAM_START_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = probe.spawn();
  } catch (error) {
    const cause = error instanceof HelperNotCreated ? await error.creationError : error;
    if (windowsCreationUnavailable(cause, "no-pid") && (probe.isRefusalCode?.(cause.code) ?? true))
      return "spawn-refused";
    throw cause;
  }
  trackCopy(probe.copyPath, child);
  return observeProbe(child, probe, signal, deadlineAt, waiting);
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
