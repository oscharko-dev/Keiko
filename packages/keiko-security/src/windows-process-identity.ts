// A Windows process's command line, which Node cannot read for another process (#4358). The CLI
// uses it to prove that a tracked pid is still the UI it launched before it stops or adopts it.
//
// The read used to run under one 3 s limit that also covered the inbox PowerShell host coming up.
// Under x64 emulation that host needs 6.5 to 20 s, so the read never answered: `keiko stop` could
// not confirm the process it was about to end, and `keiko start` refused a healthy tracked UI as an
// identity mismatch. The query keeps its own limit; the host start is bounded separately
// (windows-powershell-program.ts). An unanswered read still proves nothing and stays `undefined`.
import { spawnSync } from "node:child_process";
import { securityErrorKind, type SecurityLogSink } from "./log-port.js";
import {
  emitWindowsProgramUnavailable,
  runBoundedPowerShellProgram,
  windowsModuleImport,
  windowsProgramRecorded,
  type BoundedPowerShellResult,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";
import { resolveWindowsPowerShellExecutable } from "./windows-system-directory.js";

/** The limit on the process query itself, counted from the program's first statement. */
export const WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS = 3_000;
// A Windows command line is at most 32,767 UTF-16 units; UTF-8 needs up to three bytes for each.
export const WINDOWS_PROCESS_IDENTITY_MAX_OUTPUT_BYTES = 3 * 32_768;
const MAX_PID = 0xff_ff_ff_fc;

// Loading the module is the host getting ready, not the query: under x64 emulation it alone took
// longer than the query's 3 s limit, so every read ran into the limit although the query is quick
// (measured 2026-11-13 on the Windows cross-test machine). It therefore runs before the start marker,
// under the host start allowance; the limit bounds the query alone. A module that cannot be loaded
// ends the program before the marker, which is a failed run: nothing was learned.
const PREPARATION = windowsModuleImport("Microsoft.PowerShell.Management");

// The pid arrives as one decimal line on standard input and is checked again here, so nothing is
// ever interpolated into this fixed program. A process that does not exist answers with no output.
const QUERY = String.raw`
$line = [Console]::In.ReadLine()
if ($line -notmatch '^[0-9]{1,10}$') { exit 1 }
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $process = Microsoft.PowerShell.Management\Get-WmiObject -Class Win32_Process -Filter ("ProcessId=" + $line) -ErrorAction Stop
  if ($null -ne $process -and $null -ne $process.CommandLine) { [Console]::Out.Write($process.CommandLine) }
} catch { exit 1 }`;

// The same question where the host refuses .NET methods. The answer is written as code units: a
// command line may hold any character, and the console's own code page would change it.
const CONSTRAINED = {
  preparation: PREPARATION,
  source: String.raw`foreach ($line in $input) {
  if ($line -notmatch '^[0-9]{1,10}$') { exit 1 }
  $process = Microsoft.PowerShell.Management\Get-WmiObject -Class Win32_Process -Filter ('ProcessId=' + $line) -ErrorAction Stop
  if ($process.CommandLine) { emit 'C' (([int[]][char[]]$process.CommandLine) -join ',') }
}`,
  // Up to six characters for each unit, and a few more for each short line.
  maxOutputBytes: 7 * 32_768,
};

function commandLineOf(result: BoundedPowerShellResult): string | undefined {
  if (result.stdout === "") return undefined;
  if (result.languageMode === "full") return result.stdout;
  const lines = result.stdout.trimEnd().split("\n");
  if (!lines.every((line) => line.startsWith("C|"))) return undefined;
  const units = lines.map((line) => line.slice("C|".length)).join("");
  if (!/^\d{1,5}(?:,\d{1,5})*$/u.test(units)) return undefined;
  const codes = units.split(",").map(Number);
  // Windows writes UTF-16 units; anything larger is no answer of the program.
  if (codes.some((code) => code > 0xffff)) return undefined;
  return codes.map((code) => String.fromCodePoint(code)).join("");
}

/** Hermetic seams, plus the one sink every caller must name. */
export interface WindowsProcessIdentityOptions {
  readonly runner?: WindowsProgramRunner | undefined;
  readonly resolvePowerShell?: (() => string) | undefined;
  /** Required: the slow-run and unavailable lines go here. A seam passes the null sink. */
  readonly securityLogSink: SecurityLogSink;
}

function queryCommandLine(
  pid: number,
  executable: string,
  options: WindowsProcessIdentityOptions,
): string | undefined {
  const result = runBoundedPowerShellProgram({
    program: "process-identity",
    executable,
    source: QUERY,
    preparation: PREPARATION,
    input: `${String(pid)}\n`,
    workTimeoutMs: WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS,
    maxOutputBytes: WINDOWS_PROCESS_IDENTITY_MAX_OUTPUT_BYTES,
    constrained: () => ({ ...CONSTRAINED, input: `${String(pid)}\n` }),
    runner: options.runner ?? spawnSync,
    securityLogSink: options.securityLogSink,
  });
  if (!result.started || result.error !== undefined || result.status !== 0) {
    throw new WindowsProcessQueryUnansweredError(result);
  }
  return commandLineOf(result);
}

/** The program ran, but Windows did not answer the query. */
class WindowsProcessQueryUnansweredError extends Error {
  public override readonly name = "WindowsProcessQueryUnansweredError";
  /** The runner's own code where there is one, for example for an answer that was too long. */
  public readonly code: string;
  public constructor(public readonly run: BoundedPowerShellResult) {
    super("windows-process-identity-unanswered", { cause: run.error });
    this.code = run.error === undefined ? "query-unanswered" : securityErrorKind(run.error);
  }
}

/**
 * The command line of process `pid`, or `undefined` when it could not be read: no such process, a
 * host that did not start, a query that ran out of time, or a blocked PowerShell. Never throws.
 */
export function readWindowsProcessCommandLine(
  pid: number,
  options: WindowsProcessIdentityOptions,
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) return undefined;
  try {
    const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
    return queryCommandLine(pid, executable, options);
  } catch (error) {
    // Nothing was learned about the process.
    if (!windowsProgramRecorded(error)) {
      const run = error instanceof WindowsProcessQueryUnansweredError ? error.run : undefined;
      emitWindowsProgramUnavailable(options.securityLogSink, "process-identity", error, run);
    }
    return undefined;
  }
}
