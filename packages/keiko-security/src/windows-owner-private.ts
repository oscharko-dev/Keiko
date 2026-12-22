// Windows has no POSIX owner or mode bits worth trusting: Node reports 0o666 for every writable file
// and no uid. "Owner-private" is therefore answered from the file's own security descriptor (#4068,
// owner decision). Like windows-local-volume.ts this uses the identity-validated inbox PowerShell,
// never a candidate-provided helper. The program only gathers facts from ONE handle per file —
// opened without following a reparse point — and the decision lives in
// windows-security-descriptor.ts. The caller binds those facts to its own open descriptor by volume
// serial and file index, so a file swapped after the inspection is refused, not read.
import { spawnSync } from "node:child_process";
import { win32 as win32Path } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  windowsCreationUnavailable,
  windowsHostResourcesExhausted,
} from "./windows-process-creation.js";
import { emitSecurityLogEvent, securityErrorKind, type SecurityLogSink } from "./log-port.js";
import {
  evaluateWindowsDirectorySecurityDescriptor,
  evaluateWindowsSecurityDescriptor,
  type WindowsDescriptorPrincipal,
  type WindowsDirectoryForeignAccess,
  type WindowsForeignAccess,
  type WindowsOwnerPrivateRefusal,
} from "./windows-security-descriptor.js";
import {
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemBinary,
} from "./windows-system-directory.js";
import type { WindowsLocalVolumeRunner } from "./windows-local-volume.js";
import {
  commandOutputText,
  WindowsProgramHostStartError,
  kernel32PInvokePrelude,
  runBoundedPowerShellProgram,
  runBoundedPowerShellProgramAsync,
  runWindowsProgramCommandAsync,
  type BoundedPowerShellResult,
  type BoundedPowerShellRun,
} from "./windows-powershell-program.js";

export const WINDOWS_OWNER_PRIVATE_TIMEOUT_MS = 20_000;
export const WINDOWS_OWNER_PRIVATE_MAX_FILES = 4_096;
const MAX_PATH_CHARS = 32_767;
// One header line plus, per file, a bounded fact line (attributes, identity, Base64 descriptor).
const MAX_LINE_BYTES = 96 * 1024;
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const SID = /^S-1-\d+(?:-\d+){1,15}$/u;

const SECURITY_WINDOWS_OWNER_PRIVATE_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.windows-owner-private.refused",
  category: "security",
  owner: "keiko-security",
  emitter: "windows-owner-private.inspectWindowsOwnerPrivateFiles",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["input", "resolve", "inspect", "protect"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["windows-owner-private"],
  proofIds: ["security.windows-owner-private.refused.phase"],
  releaseImpact: "patch",
});

/** What one handle reported, or that no handle could be opened and inspected. */
export type WindowsOwnerPrivateFacts =
  | {
      readonly kind: "facts";
      readonly attributes: number;
      readonly volumeSerial: bigint;
      readonly fileIndex: bigint;
      readonly links: number;
      readonly descriptor: Uint8Array;
    }
  | { readonly kind: "unavailable" };

export interface WindowsOwnerPrivateInspection {
  readonly principal: WindowsDescriptorPrincipal;
  /** In the order of the requested paths. */
  readonly files: readonly WindowsOwnerPrivateFacts[];
}

/** Node's own view of the descriptor it opened: `fstatSync(fd, { bigint: true })`. */
export interface WindowsOpenedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export type WindowsOwnerPrivateVerdict =
  | { readonly kind: "owner-private" }
  | {
      readonly kind: "refused";
      readonly reason:
        | WindowsOwnerPrivateRefusal
        | "unavailable"
        | "not-regular-file"
        | "not-directory"
        | "replaced";
    };

export interface WindowsOwnerPrivateOptions {
  readonly runner?: WindowsLocalVolumeRunner | undefined;
  readonly resolvePowerShell?: (() => string) | undefined;
  /** Required: the refusal and slow-run lines of the DACL tools go here. A seam passes the null sink. */
  readonly securityLogSink: SecurityLogSink;
}

export interface WindowsOwnerPrivateProtectOptions {
  readonly runner?: WindowsLocalVolumeRunner | undefined;
  /** Resolves a bare System32 binary name (`whoami.exe`, `icacls.exe`). */
  readonly resolveSystemBinary?: ((name: string) => string) | undefined;
  /** Required: the refusal and slow-run lines of the DACL tools go here. A seam passes the null sink. */
  readonly securityLogSink: SecurityLogSink;
  /**
   * For a directory: its entries are inheritable, so every file and directory later created below
   * it is owner-private too, and an inheritable grant later added to the directory still reaches
   * them (#4068: a confined run's own state directory).
   */
  readonly inheritToChildren?: boolean | undefined;
}

// Paths arrive as Base64 lines on standard input, so no path is ever interpolated into this fixed
// program. Failures are reported as a bare "E|<index>": no exception text leaves the program.
// The handle is opened without following a reparse point (FILE_FLAG_OPEN_REPARSE_POINT) and with
// FILE_FLAG_BACKUP_SEMANTICS, which Windows requires to open a DIRECTORY at all (#4358: the secret
// vault's directory is inspected too). The flag grants nothing by itself: it only bypasses access
// checks for a token whose backup privilege is ENABLED, and no Keiko process enables it.
const QUERY = String.raw`
try {
${kernel32PInvokePrelude("KeikoOwnerPrivate")}  $null = pinvoke 'CreateFileW' ([Microsoft.Win32.SafeHandles.SafeFileHandle]) @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
  $null = pinvoke 'GetFileInformationByHandle' ([bool]) @([Microsoft.Win32.SafeHandles.SafeFileHandle], [IntPtr])
  $api = $type.CreateType()
  $create = $api.GetMethod('CreateFileW')
  $info = $api.GetMethod('GetFileInformationByHandle')
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  [Console]::Out.Write('P|' + $id.User.Value + '|' + $id.Owner.Value + [char]10)
} catch { exit 1 }
function u32($v) { return [BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$v), 0) }
$index = 0
while ($true) {
  $line = [Console]::In.ReadLine()
  if ([string]::IsNullOrEmpty($line)) { break }
  if ($index -ge 4096 -or $line.Length -gt 65536) { exit 1 }
  $out = "E|$index"
  try {
    $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    if ($p.StartsWith('\\') -or $p.StartsWith('//')) { throw 'unsupported' }
    $h = $create.Invoke($null, @($p, [uint32]0x20080, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero))
    if ($h.IsInvalid) { throw 'open' }
    try {
      $buf = [Runtime.InteropServices.Marshal]::AllocHGlobal(52)
      try {
        if (-not $info.Invoke($null, @($h, $buf))) { throw 'info' }
        $fields = @(0, 28, 40, 44, 48) | ForEach-Object { u32 ([Runtime.InteropServices.Marshal]::ReadInt32($buf, $_)) }
      } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }
      $stream = [IO.FileStream]::new($h, [IO.FileAccess]::Read)
      $sd = $stream.GetAccessControl().GetSecurityDescriptorBinaryForm()
      $out = "F|$index|" + ($fields -join '|') + '|' + [Convert]::ToBase64String($sd)
    } finally { $h.Dispose() }
  } catch { $out = "E|$index" }
  [Console]::Out.Write($out + [char]10)
  $index += 1
}`;

// `<SystemRoot>\System32\<name>.exe`, as resolveWindowsSystemBinary returns it.
function systemBinaryEnvironment(executable: string): NodeJS.ProcessEnv {
  const root = win32Path.dirname(win32Path.dirname(executable));
  return { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) };
}

// icacls expands `*` and `?` as wildcards, so a path holding one could change the DACL of siblings;
// the others are invalid in a Windows file name and never name a file Keiko wrote.
const ICACLS_WILDCARD_OR_INVALID = /[*?"<>|]/u;

// Only local drive paths are inspected; UNC shares and device namespaces stay refused here, as in
// the shared isLocalAbsolutePath contract.
function assertInspectablePaths(paths: readonly string[]): void {
  const usable = paths.every(
    (path) =>
      path.length > 0 &&
      path.length <= MAX_PATH_CHARS &&
      !/[\0\r\n]/u.test(path) &&
      !ICACLS_WILDCARD_OR_INVALID.test(path) &&
      /^[A-Za-z]:[\\/]/u.test(path),
  );
  if (!usable || paths.length > WINDOWS_OWNER_PRIVATE_MAX_FILES) {
    throw new TypeError("windows-owner-private-input-invalid");
  }
}

function parsePrincipal(line: string | undefined): WindowsDescriptorPrincipal {
  const [tag, userSid, tokenOwnerSid, ...rest] = (line ?? "").split("|");
  if (tag !== "P" || rest.length > 0 || userSid === undefined || tokenOwnerSid === undefined) {
    throw new Error("windows-owner-private-output-invalid");
  }
  if (!SID.test(userSid) || !SID.test(tokenOwnerSid)) {
    throw new Error("windows-owner-private-output-invalid");
  }
  return { userSid, tokenOwnerSid };
}

function unsigned(value: string | undefined): bigint {
  if (value === undefined || !/^\d{1,10}$/u.test(value)) {
    throw new Error("windows-owner-private-output-invalid");
  }
  const parsed = BigInt(value);
  if (parsed > 0xffffffffn) throw new Error("windows-owner-private-output-invalid");
  return parsed;
}

function parseFacts(line: string | undefined, index: number): WindowsOwnerPrivateFacts {
  const fields = (line ?? "").split("|");
  if (fields.length === 2 && fields[0] === "E" && fields[1] === String(index)) {
    return { kind: "unavailable" };
  }
  const [tag, at, attributes, serial, links, high, low, descriptor, ...rest] = fields;
  if (tag !== "F" || at !== String(index) || rest.length > 0 || descriptor === undefined) {
    throw new Error("windows-owner-private-output-invalid");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(descriptor)) {
    throw new Error("windows-owner-private-output-invalid");
  }
  return {
    kind: "facts",
    attributes: Number(unsigned(attributes)),
    volumeSerial: unsigned(serial),
    links: Number(unsigned(links)),
    fileIndex: (unsigned(high) << 32n) | unsigned(low),
    descriptor: new Uint8Array(Buffer.from(descriptor, "base64")),
  };
}

function parseInspection(stdout: string, count: number): WindowsOwnerPrivateInspection {
  const lines = stdout.split("\n");
  if (lines.at(-1) !== "" || lines.length !== count + 2) {
    throw new Error("windows-owner-private-output-invalid");
  }
  const principal = parsePrincipal(lines[0]);
  const files = Array.from({ length: count }, (_, index) => parseFacts(lines[index + 1], index));
  return { principal, files };
}

function ownerPrivateProgram(
  paths: readonly string[],
  executable: string,
  securityLogSink: SecurityLogSink | undefined,
): Omit<BoundedPowerShellRun, "runner"> {
  const input = paths.map((path) => `${Buffer.from(path, "utf8").toString("base64")}\n`).join("");
  // The limit bounds the inspection's own work; the host start is bounded separately (#4358).
  return {
    program: "owner-private",
    executable,
    source: QUERY,
    input: `${input}\n`,
    workTimeoutMs: WINDOWS_OWNER_PRIVATE_TIMEOUT_MS,
    maxOutputBytes: MAX_LINE_BYTES * (paths.length + 1),
    securityLogSink,
  };
}

class OwnerInspectionNotStarted extends Error {}

/** A missing program cannot supply ownership facts. Keep explicit denials,
 * invalid responses and timeouts after the start marker distinct. */
export function windowsOwnerInspectionDidNotStart(error: unknown): boolean {
  return (
    error instanceof OwnerInspectionNotStarted || error instanceof WindowsProgramHostStartError
  );
}

function inspectProgramResult(
  result: BoundedPowerShellResult,
  count: number,
): WindowsOwnerPrivateInspection {
  if (!result.started && !windowsHostResourcesExhausted(result.error))
    throw new OwnerInspectionNotStarted("windows-owner-private-unavailable");
  const failed = [result.error !== undefined, result.status !== 0, result.stderr !== ""];
  if (failed.some(Boolean)) throw new Error("windows-owner-private-unavailable");
  return parseInspection(result.stdout, count);
}

type OwnerPrivatePhase = "input" | "resolve" | "inspect" | "protect";

function reportPrivateRefusal(
  options: Pick<WindowsOwnerPrivateOptions, "securityLogSink">,
  phase: OwnerPrivatePhase,
  error: unknown,
): never {
  emitSecurityLogEvent(
    options.securityLogSink,
    activityLogEvent(
      SECURITY_WINDOWS_OWNER_PRIVATE_REFUSED_OPERATION,
      { level: "error", errorKind: phase === "input" ? "invalid-request" : "unavailable" },
      { failureKind: securityErrorKind(error), phase },
    ),
  );
  if (phase === "inspect" && windowsCreationUnavailable(error, "spawn-call"))
    throw new OwnerInspectionNotStarted("windows-owner-private-unavailable", { cause: error });
  throw error;
}

/**
 * Inspects every path through one PowerShell process. Throws (after a body-free security event)
 * when the inspection itself is unavailable; a single file that cannot be opened and inspected is
 * reported as `unavailable` and must be refused by the caller.
 */
export function inspectWindowsOwnerPrivateFiles(
  paths: readonly string[],
  options: WindowsOwnerPrivateOptions,
): WindowsOwnerPrivateInspection {
  let phase: OwnerPrivatePhase = "input";
  try {
    assertInspectablePaths(paths);
    phase = "resolve";
    const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
    phase = "inspect";
    return inspectProgramResult(
      runBoundedPowerShellProgram({
        ...ownerPrivateProgram(paths, executable, options.securityLogSink),
        runner: options.runner ?? spawnSync,
      }),
      paths.length,
    );
  } catch (error) {
    return reportPrivateRefusal(options, phase, error);
  }
}

export async function inspectWindowsOwnerPrivateFilesAsync(
  paths: readonly string[],
  options: Omit<WindowsOwnerPrivateOptions, "runner">,
  signal: AbortSignal,
): Promise<WindowsOwnerPrivateInspection> {
  signal.throwIfAborted();
  let phase: OwnerPrivatePhase = "input";
  try {
    assertInspectablePaths(paths);
    phase = "resolve";
    const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable();
    phase = "inspect";
    const result = await runBoundedPowerShellProgramAsync(
      ownerPrivateProgram(paths, executable, options.securityLogSink),
      signal,
    );
    return inspectProgramResult(result, paths.length);
  } catch (error) {
    signal.throwIfAborted();
    return reportPrivateRefusal(options, phase, error);
  }
}

function systemBinaryOptions(executable: string): Parameters<WindowsLocalVolumeRunner>[2] {
  return {
    encoding: "utf8",
    env: systemBinaryEnvironment(executable),
    input: "",
    maxBuffer: MAX_LINE_BYTES,
    shell: false,
    timeout: WINDOWS_OWNER_PRIVATE_TIMEOUT_MS,
    windowsHide: true,
  };
}

function acceptedSystemCommand(result: ReturnType<WindowsLocalVolumeRunner>): string {
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("windows-owner-private-protect-failed");
  }
  return commandOutputText(result.stdout);
}

function runSystemBinary(
  runner: WindowsLocalVolumeRunner,
  executable: string,
  args: readonly string[],
): string {
  return acceptedSystemCommand(runner(executable, args, systemBinaryOptions(executable)));
}

async function runSystemBinaryAsync(
  executable: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const result = await runWindowsProgramCommandAsync(
    executable,
    args,
    systemBinaryOptions(executable),
    signal,
  );
  signal.throwIfAborted();
  return acceptedSystemCommand(result);
}

const CURRENT_USER_ARGUMENTS = ["/user", "/fo", "csv", "/nh"] as const;

// whoami's CSV row ends with the SID, which is never localized; the account name is ignored.
function currentUserSid(output: string): string {
  const sid = /"(S-1-\d+(?:-\d+){1,15})"$/u.exec(output.trim())?.[1];
  if (sid === undefined) throw new Error("windows-owner-private-protect-failed");
  return sid;
}

function ownerPrivateGrantArguments(
  path: string,
  sid: string,
  inheritToChildren: boolean | undefined,
): readonly string[] {
  const access = inheritToChildren === true ? "(OI)(CI)(F)" : "(F)";
  return [
    path,
    "/inheritance:r",
    "/grant:r",
    `*${sid}:${access}`,
    `*S-1-5-18:${access}`,
    `*S-1-5-32-544:${access}`,
  ];
}

/**
 * Replaces the DACL of a file or directory with a protected one granting full control to the current
 * user, SYSTEM and Administrators only, so a private path Keiko writes does not inherit a profile or
 * drive ACL that lets other accounts reach it. icacls receives SIDs only and is judged by its exit
 * status. Callers protect a path they just created in their own directory and still verify a file on
 * read. A directory's new DACL is not inheritable, so each file below it is protected itself, unless
 * the caller asks for `inheritToChildren`.
 */
export function protectWindowsOwnerPrivateFile(
  path: string,
  options: WindowsOwnerPrivateProtectOptions,
): void {
  changeWindowsDacl(path, options, ["whoami.exe", "icacls.exe"], (binary, runner) => {
    const sid = currentUserSid(
      runSystemBinary(runner, binary("whoami.exe"), CURRENT_USER_ARGUMENTS),
    );
    const icacls = binary("icacls.exe");
    // /reset first drops explicit entries, which /grant:r alone would keep for other principals.
    // Between the two calls the path inherits its parent's DACL; callers protect a path they just
    // created in their own directory, so that window grants nothing beyond the parent's own entries.
    runSystemBinary(runner, icacls, [path, "/reset"]);
    runSystemBinary(
      runner,
      icacls,
      ownerPrivateGrantArguments(path, sid, options.inheritToChildren),
    );
  });
}

export async function protectWindowsOwnerPrivateFileAsync(
  path: string,
  options: Omit<WindowsOwnerPrivateProtectOptions, "runner">,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let phase: OwnerPrivatePhase = "input";
  try {
    assertInspectablePaths([path]);
    phase = "resolve";
    const resolve = options.resolveSystemBinary ?? resolveWindowsSystemBinary;
    const whoami = resolve("whoami.exe");
    const icacls = resolve("icacls.exe");
    phase = "protect";
    const sid = currentUserSid(await runSystemBinaryAsync(whoami, CURRENT_USER_ARGUMENTS, signal));
    await runSystemBinaryAsync(icacls, [path, "/reset"], signal);
    await runSystemBinaryAsync(
      icacls,
      ownerPrivateGrantArguments(path, sid, options.inheritToChildren),
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    reportPrivateRefusal(options, phase, error);
  }
}

/**
 * Drops a path's explicit entries and protection, so it inherits its parent's DACL again (#4068).
 * Callers use it only below a directory they made owner-private with `inheritToChildren`: the path
 * is then exactly as private as that directory, and an inheritable grant added there later reaches
 * it, which a protected DACL would block.
 */
export function inheritWindowsParentDacl(
  path: string,
  options: WindowsOwnerPrivateProtectOptions,
): void {
  changeWindowsDacl(path, options, ["icacls.exe"], (binary, runner) => {
    runSystemBinary(runner, binary("icacls.exe"), [path, "/reset"]);
  });
}

// One shape for every DACL change: the path is checked, the System32 binaries are resolved, and a
// refusal at any step is logged body-free with that step before it propagates.
function changeWindowsDacl(
  path: string,
  options: WindowsOwnerPrivateProtectOptions,
  binaries: readonly string[],
  change: (binary: (name: string) => string, runner: WindowsLocalVolumeRunner) => void,
): void {
  let phase: OwnerPrivatePhase = "input";
  try {
    assertInspectablePaths([path]);
    phase = "resolve";
    const resolve =
      options.resolveSystemBinary ?? ((name: string): string => resolveWindowsSystemBinary(name));
    const resolved = new Map(binaries.map((name) => [name, resolve(name)]));
    phase = "protect";
    change((name) => {
      const binary = resolved.get(name);
      if (binary === undefined) throw new Error("windows-owner-private-protect-failed");
      return binary;
    }, options.runner ?? spawnSync);
  } catch (error) {
    reportPrivateRefusal(options, phase, error);
  }
}

/**
 * The verdict for one file the caller has OPENED: its own descriptor must be the very object that
 * was inspected (same volume serial and file index), a regular file and not a reparse point, and
 * its security descriptor must satisfy the owner-private policy. `foreignAccess` selects the
 * integrity policy (default) or the confidentiality policy of secret material.
 */
export function windowsOwnerPrivateVerdict(
  facts: WindowsOwnerPrivateFacts,
  principal: WindowsDescriptorPrincipal,
  opened: WindowsOpenedFileIdentity,
  foreignAccess: WindowsForeignAccess = "read",
): WindowsOwnerPrivateVerdict {
  if (facts.kind === "unavailable") return { kind: "refused", reason: "unavailable" };
  const linkOrDirectory = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT;
  if ((facts.attributes & linkOrDirectory) !== 0) {
    return { kind: "refused", reason: "not-regular-file" };
  }
  if (facts.volumeSerial !== opened.dev || facts.fileIndex !== opened.ino) {
    return { kind: "refused", reason: "replaced" };
  }
  return evaluateWindowsSecurityDescriptor(facts.descriptor, principal, foreignAccess);
}

/**
 * The verdict for one DIRECTORY (#4358: the secret vault's directory). Node cannot hold a directory
 * descriptor open on Windows, so the caller passes the identity it read from the path with
 * `lstatSync(path, { bigint: true })` AFTER the inspection: the inspected object must still be the
 * one at that path, a real directory and not a reparse point.
 */
export function windowsOwnerPrivateDirectoryVerdict(
  facts: WindowsOwnerPrivateFacts,
  principal: WindowsDescriptorPrincipal,
  current: WindowsOpenedFileIdentity,
  foreignAccess: WindowsDirectoryForeignAccess = "read",
): WindowsOwnerPrivateVerdict {
  if (facts.kind === "unavailable") return { kind: "refused", reason: "unavailable" };
  const directory = (facts.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0;
  if (!directory || (facts.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    return { kind: "refused", reason: "not-directory" };
  }
  if (facts.volumeSerial !== current.dev || facts.fileIndex !== current.ino) {
    return { kind: "refused", reason: "replaced" };
  }
  return evaluateWindowsDirectorySecurityDescriptor(facts.descriptor, principal, foreignAccess);
}
