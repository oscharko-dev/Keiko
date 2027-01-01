// Shared scaffolding for the fixed inbox-PowerShell programs Keiko runs to read Windows facts that
// Node cannot reach (windows-local-volume.ts, windows-owner-private.ts). Each program stays a fixed
// literal that receives its inputs on standard input; only this scaffolding is shared, so the
// P/Invoke declaration style, the trusted environment, the time bounds and the output decoding
// cannot drift apart.
//
// TWO BOUNDS, NOT ONE (#4358). A program used to run under one limit that covered both the inbox
// PowerShell host coming up and the program's own work. The host start is the larger and the less
// predictable part: 0.2 to 2 s on a native x64 host, 6.5 to 20 s measured under x64 emulation on
// Windows on ARM, and it carries nothing of the question the program answers. A limit sized for
// the work therefore refused a correct local disk whenever the host was slow. The two are now
// bounded where they happen:
//   - the WORK keeps the caller's limit, counted from the program's first statement and enforced
//     inside the program by a watchdog that ends the process (`boundedPowerShellProgram`). A stalled
//     volume or file query is cut off exactly as early as before;
//   - the HOST START has its own allowance (`WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS`), which only
//     bounds a host that never reaches the program.
// The verdict stays fail closed in both cases, and the two are told apart in the evidence.
//
// TWO LANGUAGE MODES. Application control with script rules (AppLocker, WDAC) runs PowerShell in
// Constrained Language Mode, which refuses P/Invoke, `[Console]` and most other .NET methods. A
// program that gives a `constrained` alternative is asked again with that one there: it uses cmdlets
// and language elements only, reads `$input` and writes short ASCII lines. The watchdog is made of
// refused methods, so there the sum of both limits bounds the program from outside.
//
// NO MODULE SEARCH. PowerShell looks for the module of an unknown command in every module folder, the
// person's own one included, and prepares a list of all of them first. In the small environment of
// these programs it cannot keep that list: each process that had to look up a command spent 17 to 28 s on
// it on a native x64 host. So
// every program turns the search off and names the Windows modules it needs by their path
// (`windowsModuleImport`), which also keeps a module out that somebody put into such a folder.
//
// A HOST THAT ENDS WITHOUT AN ANSWER IS ASKED ONCE, a slow one is waited for. What a start teaches about the
// next one is kept in `windows-powershell-host.ts`.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { win32 as win32Path } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, securityErrorKind, type SecurityLogSink } from "./log-port.js";
import {
  CONSTRAINED_LANGUAGE_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  windowsPowerShellHost,
  windowsPowerShellHostOf,
  type WindowsHostRefusal,
  type WindowsPowerShellHost,
} from "./windows-powershell-host.js";
import { windowsHostResourcesExhausted } from "./windows-process-creation.js";
import {
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "./windows-system-directory.js";

const ASSEMBLY_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;

/**
 * PowerShell source that defines `$type` and a `pinvoke($name, $returnType, $parameters)` helper
 * declaring kernel32 functions in one dynamic assembly. The caller declares its functions, then
 * calls `$type.CreateType()`. The name is a fixed identifier, never caller data.
 */
export function kernel32PInvokePrelude(assemblyName: string): string {
  if (!ASSEMBLY_NAME.test(assemblyName)) throw new TypeError("assembly name must be an identifier");
  return `  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('${assemblyName}'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module = $assembly.DefineDynamicModule('${assemblyName}')
  $type = $module.DefineType('${assemblyName}Api', [Reflection.TypeAttributes]'Public, Abstract, Sealed')
  $attributes = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
  function pinvoke($name, $returnType, $parameters) {
    $method = $type.DefinePInvokeMethod($name, 'kernel32.dll', $name, $attributes, [Reflection.CallingConventions]::Standard, $returnType, [type[]]$parameters, [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
    return $method
  }
`;
}

// The built-in aliases of Windows PowerShell 5.1. An alias wins over a function of the same name, so such a
// function never runs and the alias runs in its place.
const BUILT_IN_ALIASES: ReadonlySet<string> = new Set(
  (
    "% ? ac asnp cat cd cfs chdir clc clear clhy cli clp cls clv cnsn compare copy cp cpi cpp curl cvpa dbp del " +
    "diff dir dnsn ebp echo epal epcsv epsn erase etsn exsn fc fhx fl foreach ft fw gal gbp gc gci gcb gcm gcs gdr " +
    "ghy gi gin gjb gl gm gmo gp gps gpv group gsn gsnp gsv gtz gu gv gwmi h history icm iex ihy ii ipal ipcsv " +
    "ipmo ipsn irm ise iwmi iwr kill lp ls man md measure mi mount move mp mv nal ndr ni nmo npssc nsn nv ogv oh " +
    "popd ps pushd pwd r rbp rcjb rcsn rd rdr ren ri rjb rm rmdir rmo rni rnp rp rsn rsnp rujb rv rvpa rwmi sajb " +
    "sal saps sasv sbp sc scb select set shcm si sl sleep sls sort sp spjb spps spsv start stz sujb sv swmi tee " +
    "trcm type wget where wjb write"
  ).split(" "),
);

/** The functions a program defines under a name that Windows PowerShell resolves to an alias. */
function functionsHiddenByAliases(source: string): readonly string[] {
  const names = [...source.matchAll(/\b(?:function|filter)\s+([^\s({]+)/giu)].map(([, name]) =>
    name?.replace(/^(?:global|local|private|script):/iu, ""),
  );
  return names.filter(
    (name): name is string => name !== undefined && BUILT_IN_ALIASES.has(name.toLowerCase()),
  );
}

/** `-EncodedCommand` form of a fixed program: Base64 of its UTF-16LE text. */
export function encodePowerShellProgram(source: string): string {
  // Every program is a fixed text that a test encodes, so this stops a bad name before it ships.
  if (functionsHiddenByAliases(source).length > 0) {
    throw new TypeError("a PowerShell function must not have the name of a built-in alias");
  }
  return Buffer.from(source, "utf16le").toString("base64");
}

/**
 * The Windows modules a program may load; none of them depends on another module. `CimCmdlets` does:
 * loading it calls a command of the Utility module, which fails without the module search. Ask WMI with
 * `Microsoft.PowerShell.Management\Get-WmiObject` instead of `Get-CimInstance`.
 */
export type WindowsPowerShellModule =
  | "Microsoft.PowerShell.Management"
  | "Microsoft.PowerShell.Security"
  | "Microsoft.PowerShell.Utility";

/** First statement of every program: an unknown command fails instead of starting a module search. */
export const NO_POWERSHELL_MODULE_SEARCH = "$PSModuleAutoLoadingPreference = 'None'";

/** Loads one of Windows' own modules from the PowerShell folder itself; a failure ends the program. */
export function windowsModuleImport(module: WindowsPowerShellModule): string {
  return `Import-Module "$PSHOME\\Modules\\${module}\\${module}.psd1" -ErrorAction Stop`;
}

/**
 * The only environment a program receives, derived from the identity-validated
 * `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`.
 */
export function trustedPowerShellEnvironment(executable: string): NodeJS.ProcessEnv {
  const root = win32Path.dirname(
    win32Path.dirname(win32Path.dirname(win32Path.dirname(executable))),
  );
  return { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) };
}

/** A runner's stdout/stderr as text, whether it returned a string, a Buffer or nothing. */
export function commandOutputText(value: string | Buffer | null): string {
  if (value === null) return "";
  return Buffer.isBuffer(value) ? value.toString("utf8") : value;
}

/**
 * How long the inbox PowerShell host may take to reach a program's first statement. Three times
 * the slowest start measured (20 s, x64 emulation on Windows on ARM); a native host needs a small
 * fraction of it. It bounds host start only, never the work of a program.
 */
export const WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS = 60_000;
const MAX_WORK_TIMEOUT_MS = 600_000;
const LANGUAGE_MODE_GUARD = `if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { '${CONSTRAINED_LANGUAGE_MARKER}'; exit 0 }`;
/** Last line of every constrained program: output without it is incomplete. */
export const WINDOWS_PROGRAM_FINISHED_MARKER = "KEIKO_PROGRAM_FINISHED";
export { WINDOWS_PROGRAM_STARTED_MARKER };
// `Process.Kill()` ends the process with exit code -1.
const WATCHDOG_EXIT_STATUS = 0xffffffff;
/** Programs at or above this total duration are recorded, so a slow host is visible in the log. */
export const WINDOWS_PROGRAM_SLOW_MS = 2_000;

const WINDOWS_PROGRAM_NAMES = [
  "appcontainer-directory-read",
  "local-volume",
  "owner-private",
  "process-identity",
  "process-table",
] as const;
export type WindowsProgramName = (typeof WINDOWS_PROGRAM_NAMES)[number];

export type WindowsProgramRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly encoding: "utf8";
    readonly env: NodeJS.ProcessEnv;
    readonly maxBuffer: number;
    readonly input: string;
    readonly shell: false;
    readonly timeout: number;
    readonly windowsHide: true;
  },
) => {
  readonly error?: Error | undefined;

  readonly status: number | null;
  readonly stdout: string | Buffer | null;
  readonly stderr: string | Buffer | null;
};

type WindowsProgramParameters = Parameters<WindowsProgramRunner>;
type WindowsProgramResult = ReturnType<WindowsProgramRunner>;

function notCreated(error: Error): WindowsProgramResult {
  return { status: null, error, stdout: null, stderr: null };
}

/**
 * Runs an inbox executable under the command bound or the caller's shorter startup budget. A program
 * Windows refuses to start is a result with `error`, as from `spawnSync`: application control makes
 * Node throw at once instead of reporting it through the callback.
 */
export async function runWindowsProgramCommandAsync(
  command: WindowsProgramParameters[0],
  args: WindowsProgramParameters[1],
  options: WindowsProgramParameters[2],
  signal: AbortSignal,
): Promise<WindowsProgramResult> {
  signal.throwIfAborted();
  try {
    return await startWindowsProgramCommand(command, args, options, signal);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return notCreated(error);
  }
}

function startWindowsProgramCommand(
  command: WindowsProgramParameters[0],
  args: WindowsProgramParameters[1],
  { input, timeout, ...options }: WindowsProgramParameters[2],
  signal: AbortSignal,
): Promise<WindowsProgramResult> {
  return new Promise((resolve) => {
    let result: WindowsProgramResult | undefined;
    let timedOut = false;
    const child = execFile(
      command,
      args,
      { ...options, windowsHide: true },
      (error, stdout, stderr) => {
        result = { status: error === null ? 0 : null, error: error ?? undefined, stdout, stderr };
        if (typeof error?.code === "number") {
          result = { ...result, status: error.code, error: undefined };
        }
      },
    );
    const kill = (): void => {
      child.kill();
    };
    // A process the child started may hold its output open for as long as it lives, and `close` waits for
    // the pipes. Closing our ends as well leaves only the end of the child itself to wait for.
    // One turn later, because output that has already arrived may not have been read yet.
    const abort = (): void => {
      kill();
      setImmediate(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, timeout);
    timer.unref();
    signal.addEventListener("abort", abort, { once: true });
    child.once("close", () => {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      const completed = result ?? { status: null, stdout: null, stderr: null };
      const error = timedOut
        ? Object.assign(new Error("command-timeout"), { code: "ETIMEDOUT" })
        : completed.error;
      resolve({ ...completed, error });
    });
    // A child refusing its bounded input cannot produce an accepted response.
    child.stdin?.once("error", kill);
    child.stdin?.end(input);
  });
}

const SECURITY_WINDOWS_PROGRAM_RUN_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.windows-program.run",
  category: "diagnostic",
  owner: "keiko-security",
  emitter: "windows-powershell-program.emitProgramRun",
  fields: {
    program: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...WINDOWS_PROGRAM_NAMES],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "host-start-timeout", "work-timeout", "unavailable", "answered-late"],
    },
    languageMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["full", "constrained", "unknown"],
    },
    // Why there is no answer, for `unavailable`: Windows' own code, how the host ended, or that the
    // program ran and could not answer.
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    // How the host ended when it gave no answer; Windows writes some of these codes above 2^31.
    exitCode: { type: "integer", dataClass: "count", required: false },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["windows-program-latency"],
  proofIds: ["security.windows-program.run.outcome"],
  releaseImpact: "patch",
});

/**
 * The program did not run although no time limit was hit: Windows refused to start PowerShell or did
 * not find it, the host ended before the program, or it is in Constrained Language Mode and the program
 * has no alternative for that. `code` is Windows' own code where there is one.
 */
export class WindowsProgramNotRunError extends Error {
  public override readonly name = "WindowsProgramNotRunError";
  public readonly code: string;
  public constructor(
    code: "host-ended" | "constrained-language" | WindowsHostRefusal,
    cause?: Error,
    /** A first host had identified itself with our marker before this one failed. */
    public readonly hostAnswered = false,
  ) {
    super("Windows PowerShell did not run the program", { cause });
    this.code = cause === undefined ? code : securityErrorKind(cause);
  }
}

/** The inbox PowerShell host did not reach the program within its start allowance. */
export class WindowsProgramHostStartError extends Error {
  public override readonly name = "WindowsProgramHostStartError";
  public readonly code = "host-start-timeout";
  /** `hostAnswered`: a first host had identified itself with our marker before this one hung. */
  public constructor(public readonly hostAnswered = false) {
    super("Windows PowerShell did not start in time");
  }
}

/** The program started and its own work exceeded the caller's limit. */
export class WindowsProgramWorkTimeoutError extends Error {
  public override readonly name = "WindowsProgramWorkTimeoutError";
  public readonly code = "work-timeout";
  public constructor() {
    super("Windows PowerShell program exceeded its time limit");
  }
}

// A cause chain is short; the bound only guards against one that loops.
const MAX_CAUSE_DEPTH = 8;

/** Whether a run already recorded `error` itself: the three errors a bounded program ends with. */
export function windowsProgramRecorded(error: unknown): boolean {
  return (
    error instanceof WindowsProgramNotRunError ||
    error instanceof WindowsProgramHostStartError ||
    error instanceof WindowsProgramWorkTimeoutError
  );
}

function causeChain(error: unknown): readonly Error[] {
  const chain: Error[] = [];
  for (let at = error; at instanceof Error && chain.length < MAX_CAUSE_DEPTH; at = at.cause) {
    chain.push(at);
  }
  return chain;
}

/**
 * Whether no PowerShell host ever identified itself with our marker: it was refused, ended silently,
 * wrote something else or stayed silent until the limit, as where application control puts another
 * program in its place. An optional caller may then go on without the work that needed the answer; the
 * question itself stays unanswered and is never a proof. A program that broke off after a marker is a
 * failure, and a host without free resources must stop the work.
 */
export function windowsHostNeverAnswered(error: unknown): boolean {
  return causeChain(error).some(
    (at) =>
      (at instanceof WindowsProgramHostStartError || at instanceof WindowsProgramNotRunError) &&
      !at.hostAnswered &&
      !windowsHostResourcesExhausted(at.cause),
  );
}

/**
 * Whether the missing answer is only a slow one: PowerShell was still silent at the limit, or an earlier
 * one is being waited for. A later check may get the answer.
 */
export function windowsHostStillStarting(error: unknown): boolean {
  return causeChain(error).some(
    (at) =>
      (at instanceof WindowsProgramHostStartError && !at.hostAnswered) ||
      (at instanceof WindowsProgramNotRunError && at.code === "not-answered-yet"),
  );
}

/**
 * Whether `error`, or an error it was made from, says that Windows PowerShell never ran the question:
 * it, or another Windows program the check needs, is missing, or it was refused or did not come up in
 * time. Every other error means that it ran, and then
 * refused, failed or needed too long. The checks built on these programs keep the cause, so this also
 * answers for a refused volume or ownership check.
 */
export function windowsProgramDidNotRun(error: unknown): boolean {
  return causeChain(error).some(
    (at) =>
      at instanceof WindowsProgramNotRunError ||
      at instanceof WindowsProgramHostStartError ||
      at instanceof WindowsSystemBinaryMissingError ||
      at instanceof WindowsSystemDirectoryError,
  );
}

/**
 * A fixed program with its two framing statements: a start marker, then the watchdog that ends
 * the process `workTimeoutMs` after that marker. The watchdog is a plain .NET delegate on the
 * process's own `Kill`, so it fires on a thread-pool thread even while the program is blocked in a
 * system call. `workTimeoutMs` is a number Keiko chose, never caller data.
 */
export function boundedPowerShellProgram(
  source: string,
  workTimeoutMs: number,
  preparation?: string,
): string {
  if (!Number.isSafeInteger(workTimeoutMs) || workTimeoutMs < 1) {
    throw new TypeError("work timeout must be a positive integer");
  }
  if (workTimeoutMs > MAX_WORK_TIMEOUT_MS) throw new TypeError("work timeout is too large");
  // Host preparation (loading a module the program needs) runs BEFORE the start marker: it is part
  // of the host coming up and is bounded by the host start allowance, not by the work limit. It is
  // a fixed statement Keiko chose, never caller data, and it receives no input.
  const prepared = preparation === undefined ? "" : `${preparation}\n`;
  return `${prepared}[Console]::Out.Write('${WINDOWS_PROGRAM_STARTED_MARKER}' + [char]10); [Console]::Out.Flush()
$keikoWatchdog = [Threading.CancellationTokenSource]::new(${String(workTimeoutMs)})
$null = $keikoWatchdog.Token.Register([Action][Delegate]::CreateDelegate([Action], [Diagnostics.Process]::GetCurrentProcess(), 'Kill'))
${source}`;
}

/**
 * The same framing for a program that must also run where application control enforces script rules.
 * PowerShell then runs it in Constrained Language Mode, which refuses the .NET methods the marker
 * and the watchdog are made of. There both are skipped and only the caller's outer limit bounds the
 * program: the caller must end it then. The `source` may use cmdlets and language elements only, and
 * a caller must not rely on the start marker.
 */
export function boundedConstrainedPowerShellProgram(
  source: string,
  workTimeoutMs: number,
  preparation: string,
): string {
  return `${NO_POWERSHELL_MODULE_SEARCH}
${preparation}
if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
${boundedPowerShellProgram("}", workTimeoutMs)}
${source}`;
}

/** The bounded program as it is sent: a host that refuses .NET methods says so and runs none of it. */
export function guardedPowerShellProgram(
  source: string,
  workTimeoutMs: number,
  preparation?: string,
): string {
  return `${NO_POWERSHELL_MODULE_SEARCH}\n${LANGUAGE_MODE_GUARD}\n${boundedPowerShellProgram(source, workTimeoutMs, preparation)}`;
}

/**
 * What a program runs instead where PowerShell is in Constrained Language Mode. It may use cmdlets
 * and language elements only. There is no watchdog there: the outer limit alone bounds it.
 */
export interface ConstrainedPowerShellProgram {
  readonly source: string;
  /** Runs before the start marker, like `BoundedPowerShellRun.preparation`. */
  readonly preparation: string;
  /** ASCII lines for `$input`; see {@link constrainedInputLine}. */
  readonly input: string;
  readonly maxOutputBytes: number;
}

/**
 * One line of a constrained program's input: the text as decimal UTF-16 code units, because the
 * console code page would change a name outside ASCII and Base64 needs a refused .NET method.
 * {@link CONSTRAINED_TEXT_FUNCTIONS} reads it back.
 */
export function constrainedInputLine(text: string): string {
  const bytes = Buffer.from(text, "utf16le");
  const units = Array.from({ length: text.length }, (_, index) => bytes.readUInt16LE(2 * index));
  return `${units.join(",")}\n`;
}

/**
 * `decode` turns one input line back into its text; `emit` writes text as short lines
 * `<tag>|<part>`, so no host can wrap them.
 */
export const CONSTRAINED_TEXT_FUNCTIONS = `function decode($line) { -join ($line -split ',' | ForEach-Object { [char][int]$_ }) }
function emit($tag, $text) { $text -split '(.{1,64})' | Where-Object { $_ -ne '' } | ForEach-Object { $tag + '|' + $_ } }`;

/** The constrained program with its framing: quiet host, preparation, start marker, end marker. */
export function constrainedPowerShellProgram(program: ConstrainedPowerShellProgram): string {
  return `${NO_POWERSHELL_MODULE_SEARCH}
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
${program.preparation}
'${WINDOWS_PROGRAM_STARTED_MARKER}'
${CONSTRAINED_TEXT_FUNCTIONS}
${program.source}
'${WINDOWS_PROGRAM_FINISHED_MARKER}'`;
}

// Says that the host runs at all, and in which language mode; it asks nothing else.
const IDENTIFY_PROGRAM = `${NO_POWERSHELL_MODULE_SEARCH}\n${LANGUAGE_MODE_GUARD}\n'${WINDOWS_PROGRAM_STARTED_MARKER}'`;

/** The outer limit a bounded program runs under: host start allowance plus its own work limit. */
export function boundedPowerShellTimeoutMs(workTimeoutMs: number): number {
  return WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS + workTimeoutMs;
}

export interface BoundedPowerShellRun {
  readonly program: WindowsProgramName;
  readonly executable: string;
  /** The fixed program text, without the framing `boundedPowerShellProgram` adds. */
  readonly source: string;
  /**
   * A fixed statement that prepares the host for the program (for example loading a module) and
   * runs before the start marker, under the host start allowance. It must not read the input.
   */
  readonly preparation?: string | undefined;
  readonly input: string;
  readonly workTimeoutMs: number;
  /** Bound on the program's own output; the start marker is accounted for separately. */
  readonly maxOutputBytes: number;
  /**
   * Built only when the host turns out to be in Constrained Language Mode, right before it is asked.
   * Without one, the run fails with {@link WindowsProgramNotRunError}.
   */
  readonly constrained?: (() => ConstrainedPowerShellProgram) | undefined;
  readonly runner: WindowsProgramRunner;
  readonly securityLogSink?: SecurityLogSink | undefined;
  /** Hermetic clock seam for the recorded duration; production callers pass none. */
  readonly now?: (() => number) | undefined;
}

type LanguageMode = "full" | "constrained";

export interface BoundedPowerShellResult {
  /**
   * Whether the output is complete as far as the frame can tell: `false` only for a constrained
   * program whose end marker is missing. A caller must treat that as a failed run.
   */
  readonly started: boolean;
  /** Which of the run's two programs answered. */
  readonly languageMode: LanguageMode;
  /** How long the run took, both programs included. */
  readonly durationMs: number;
  /** The runner's own failure after the program had started, other than a time limit. */
  readonly error?: Error | undefined;
  readonly status: number | null;
  /** The program's output after its start marker; empty when it is not complete. */
  readonly stdout: string;
  readonly stderr: string;
}

export type WindowsProgramObserver = (boundMs: number) => void;

let programObserver: WindowsProgramObserver | undefined;

/**
 * Process-wide notice before every bounded program, with the longest time that program may block
 * the calling process (#4358). A program runs synchronously, so nothing else in the process can
 * report life while it runs; a starting UI process registers an observer to tell its launcher how
 * long the silence may last. `undefined` removes the observer. An observer must not throw: it runs
 * inside a security check, whose outcome it must never change.
 */
export function setWindowsProgramObserver(observer: WindowsProgramObserver | undefined): void {
  programObserver = observer;
}

/** Gives that notice for another inbox executable a check runs synchronously. */
export function announceWindowsProgram(boundMs: number): void {
  programObserver?.(boundMs);
}

type WindowsProgramOutcome =
  "completed" | "host-start-timeout" | "work-timeout" | "unavailable" | "answered-late";

function programRunEnvelope(
  outcome: WindowsProgramOutcome,
  durationMs: number,
): Parameters<typeof activityLogEvent>[1] {
  if (outcome === "completed" || outcome === "answered-late") return { level: "info", durationMs };
  const errorKind = outcome === "unavailable" ? "unavailable" : "timeout";
  return { level: "warn", errorKind, durationMs };
}

// One line for a program that was slow, hit a time limit or could not be run. A quick, completed
// program writes nothing: these programs run often, and only the slow host is worth a line.
function emitProgramRun(
  sink: SecurityLogSink | undefined,
  program: WindowsProgramName,
  outcome: WindowsProgramOutcome,
  durationMs: number,
  languageMode: LanguageMode | "unknown",
  {
    failure,
    exitCode,
  }: { readonly failure?: unknown; readonly exitCode?: number | null | undefined } = {},
): void {
  if (outcome === "completed" && durationMs < WINDOWS_PROGRAM_SLOW_MS) return;
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_WINDOWS_PROGRAM_RUN_OPERATION,
      programRunEnvelope(outcome, durationMs),
      {
        program,
        outcome,
        languageMode,
        ...(failure === undefined ? {} : { failureKind: securityErrorKind(failure) }),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
      },
    ),
  );
}

/**
 * Records, for a caller that answers "nothing was learned", what a run does not record itself: the inbox
 * PowerShell could not be resolved, or the program ran and could not answer (`run` is what it returned).
 */
export function emitWindowsProgramUnavailable(
  sink: SecurityLogSink | undefined,
  program: WindowsProgramName,
  failure: unknown,
  run?: Pick<BoundedPowerShellResult, "durationMs" | "languageMode">,
): void {
  const { durationMs = 0, languageMode = "unknown" } = run ?? {};
  emitProgramRun(sink, program, "unavailable", durationMs, languageMode, { failure });
}

function startedOutput(stdout: string, languageMode: LanguageMode): string | undefined {
  const marker = `${WINDOWS_PROGRAM_STARTED_MARKER}\n`;
  if (languageMode === "full") {
    return stdout.startsWith(marker) ? stdout.slice(marker.length) : undefined;
  }
  // Cmdlet output ends its lines the Windows way.
  const text = stdout.replaceAll("\r\n", "\n");
  return text.startsWith(marker) ? text.slice(marker.length) : undefined;
}

// Node reports the watchdog's exit code -1 unsigned; the signed form is accepted as well.
export function endedByWatchdog(status: number | null): boolean {
  return status === WATCHDOG_EXIT_STATUS || status === -1;
}

function runnerTimedOut(error: Error | undefined): boolean {
  return error !== undefined && Reflect.get(error, "code") === "ETIMEDOUT";
}

/** Whether the host behind `error` had identified itself with one of our markers. */
function hostIdentified(error: unknown): boolean {
  if (error instanceof WindowsProgramWorkTimeoutError) return true;
  return (
    (error instanceof WindowsProgramHostStartError || error instanceof WindowsProgramNotRunError) &&
    error.hostAnswered
  );
}

/** Starts nothing while the host of this process is known not to answer. */
function refuseSilentHost(
  run: Omit<BoundedPowerShellRun, "runner">,
  host: WindowsPowerShellHost,
): void {
  if (host.refusal === undefined) return;
  const failure = new WindowsProgramNotRunError(host.refusal);
  emitProgramRun(run.securityLogSink, run.program, "unavailable", 0, "unknown", { failure });
  throw failure;
}

/** Judges the last program's result and keeps what it says about the host. */
function concludeRun(
  host: WindowsPowerShellHost,
  ...result: Parameters<typeof interpretProgramResult>
): BoundedPowerShellResult {
  try {
    const answer = interpretProgramResult(...result);
    host.answered = true;
    return answer;
  } catch (error) {
    host.answered ||= hostIdentified(error);
    if (endedWithoutAnswer(error)) host.endedWithoutAnswer();
    const [{ executable, program, securityLogSink }] = result;
    // A test's own runner has no program to leave running.
    if (stayedSilent(error) && host === windowsPowerShellHost(executable)) {
      watchSilentWindowsPowerShell(executable, program, securityLogSink);
    }
    throw error;
  }
}

// The host ran and ended, or wrote more than any answer of ours. A program that Windows did not create or
// a broken pipe says nothing about the next one.
const TOO_MUCH_OUTPUT: ReadonlySet<string> = new Set([
  "ENOBUFS",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
]);
function endedWithoutAnswer(error: unknown): boolean {
  if (!(error instanceof WindowsProgramNotRunError) || error.hostAnswered) return false;
  return error.code === "host-ended" || TOO_MUCH_OUTPUT.has(error.code);
}

function stayedSilent(error: unknown): boolean {
  return error instanceof WindowsProgramHostStartError && !error.hostAnswered;
}

/**
 * For a caller whose program was still silent at its limit: starts one program that only identifies
 * itself and leaves it running. A slow host is asked again as soon as that one has answered.
 */
export function watchSilentWindowsPowerShell(
  executable: string,
  program: WindowsProgramName,
  sink?: SecurityLogSink,
  host: WindowsPowerShellHost = windowsPowerShellHost(executable),
): void {
  const startedAt = performance.now();
  const unavailable = (failure: Error, exitCode?: number): void => {
    const durationMs = Math.round(performance.now() - startedAt);
    emitProgramRun(sink, program, "unavailable", durationMs, "unknown", { failure, exitCode });
  };
  const start = (): ChildProcess | undefined => {
    try {
      return spawn(executable, powerShellArguments(IDENTIFY_PROGRAM), {
        env: trustedPowerShellEnvironment(executable),
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      unavailable(error);
      return undefined;
    }
  };
  host.watch(start, (outcome) => {
    if (outcome.kind === "answered") {
      const durationMs = Math.round(performance.now() - startedAt);
      emitProgramRun(sink, program, "answered-late", durationMs, "unknown");
      return;
    }
    const cause = outcome.kind === "failed" ? outcome.error : undefined;
    const failure = new WindowsProgramNotRunError("host-ended", cause);
    unavailable(failure, outcome.kind === "ended" ? outcome.exitCode : undefined);
  });
}

interface ProgramAttempt {
  readonly languageMode: LanguageMode;
  readonly invocation: WindowsProgramParameters;
}

function programAttempt(
  run: Omit<BoundedPowerShellRun, "runner">,
  host: WindowsPowerShellHost,
): ProgramAttempt {
  return run.constrained !== undefined && host.constrained
    ? constrainedAttempt(run, run.constrained())
    : {
        languageMode: "full",
        invocation: programInvocation(
          run,
          guardedPowerShellProgram(run.source, run.workTimeoutMs, run.preparation),
          run.input,
          run.maxOutputBytes + WINDOWS_PROGRAM_STARTED_MARKER.length + 1,
        ),
      };
}

function constrainedAttempt(
  run: Omit<BoundedPowerShellRun, "runner">,
  program: ConstrainedPowerShellProgram,
): ProgramAttempt {
  return {
    languageMode: "constrained",
    invocation: programInvocation(
      run,
      constrainedPowerShellProgram(program),
      program.input,
      // Both markers, each with a Windows line end.
      program.maxOutputBytes +
        WINDOWS_PROGRAM_STARTED_MARKER.length +
        WINDOWS_PROGRAM_FINISHED_MARKER.length +
        4,
    ),
  };
}

/** Whether the output has one of our markers: Windows PowerShell read the program, whatever came then. */
function hostWroteMarker(result: WindowsProgramResult): boolean {
  const text = commandOutputText(result.stdout);
  return [WINDOWS_PROGRAM_STARTED_MARKER, CONSTRAINED_LANGUAGE_MARKER].some((marker) =>
    text.includes(marker),
  );
}

/** Whether the host answered that it refuses .NET methods, and ran nothing of the program. */
function saysConstrainedLanguage(result: WindowsProgramResult): boolean {
  return (
    result.error === undefined &&
    result.status === 0 &&
    commandOutputText(result.stdout).trim() === CONSTRAINED_LANGUAGE_MARKER
  );
}

/** The alternative to run after `result`, when the host refused the first program's language. */
function constrainedRetry(
  run: Omit<BoundedPowerShellRun, "runner">,
  host: WindowsPowerShellHost,
  attempt: ProgramAttempt,
  result: WindowsProgramResult,
): ProgramAttempt | undefined {
  const refused = attempt.languageMode === "full" && saysConstrainedLanguage(result);
  if (!refused || run.constrained === undefined) return undefined;
  host.constrained = true;
  host.answered = true;
  return constrainedAttempt(run, run.constrained());
}

/**
 * Runs one fixed program under both bounds, or its constrained alternative where the host refuses
 * .NET methods. Throws {@link WindowsProgramNotRunError} when the host never ran the program or has not
 * answered an earlier one of this process (nothing is started then),
 * {@link WindowsProgramHostStartError} when it did not reach it in time and
 * {@link WindowsProgramWorkTimeoutError} when the program's own work exceeded its limit; otherwise
 * returns what the program produced for the caller to judge. Each of the three, and a slow run, is one
 * body-free `security.windows-program.run` line.
 */
export function runBoundedPowerShellProgram(run: BoundedPowerShellRun): BoundedPowerShellResult {
  const now = run.now ?? ((): number => performance.now());
  const ask = (attempt: ProgramAttempt): WindowsProgramResult => {
    announceWindowsProgram(boundedPowerShellTimeoutMs(run.workTimeoutMs));
    try {
      return run.runner(...attempt.invocation);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return notCreated(error);
    }
  };
  const host = windowsPowerShellHostOf(run.runner, run.executable);
  refuseSilentHost(run, host);
  const startedAt = now();
  const first = programAttempt(run, host);
  const result = ask(first);
  const retry = constrainedRetry(run, host, first, result);
  if (retry === undefined) {
    return concludeRun(host, run, first.languageMode, result, now() - startedAt, false);
  }
  const answer = ask(retry);
  return concludeRun(host, run, retry.languageMode, answer, now() - startedAt, true);
}

export async function runBoundedPowerShellProgramAsync(
  run: Omit<BoundedPowerShellRun, "runner">,
  signal: AbortSignal,
): Promise<BoundedPowerShellResult> {
  const now = run.now ?? ((): number => performance.now());
  const host = windowsPowerShellHost(run.executable);
  refuseSilentHost(run, host);
  const startedAt = now();
  let attempt = programAttempt(run, host);
  let result = await runWindowsProgramCommandAsync(...attempt.invocation, signal);
  signal.throwIfAborted();
  const retry = constrainedRetry(run, host, attempt, result);
  if (retry !== undefined) {
    attempt = retry;
    result = await runWindowsProgramCommandAsync(...attempt.invocation, signal);
    signal.throwIfAborted();
  }
  const elapsedMs = now() - startedAt;
  return concludeRun(host, run, attempt.languageMode, result, elapsedMs, retry !== undefined);
}

function powerShellArguments(program: string): readonly string[] {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodePowerShellProgram(program),
  ];
}

function programInvocation(
  run: Omit<BoundedPowerShellRun, "runner">,
  program: string,
  input: string,
  maxBuffer: number,
): WindowsProgramParameters {
  return [
    run.executable,
    powerShellArguments(program),
    {
      encoding: "utf8",
      env: trustedPowerShellEnvironment(run.executable),
      input,
      maxBuffer,
      shell: false,
      timeout: boundedPowerShellTimeoutMs(run.workTimeoutMs),
      windowsHide: true,
    },
  ];
}

function interpretProgramResult(
  run: Omit<BoundedPowerShellRun, "runner">,
  languageMode: LanguageMode,
  result: WindowsProgramResult,
  elapsedMs: number,
  firstAnswered: boolean,
): BoundedPowerShellResult {
  const durationMs = Math.round(elapsedMs);
  const hostAnswered = firstAnswered || hostWroteMarker(result);
  const report = (outcome: WindowsProgramOutcome, failure?: Error, mode = languageMode): void => {
    const exitCode = failure === undefined ? undefined : result.status;
    emitProgramRun(run.securityLogSink, run.program, outcome, durationMs, mode, {
      failure,
      exitCode,
    });
  };
  const stdout = startedOutput(commandOutputText(result.stdout), languageMode);
  const timedOut = runnerTimedOut(result.error);
  if (stdout === undefined && timedOut) {
    report("host-start-timeout");
    throw new WindowsProgramHostStartError(hostAnswered);
  }
  if (stdout === undefined) {
    const constrained = saysConstrainedLanguage(result);
    const failure = new WindowsProgramNotRunError(
      constrained ? "constrained-language" : "host-ended",
      result.error,
      hostAnswered,
    );
    report("unavailable", failure, constrained ? "constrained" : languageMode);
    throw failure;
  }
  if (timedOut || endedByWatchdog(result.status)) {
    report("work-timeout");
    throw new WindowsProgramWorkTimeoutError();
  }
  report("completed");
  return {
    ...(languageMode === "full" ? { started: true, stdout } : finishedOutput(stdout)),
    languageMode,
    durationMs,
    error: result.error,
    status: result.status,
    stderr: commandOutputText(result.stderr),
  };
}

function finishedOutput(stdout: string): Pick<BoundedPowerShellResult, "started" | "stdout"> {
  const marker = `${WINDOWS_PROGRAM_FINISHED_MARKER}\n`;
  return stdout.endsWith(marker)
    ? { started: true, stdout: stdout.slice(0, -marker.length) }
    : { started: false, stdout: "" };
}
