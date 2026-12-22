// Windows managed roots must remain on a local volume. This intentionally uses the already
// identity-validated inbox PowerShell resolver rather than a candidate-provided helper: evaluation
// archives do not carry the production attestor and an archive must never vouch for its own root.
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts";
import { emitSecurityLogEvent, securityErrorKind, type SecurityLogSink } from "./log-port.js";
import {
  constrainedInputLine,
  kernel32PInvokePrelude,
  runBoundedPowerShellProgram,
  runBoundedPowerShellProgramAsync,
  windowsModuleImport,
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  windowsHostNeverAnswered,
  WindowsProgramWorkTimeoutError,
  type BoundedPowerShellResult,
  type BoundedPowerShellRun,
  type ConstrainedPowerShellProgram,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";
import { resolveWindowsPowerShellExecutable } from "./windows-system-directory.js";

/**
 * The limit on the volume query itself, counted from the program's first statement (#4358). It is
 * what cuts off a query against an unreachable or stalled path. The inbox PowerShell host coming up
 * is bounded separately, see windows-powershell-program.ts.
 */
export const WINDOWS_LOCAL_VOLUME_TIMEOUT_MS = 10_000;
export const WINDOWS_LOCAL_VOLUME_MAX_OUTPUT_BYTES = 256;
const SUCCESS = "KEIKO_LOCAL_VOLUME_OK";

const SECURITY_WINDOWS_LOCAL_VOLUME_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.windows-local-volume.refused",
  category: "security",
  owner: "keiko-security",
  emitter: "windows-local-volume.assertWindowsLocalVolume",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["input", "resolve", "host-start", "verify"],
    },
    verdict: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["not-local", "unverifiable"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["windows-local-volume"],
  proofIds: ["security.windows-local-volume.refused.phase"],
  releaseImpact: "patch",
});

export type WindowsLocalVolumeRunner = WindowsProgramRunner;

/** Hermetic command seam; production callers never supply a locality verdict. */
export interface WindowsLocalVolumeOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly runner?: WindowsLocalVolumeRunner | undefined;
  readonly resolvePowerShell?: (() => string) | undefined;
  /** Hermetic seam for what Node reads about the folder when the host refuses .NET methods. */
  readonly folder?: ((path: string) => WindowsFolderFacts | undefined) | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

// The path is supplied as bounded Base64 standard-input data. Keep this source fixed: interpolating a path into this
// P/Invoke program would turn a root-policy check into a PowerShell command-injection surface.
const QUERY = String.raw`
$encoded = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($encoded) -or $encoded.Length -gt 65536) { exit 1 }
try { $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) } catch { exit 1 }
if ([string]::IsNullOrWhiteSpace($p) -or $p.StartsWith('\\') -or $p.StartsWith('//')) { exit 1 }
$p = [IO.Path]::GetFullPath($p)
while (-not [IO.Directory]::Exists($p)) {
  $parent = [IO.Path]::GetDirectoryName($p)
  if ([string]::IsNullOrEmpty($parent) -or $parent -eq $p) { exit 1 }
  $p = $parent
}
try {
${kernel32PInvokePrelude("KeikoLocalVolume")}  $create = pinvoke 'CreateFileW' ([Microsoft.Win32.SafeHandles.SafeFileHandle]) @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
  $tagInfo = pinvoke 'GetFileInformationByHandleEx' ([bool]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [int], [IntPtr], [uint32])
  $finalName = pinvoke 'GetFinalPathNameByHandleW' ([uint32]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [Text.StringBuilder], [uint32], [uint32])
  $volumePath = pinvoke 'GetVolumePathNameW' ([bool]) @([string], [Text.StringBuilder], [uint32])
  $driveType = pinvoke 'GetDriveTypeW' ([uint32]) @([string])
  $api = $type.CreateType()
  $create = $api.GetMethod('CreateFileW')
  $tagInfo = $api.GetMethod('GetFileInformationByHandleEx')
  $finalName = $api.GetMethod('GetFinalPathNameByHandleW')
  $volumePath = $api.GetMethod('GetVolumePathNameW')
  $driveType = $api.GetMethod('GetDriveTypeW')
  $handle = $create.Invoke($null, @($p, [uint32]0x80, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x2200000, [IntPtr]::Zero))
  if ($handle.IsInvalid) { exit 1 }
  try {
    $tag = [Runtime.InteropServices.Marshal]::AllocHGlobal(8)
    try {
      if (-not $tagInfo.Invoke($null, @($handle, [int]9, $tag, [uint32]8)) -or (([Runtime.InteropServices.Marshal]::ReadInt32($tag, 0) -band 0x400) -ne 0)) { exit 1 }
    } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($tag) }
    $final = [Text.StringBuilder]::new(32768)
    $length = $finalName.Invoke($null, @($handle, $final, [uint32]$final.Capacity, [uint32]0))
    if ($length -eq 0 -or $length -ge $final.Capacity) { exit 1 }
    $canonical = $final.ToString()
    if ($canonical.StartsWith('\\?\')) { $canonical = $canonical.Substring(4) }
    if (-not $canonical.TrimEnd('\').Equals($p.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { exit 1 }
    $volume = [Text.StringBuilder]::new(32768)
    if (-not $volumePath.Invoke($null, @($p, $volume, [uint32]$volume.Capacity))) { exit 1 }
    $kind = $driveType.Invoke($null, @($volume.ToString()))
    if ($kind -ne 2 -and $kind -ne 3 -and $kind -ne 6) { exit 1 }
    [Console]::Out.Write('KEIKO_LOCAL_VOLUME_OK')
  } finally { $handle.Dispose() }
} catch { exit 1 }`;

// The same question where the host refuses .NET methods. The first input line is the drive; the others
// are the folder and every folder above it, deepest first. Windows names the kind of the drive before
// anything is opened, then the attributes of the nearest folder that exists, then the kind and serial
// number of every volume. Node asks the rest about that one folder, see `assertLocalByVolume`.
const CONSTRAINED = {
  preparation: windowsModuleImport("Microsoft.PowerShell.Management"),
  source: String.raw`$drive = ''
$local = $false
$index = -1
foreach ($line in $input) {
  $text = decode $line
  if ($drive -eq '') {
    if ($text -notmatch '^[A-Za-z]:$') { exit 1 }
    $drive = $text
    Microsoft.PowerShell.Management\Get-WmiObject -Class Win32_LogicalDisk -Filter "DeviceID='$drive'" -ErrorAction Stop | ForEach-Object {
      'D|' + $_.DriveType + '|' + $_.VolumeSerialNumber
      $local = 2, 3, 6 -contains $_.DriveType
    }
    continue
  }
  if (-not $local) { break }
  $index += 1
  $folder = Microsoft.PowerShell.Management\Get-Item -LiteralPath $text -Force -ErrorAction SilentlyContinue
  if ($folder.PSIsContainer) { "F|$index|" + [int]$folder.Attributes; break }
}
if ($local) {
  try { Microsoft.PowerShell.Management\Get-WmiObject -Class Win32_Volume -ErrorAction Stop | ForEach-Object { 'V|' + $_.DriveType + '|' + $_.SerialNumber } } catch { 'V|unavailable' }
}`,
  maxOutputBytes: 64 * 1024,
};
// GetDriveType: removable, fixed, RAM disk.
const LOCAL_DRIVE_TYPES: ReadonlySet<string> = new Set(["2", "3", "6"]);
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;

/** The nearest existing folder at or above a path, as Node sees it. */
export interface WindowsFolderFacts {
  readonly path: string;
  /** The path Windows resolves the opened folder to. */
  readonly finalPath: string;
  /** Whether `path` or a folder above it is a link. */
  readonly linked: boolean;
  readonly volumeSerial: bigint;
}

/** `path` and every folder above it, deepest first. */
function foldersUpwards(path: string): readonly string[] {
  const folders = [win32Path.normalize(path)];
  for (let at = folders[0] ?? ""; win32Path.dirname(at) !== at; at = win32Path.dirname(at)) {
    folders.push(win32Path.dirname(at));
  }
  return folders;
}

function nearestFolder(path: string): WindowsFolderFacts | undefined {
  for (const at of foldersUpwards(path)) {
    const facts = statSync(at, { bigint: true, throwIfNoEntry: false });
    if (facts?.isDirectory() !== true) continue;
    return {
      path: at,
      finalPath: realpathSync.native(at),
      linked: foldersUpwards(at).some((folder) => lstatSync(folder).isSymbolicLink()),
      volumeSerial: facts.dev,
    };
  }
  return undefined;
}

function driveOf(path: string): string {
  return /^[A-Za-z]:(?=[\\/])/u.exec(path)?.[0] ?? "";
}

function constrainedProgram(path: string): ConstrainedPowerShellProgram {
  // A path without a drive letter is a share or a device, and nothing is asked about it.
  if (driveOf(path) === "") throw new Error(NOT_LOCAL_MESSAGE);
  const lines = [driveOf(path), ...foldersUpwards(path)];
  return { ...CONSTRAINED, input: lines.map(constrainedInputLine).join("") };
}

/** The path without its trailing separators, in one letter case. */
function comparable(path: string): string {
  let end = path.length;
  while (path.endsWith("\\", end)) end -= 1;
  return path.slice(0, end).toLowerCase();
}

/** Whether the opened folder is the one its path names, and not one that a link leads to. */
function namesItself({ path, finalPath, linked }: WindowsFolderFacts): boolean {
  if (comparable(path) === comparable(finalPath)) return true;
  // `C:\Users\MARIAM~1` is the same folder as `C:\Users\Maria Muster`.
  const sameDrive = driveOf(path).toLowerCase() === driveOf(finalPath).toLowerCase();
  return path.includes("~") && sameDrive && !linked;
}

interface ReportedVolume {
  readonly source: "drive" | "volume";
  readonly local: boolean;
  readonly serial: bigint;
}

// One is printed as hexadecimal text, the other as a decimal number.
function reportedVolume(line: string): readonly ReportedVolume[] {
  const drive = /^D\|(\d{1,2})\|([0-9A-Fa-f]{0,8})$/u.exec(line);
  const volume = /^V\|(\d{0,2})\|(\d{0,10})$/u.exec(line);
  const [, type, serial = ""] = drive ?? volume ?? [];
  if (type === undefined) return [];
  const digits = drive === null ? serial : `0x${serial}`;
  return [
    {
      source: drive === null ? "volume" : "drive",
      local: LOCAL_DRIVE_TYPES.has(type),
      // A drive or volume without a medium or a file system has no number.
      serial: serial === "" ? -1n : BigInt(digits),
    },
  ];
}

type FolderReader = NonNullable<WindowsLocalVolumeOptions["folder"]>;

/** The folder Windows reported, once Node sees the same one and it is no link of any kind. */
function reportedFolder(
  lines: readonly string[],
  path: string,
  read: FolderReader,
): WindowsFolderFacts {
  const [, index, attributes] = lines
    .map((line) => /^F\|(\d{1,5})\|(\d{1,10})$/u.exec(line))
    .find((found) => found !== null) ?? [undefined];
  if (index === undefined) throw new Error(NOT_LOCAL_MESSAGE);
  if ((Number(attributes) & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) throw new Error(NOT_LOCAL_MESSAGE);
  let facts: WindowsFolderFacts | undefined;
  try {
    facts = read(path);
  } catch (error) {
    throw new WindowsLocalVolumeUnansweredError(error);
  }
  if (facts === undefined || facts.path !== foldersUpwards(path)[Number(index)]) {
    throw new WindowsLocalVolumeUnansweredError();
  }
  if (!namesItself(facts)) throw new Error(NOT_LOCAL_MESSAGE);
  return facts;
}

/**
 * The constrained answer. The drive is judged first and the folder's attributes second, so Node never
 * opens a folder on a network drive or one that is itself a link. It does follow a link further up to
 * learn the final path, which then differs and refuses the folder, as for a substituted drive. The
 * volume that holds the folder must be of a local kind. Two volumes with one serial number must both be
 * local.
 */
function assertLocalByVolume(stdout: string, path: string, read: FolderReader): void {
  const lines = stdout.trimEnd().split("\n");
  const volumes = lines.flatMap(reportedVolume);
  // Every line must be understood: one that is not could be the answer that denies.
  const unread = lines.filter((line) => !/^(?:F\|.*|V\|unavailable|)$/u.test(line));
  if (unread.length !== volumes.length) throw new WindowsLocalVolumeUnansweredError();
  const drives = volumes.filter(({ source }) => source === "drive");
  if (drives.length === 0 || !drives.every(({ local }) => local)) {
    throw new Error(NOT_LOCAL_MESSAGE);
  }
  const serial = reportedFolder(lines, path, read).volumeSerial & 0xffffffffn;
  const holding = volumes.filter((volume) => volume.serial === serial);
  if (holding.length === 0) throw unknownVolume(lines, drives);
  if (!holding.every(({ local }) => local)) throw new Error(NOT_LOCAL_MESSAGE);
}

/** No listed volume holds the folder: final only when Windows could name all of them. */
function unknownVolume(lines: readonly string[], drives: readonly ReportedVolume[]): Error {
  const complete = !lines.includes("V|unavailable") && drives.every(({ serial }) => serial >= 0n);
  return complete ? new Error(NOT_LOCAL_MESSAGE) : new WindowsLocalVolumeUnansweredError();
}

function assertUsablePath(path: string): void {
  if (path.length === 0 || /[\0\r\n]/u.test(path)) {
    throw new Error("Windows managed root locality is unavailable");
  }
}

function commandFailed(result: BoundedPowerShellResult): boolean {
  return [
    !result.started,
    result.error !== undefined,
    result.status !== 0,
    result.stderr !== "",
    result.stdout !== SUCCESS,
  ].some(Boolean);
}

export type WindowsLocalVolumePhase = "input" | "resolve" | "host-start" | "verify";

/**
 * What a refusal says about the folder. `not-local`: the query ran to its answer and denied it, or
 * the input can never be accepted. `unverifiable`: nothing was learned about the volume, because
 * Windows PowerShell could not be resolved, did not start in time or never ran the query, or because
 * the query was ended, did not finish in time or gave no clear answer. Both deny; only the second one
 * can pass later, after a restart of Keiko where Windows PowerShell never answered. `windowsProgramDidNotRun` tells the two groups of causes apart.
 */
export type WindowsLocalVolumeVerdict = "not-local" | "unverifiable";

/**
 * A refusal of the check in the `input`, `host-start` and `verify` phases. The message and the
 * cause are those of the refusal itself. A `resolve`-phase failure keeps its own error class (the
 * launcher matches it), and `windowsLocalVolumeVerdict` reads it as `unverifiable`.
 */
export class WindowsLocalVolumeError extends Error {
  readonly verdict: WindowsLocalVolumeVerdict;
  readonly phase: WindowsLocalVolumePhase;

  constructor(
    message: string,
    verdict: WindowsLocalVolumeVerdict,
    phase: WindowsLocalVolumePhase,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "WindowsLocalVolumeError";
    this.verdict = verdict;
    this.phase = phase;
  }
}

/** The verdict of any error a caller caught around the check; a foreign error learned nothing. */
export function windowsLocalVolumeVerdict(error: unknown): WindowsLocalVolumeVerdict {
  return error instanceof WindowsLocalVolumeError ? error.verdict : "unverifiable";
}

// The query ran without a usable answer: it was ended early, Windows could not name every volume, or
// Node sees the folder differently. Nothing about the volume was learned.
class WindowsLocalVolumeUnansweredError extends Error {
  public override readonly name = "WindowsLocalVolumeUnansweredError";
  public readonly code = "query-unanswered";
  public constructor(cause?: unknown) {
    super(
      "Windows managed root could not be verified as a local volume: the check got no clear answer",
      { cause },
    );
  }
}

/** An optional caller may give up the operation that required this proof. This never establishes
 * volume locality, and a host that identified itself must answer. */
export function windowsLocalVolumeProgramDidNotStart(error: unknown): boolean {
  return error instanceof WindowsLocalVolumeError && windowsHostNeverAnswered(error);
}

function learnedNothing(error: unknown): boolean {
  return (
    error instanceof WindowsProgramWorkTimeoutError ||
    error instanceof WindowsProgramNotRunError ||
    error instanceof WindowsLocalVolumeUnansweredError
  );
}

function refusalVerdict(phase: WindowsLocalVolumePhase, error: unknown): WindowsLocalVolumeVerdict {
  if (phase === "resolve" || phase === "host-start") return "unverifiable";
  return learnedNothing(error) ? "unverifiable" : "not-local";
}

function localVolumeErrorKind(
  phase: WindowsLocalVolumePhase,
  error: unknown,
): ActivityLogErrorKind {
  if (phase === "input") return "invalid-request";
  if (phase === "resolve") return "unavailable";
  if (phase === "host-start" || error instanceof WindowsProgramWorkTimeoutError) return "timeout";
  return learnedNothing(error) ? "unavailable" : "unsafe-target";
}

// Every message keeps "local volume": the launcher prints them, and a person must be able to tell a
// volume that is not local from a check that could not be made.
const HOST_START_MESSAGE =
  "Windows managed root could not be verified as a local volume: Windows PowerShell did not start in time";
const NOT_RUN_MESSAGE =
  "Windows managed root could not be verified as a local volume: the check did not run";
const WORK_TIMEOUT_MESSAGE =
  "Windows managed root could not be verified as a local volume: the check did not finish in time";
const NOT_LOCAL_MESSAGE = "Windows managed root must be on a local volume";

function refusalMessage(error: unknown): string {
  if (error instanceof WindowsProgramHostStartError) return HOST_START_MESSAGE;
  if (error instanceof WindowsProgramNotRunError) return NOT_RUN_MESSAGE;
  if (error instanceof WindowsProgramWorkTimeoutError) return WORK_TIMEOUT_MESSAGE;
  return error instanceof Error ? error.message : NOT_LOCAL_MESSAGE;
}

function reportLocalVolumeRefusal(
  sink: SecurityLogSink | undefined,
  detected: WindowsLocalVolumePhase,
  error: unknown,
): never {
  // The host never reached the program: nothing about the volume was learned.
  const phase = error instanceof WindowsProgramHostStartError ? "host-start" : detected;
  const verdict = refusalVerdict(phase, error);
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_WINDOWS_LOCAL_VOLUME_REFUSED_OPERATION,
      { level: "error", errorKind: localVolumeErrorKind(phase, error) },
      { failureKind: securityErrorKind(error), phase, verdict },
    ),
  );
  // The resolver's own error classes are matched by the launcher (its "trusted helper
  // unavailable" handling); they keep their identity. Nothing about the volume was learned.
  if (phase === "resolve") throw error;
  throw new WindowsLocalVolumeError(refusalMessage(error), verdict, phase, error);
}

function localVolumeProgram(
  path: string,
  executable: string,
  options: WindowsLocalVolumeOptions,
): Omit<BoundedPowerShellRun, "runner"> {
  return {
    program: "local-volume",
    executable,
    source: QUERY,
    input: `${Buffer.from(path, "utf8").toString("base64")}\n`,
    workTimeoutMs: WINDOWS_LOCAL_VOLUME_TIMEOUT_MS,
    maxOutputBytes: WINDOWS_LOCAL_VOLUME_MAX_OUTPUT_BYTES,
    constrained: () => constrainedProgram(path),
    securityLogSink: options.securityLogSink,
  };
}

function assertVerifiedLocalVolume(
  result: BoundedPowerShellResult,
  path: string,
  options: Pick<WindowsLocalVolumeOptions, "folder">,
): void {
  if (!result.started || result.error !== undefined || result.status === null) {
    throw new WindowsLocalVolumeUnansweredError(result.error);
  }
  if (result.languageMode === "constrained") {
    if (result.status !== 0) throw new WindowsLocalVolumeUnansweredError();
    assertLocalByVolume(result.stdout, path, options.folder ?? nearestFolder);
    return;
  }
  if (commandFailed(result)) throw new Error(NOT_LOCAL_MESSAGE);
}

export function assertWindowsLocalVolume(
  path: string,
  options: WindowsLocalVolumeOptions = {},
): void {
  if ((options.platform ?? process.platform) !== "win32") return;
  let phase: WindowsLocalVolumePhase = "input";
  try {
    assertUsablePath(path);
    phase = "resolve";
    const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
    phase = "verify";
    assertVerifiedLocalVolume(
      runBoundedPowerShellProgram({
        ...localVolumeProgram(path, executable, options),
        runner: options.runner ?? spawnSync,
      }),
      path,
      options,
    );
  } catch (error) {
    reportLocalVolumeRefusal(options.securityLogSink, phase, error);
  }
}

export async function assertWindowsLocalVolumeAsync(
  path: string,
  signal: AbortSignal,
  options: Omit<WindowsLocalVolumeOptions, "runner"> = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return;
  signal.throwIfAborted();
  let phase: WindowsLocalVolumePhase = "input";
  try {
    assertUsablePath(path);
    phase = "resolve";
    const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
    phase = "verify";
    assertVerifiedLocalVolume(
      await runBoundedPowerShellProgramAsync(localVolumeProgram(path, executable, options), signal),
      path,
      options,
    );
  } catch (error) {
    signal.throwIfAborted();
    reportLocalVolumeRefusal(options.securityLogSink, phase, error);
  }
}

// Folders a passive read has seen pass, by their exact spelling, for the life of this process.
const REMEMBERED_LOCAL_VOLUMES = new Set<string>();

/**
 * The same check for PASSIVE reads only: the update pre-report, which answers whether an update is
 * available and how it could be installed. A folder that passed once is not asked again in this
 * process, because each check runs Windows PowerShell and blocks its caller for as long as that
 * takes. Only
 * a pass is remembered; a refusal of either verdict is asked again every time.
 *
 * Nothing that ACTS on the verdict may call this: the launcher's root policy, the update session
 * and the start of the portable coding runtime call `assertWindowsLocalVolume`, which neither reads
 * nor writes this memory.
 */
export function assertWindowsLocalVolumeForPassiveRead(
  path: string,
  options: WindowsLocalVolumeOptions = {},
): void {
  if ((options.platform ?? process.platform) !== "win32") return;
  if (REMEMBERED_LOCAL_VOLUMES.has(path)) return;
  assertWindowsLocalVolume(path, options);
  REMEMBERED_LOCAL_VOLUMES.add(path);
}

/** Test seam: a process forgets nothing on its own. */
export function forgetRememberedWindowsLocalVolumesForTest(): void {
  REMEMBERED_LOCAL_VOLUMES.clear();
}
