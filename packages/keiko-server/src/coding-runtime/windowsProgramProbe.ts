import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  detachUnconfirmedWindowsProgram,
  waitForWindowsProgramStart,
  WINDOWS_PROGRAM_START_MS,
  windowsCreationUnavailable,
  windowsHostResourcesExhausted,
} from "@oscharko-dev/keiko-security";
import { raceAbort } from "../abort-race.js";
import { HelperNotCreated } from "./nativeChildCreation.js";

export type WindowsLaunchProbeOutcome = "started" | "probe-failed" | WindowsLaunchRefusal;

export type WindowsLaunchRefusal =
  "spawn-refused" | "probe-timeout" | "probe-mismatch" | "probe-silent-exit";
export interface WindowsProbeSource {
  readonly path: string;
  readonly identity: string;
}

// Key only installed files, never temporary copies or workspace input. An old copy can finish
// preparation after a newer version has already been checked, so retain both verdicts.
const programProbes = new Map<string, Promise<WindowsLaunchProbeOutcome>>();

function programProbeKey(source: WindowsProbeSource): string {
  return JSON.stringify([source.path, source.identity]);
}

export function rememberWindowsProgramRefusal(
  source: WindowsProbeSource,
  reason: WindowsLaunchRefusal = "spawn-refused",
): void {
  programProbes.set(programProbeKey(source), Promise.resolve(reason));
}

interface WindowsProbe {
  readonly spawn: () => ChildProcessWithoutNullStreams;
  readonly expected: readonly Buffer[];
  readonly closeInput?: boolean;
  readonly isRefusalCode?: (code: string) => boolean;
}

export async function probeWindowsProgram(
  probe: WindowsProbe,
  signal: AbortSignal,
  source?: WindowsProbeSource,
): Promise<WindowsLaunchProbeOutcome> {
  signal.throwIfAborted();
  if (source === undefined) return probeProgramOnce(probe, signal).catch(unwrapProbeFailure);
  const key = programProbeKey(source);
  const cached = programProbes.get(key);
  if (cached !== undefined) return raceAbort(cached, signal).catch(unwrapProbeFailure);
  // A shared probe has a bounded lifetime of its own. Stopping either caller must not cancel
  // the other or erase an attempt that already opened a process.
  const outcome = probeProgramOnce(probe, new AbortController().signal);
  programProbes.set(key, outcome);
  void outcome.catch((error: unknown) => {
    // Only positively identified resource pressure before process creation admits another probe.
    if (error instanceof ProbeResourceUnavailable && programProbes.get(key) === outcome)
      programProbes.delete(key);
  });
  return raceAbort(outcome, signal).catch(unwrapProbeFailure);
}

function unwrapProbeFailure(error: unknown): never {
  throw error instanceof ProbeResourceUnavailable ? error.cause : error;
}

class ProbeResourceUnavailable extends Error {
  public constructor(cause: unknown) {
    super("windows-program-probe-resource-unavailable", { cause });
  }
}

async function probeProgramOnce(
  probe: WindowsProbe,
  signal: AbortSignal,
): Promise<WindowsLaunchProbeOutcome> {
  const deadlineAt = performance.now() + WINDOWS_PROGRAM_START_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = probe.spawn();
  } catch (error) {
    const cause = error instanceof HelperNotCreated ? await error.creationError : error;
    if (windowsCreationUnavailable(cause, "no-pid") && (probe.isRefusalCode?.(cause.code) ?? true))
      return "spawn-refused";
    if (windowsHostResourcesExhausted(cause)) throw new ProbeResourceUnavailable(cause);
    throw cause;
  }
  const transport = new AbortController();
  const fail = (error: Error): void => {
    transport.abort(error);
  };
  child.on("error", fail);
  // EOF is the reader's deliberately malformed request. A foreign process can
  // close the input stream before EOF arrives; its reply still decides the result.
  child.stdin.on("error", probe.closeInput === true ? (): void => undefined : fail);
  child.stderr.on("error", fail);
  child.stderr.resume();
  try {
    const proof = waitForWindowsProgramStart({
      output: child.stdout,
      expected: probe.expected,
      deadlineAt,
      signal: AbortSignal.any([signal, transport.signal]),
    });
    if (probe.closeInput === true) child.stdin.end();
    const outcomes = {
      ready: "started",
      "silent-exit": "probe-silent-exit",
      "silent-timeout": "probe-timeout",
      unrecognized: "probe-mismatch",
    } as const;
    return outcomes[await proof];
  } finally {
    detachUnconfirmedWindowsProgram(child);
  }
}
