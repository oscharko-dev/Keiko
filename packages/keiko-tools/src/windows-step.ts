// #4496 (ADR-0043 D21): a governed execution-root step on Windows. The pinned runtime supervisor
// runs it as the root of a per-run AppContainer that holds no network capability, inside a
// kill-on-close Job Object. This module owns what keiko-tools sends to that supervisor and how it
// reads the answer; exec.ts keeps the single spawn boundary.

import { randomBytes } from "node:crypto";
import { win32 } from "node:path";
import type { WindowsStepDrive, WindowsStepSupervisor } from "@oscharko-dev/keiko-contracts";
import {
  encodeControlPacket,
  encodeLaunchPacket,
  encodeWindowsGatewayGrants,
  WINDOWS_FILESYSTEM_GRANTS_MAX,
  type WindowsFilesystemGrant,
} from "@oscharko-dev/keiko-contracts/runtime/native-runtime-wire";
import { CommandDeniedError } from "./errors.js";
import type { WindowsInvocationPlan } from "./windows-shell.js";
import { prependWindowsSearchPath, windowsPathContains } from "./windows-step-paths.js";

/** What one supervised step needs once its environment is known. */
export interface WindowsStepLaunch {
  /** The step's own image: the resolved executable, or cmd.exe for a command script. */
  readonly image: string;
  /** Native arguments are quoted. A command script is rendered after drive mapping. */
  readonly args: WindowsInvocationPlan["args"];
  readonly grants: readonly WindowsFilesystemGrant[];
  readonly optional?: WindowsOptionalGrants | undefined;
  readonly omitted?: readonly HomeName[] | undefined;
  readonly recoveryHandle: string;
  /** The patched Node.js folder that leads the step's `PATH` (#4492); absent for a step without it. */
  readonly pathPrefix?: string | undefined;
  /** Keiko's copy of the installed npm, next on `PATH`, so a script finds `npm` again. */
  readonly npmCopy?: string | undefined;
}

const ENVIRONMENT_NAME = /^[A-Za-z_]\w{0,127}$/u;

/**
 * One argument quoted as the Microsoft C runtime parses it back: backslashes before a quote are
 * doubled and the quote escaped; trailing backslashes are doubled before the closing quote. The
 * supervisor quotes its own launches the same way (append_quoted).
 */
export function quoteWindowsArgument(value: string): string {
  let quoted = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes++;
      continue;
    }
    quoted += "\\".repeat(character === '"' ? backslashes * 2 + 1 : backslashes) + character;
    backslashes = 0;
  }
  return quoted + "\\".repeat(backslashes * 2) + '"';
}

const contains = windowsPathContains;

/** The toolchain folder an executable belongs to: a `bin` folder's parent (a JDK, Maven). */
export function windowsToolchainRoot(executable: string): string {
  const folder = win32.dirname(executable);
  return win32.basename(folder).toLowerCase() === "bin" ? win32.dirname(folder) : folder;
}

// `<profile>\.m2` holds the person's Maven settings and their credentials. A read root may hold
// neither it nor anything inside it, except the repository folder the Maven launcher is given
// explicitly (`windowsStepReadRoots`); `MAVEN_HOME\conf` is not under the profile and stays readable.
function touchesMavenUserDirectory(root: string, profile: string): boolean {
  const m2 = win32.join(profile, ".m2");
  if (contains(root, m2)) return true;
  return contains(m2, root) && !contains(win32.join(m2, "repository"), root);
}

// A drive path, the only form the supervisor grants: `X:\...`, never UNC, `\\?\` or rooted (#4496).
const DRIVE_PATH = /^[A-Za-z]:\\/u;
// A drive's root directory, which would open the whole drive for reading.
const DRIVE_ROOT = /^[A-Za-z]:\\$/u;

export const STEP_UNAVAILABLE = {
  missing: "the verified Windows step supervisor is missing",
  "policy-refused": "Windows could not prepare the step supervisor copy",
  "spawn-refused": "Windows could not start the step supervisor",
  // The start check's verdicts: the program in place of the supervisor is not known to be ours.
  "probe-waiting": "Windows could not start the step supervisor: it gave no answer within a minute",
  "probe-mismatch":
    "Windows could not start the step supervisor: it did not identify itself; restart Keiko to check it again",
  "probe-silent-exit":
    "Windows could not start the step supervisor: it did not identify itself; restart Keiko to check it again",
} as const;

/** The check of the supervisor's copy got no answer in time: nothing was refused and nothing ran. */
export const STEP_SUPERVISOR_WAITING =
  "Windows is still checking the step supervisor; run the check again";

export const STEP_PROTECTION = {
  absolute: "step read root is not absolute",
  drive: "step read root is not a drive path",
  wholeDrive: "a step read root is a whole drive",
  profile: "a step read root holds the whole user profile",
  maven: "a step read root holds or sits in the Maven user folder",
  unknownProfile: "the user profile folder is unknown",
  workspaceProfile: "the execution root holds the whole user profile",
  tooMany: "the step needs more directories than one tree may be granted",
  toolchain:
    "the step's toolchain folder is a whole drive, holds or sits in the Maven user folder or a credential store, holds a credential-named entry or cannot be read",
  home: "a toolchain home granted to this run is no longer admitted: it is a whole drive, holds or sits in the Maven user folder or a credential store, holds a credential-named entry or cannot be read",
  cwd: "working directory changed during step preparation",
  changed: "the required Windows step folders changed during preparation",
  revoked: "the Windows Workbench step is no longer authorized",
  release: "Windows could not confirm that the sandbox released its drive letters",
  revoke: "Windows could not confirm that the sandbox could revoke its earlier access rights",
  stopped: "the Windows step supervisor ended without reporting the step's exit",
} as const;

function refuseReadRoot(root: string, profile: string, command: string): void {
  if (!win32.isAbsolute(root)) throw new CommandDeniedError(STEP_PROTECTION.absolute, command);
  if (!DRIVE_PATH.test(root)) {
    throw new CommandDeniedError(STEP_PROTECTION.drive, command);
  }
  if (DRIVE_ROOT.test(win32.normalize(root))) {
    throw new CommandDeniedError(STEP_PROTECTION.wholeDrive, command);
  }
  if (contains(root, profile)) {
    throw new CommandDeniedError(STEP_PROTECTION.profile, command);
  }
  if (touchesMavenUserDirectory(root, profile)) {
    throw new CommandDeniedError(STEP_PROTECTION.maven, command);
  }
}

/**
 * The tree's grants: the execution root for modification, and read access to the toolchain folder
 * of the step's executable and to the supervisor's read roots. A directory inside the execution
 * root or inside another read grant adds nothing. A step without a known profile, a grant that is
 * no drive path, holds the whole user profile or reaches its `.m2`, and more grants than the
 * supervisor accepts are refused. The caller passes real paths (`WindowsStepSupervisor.profile`,
 * `admitReadRoot`), so a short name or a junction cannot hide an overlap.
 */
export function windowsStepGrants(
  executionRoot: string,
  toolchain: string,
  readRoots: readonly string[],
  command: string,
  profile: string | undefined,
): readonly WindowsFilesystemGrant[] {
  if (profile === undefined || !DRIVE_PATH.test(profile)) {
    throw new CommandDeniedError(STEP_PROTECTION.unknownProfile, command);
  }
  if (contains(executionRoot, profile)) {
    throw new CommandDeniedError(STEP_PROTECTION.workspaceProfile, command);
  }
  const grants: WindowsFilesystemGrant[] = [
    { path: executionRoot, access: "modify", principal: "tree" },
  ];
  for (const root of [toolchain, ...readRoots]) {
    refuseReadRoot(root, profile, command);
    if (grants.some((grant) => contains(grant.path, root))) continue;
    grants.push({ path: root, access: "read", principal: "tree" });
  }
  if (grants.length > WINDOWS_FILESYSTEM_GRANTS_MAX) {
    throw new CommandDeniedError(STEP_PROTECTION.tooMany, command);
  }
  return grants;
}

const MAVEN_LAUNCHERS = new Set(["mvn.cmd", "mvn.bat", "mvn"]);

/**
 * The supervisor's read roots, and the person's Maven repository for Maven's installed launcher
 * only: a launcher inside the execution root is the workspace's own file, not Maven.
 */
export function windowsStepReadRoots(
  executable: string,
  executionRoot: string,
  supervisor: WindowsStepSupervisor,
): readonly string[] {
  const { mavenRepository, readRoots } = supervisor;
  if (
    !MAVEN_LAUNCHERS.has(win32.basename(executable).toLowerCase()) ||
    contains(executionRoot, executable)
  ) {
    if (readRoots.length > 0) supervisor.omittedToolchainRoots?.(readRoots.length);
    return [];
  }
  return mavenRepository === undefined ? readRoots : [...readRoots, mavenRepository];
}

const HOME_NAMES = ["JAVA_HOME", "MAVEN_HOME", "M2_HOME"] as const;
type HomeName = (typeof HOME_NAMES)[number];

function omissionNotice(names: readonly HomeName[]): string {
  const folders: string[] = [];
  if (names.includes("JAVA_HOME")) folders.push("the Java folder (JAVA_HOME)");
  const maven = names.filter((name) => name !== "JAVA_HOME");
  if (maven.length > 0) folders.push(`the Maven folder (${maven.join(", ")})`);
  return `Windows could not grant all requested access. The sandbox omitted ${folders.join(" and ")}.`;
}

const NOTICES = new Set(
  Array.from({ length: 7 }, (_, index) =>
    omissionNotice(HOME_NAMES.filter((_, bit) => ((index + 1) & (1 << bit)) !== 0)),
  ),
);

export function windowsToolchainNotice(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const first = text.split("\n", 1)[0];
  return first !== undefined && NOTICES.has(first) ? first : undefined;
}

/**
 * Why a check could not be completed on a computer whose rules keep Windows from running script
 * files. For the model as well, which would otherwise repair code that is not broken.
 */
export const WINDOWS_SCRIPT_REFUSAL =
  "Windows did not run a script file (.cmd) this check needs, such as npm or a tool from " +
  "node_modules, so the check could not be completed. This is usually a rule of the organization and not a " +
  "failing test. Do not change the project to get around it. Say that this check could not run here.";

/** The script refusal a step's detail names, behind a toolchain notice or alone. */
export function windowsScriptRefusal(detail: unknown): string | undefined {
  if (typeof detail !== "string") return undefined;
  return withoutToolchainNotice(detail) === WINDOWS_SCRIPT_REFUSAL
    ? WINDOWS_SCRIPT_REFUSAL
    : undefined;
}

/** The closed notice of a step that ran: the folders left out, the refused script file, or both. */
export function closedWindowsNotice(text: unknown): string | undefined {
  const parts = [windowsToolchainNotice(text), windowsScriptRefusal(text)];
  const known = parts.filter((part) => part !== undefined);
  return known.length === 0 ? undefined : known.join("\n");
}

interface WindowsOptionalGrants {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly names: readonly HomeName[];
}

const NARROWED = Symbol("narrowed Windows step");
type StepSupervisor = WindowsStepSupervisor & {
  readonly [NARROWED]?: WindowsOptionalGrants & { readonly admit: () => boolean };
};

/** A complete grant refusal before PREPARED can only remove known optional homes. */
export class WindowsStepToolchainError extends CommandDeniedError {
  readonly #grants: WindowsOptionalGrants;
  public readonly notice: string;

  public constructor(command: string, grants: WindowsOptionalGrants) {
    super(windowsStepRefusal(8), command);
    this.#grants = grants;
    this.notice = omissionNotice(grants.names);
  }

  public narrow(supervisor: WindowsStepSupervisor, admit: () => boolean): StepSupervisor {
    const { optional } = this.#grants;
    supervisor.omittedToolchainRoots?.(optional.length);
    return {
      ...supervisor,
      readRoots: supervisor.readRoots.filter((root) => !optional.includes(root)),
      [NARROWED]: { ...this.#grants, admit },
    };
  }
}

// The protocol has no per-directory refusal field. Never drop the workspace,
// runtime, launcher's own directory or Maven repository, even if a home overlaps.
function optionalGrants(
  supervisor: StepSupervisor,
  grants: readonly WindowsFilesystemGrant[],
  required: readonly string[],
  command: string,
): WindowsOptionalGrants | undefined {
  const previous = supervisor[NARROWED];
  if (previous !== undefined) {
    if (!previous.admit()) throw new CommandDeniedError(STEP_PROTECTION.revoked, command);
    if (
      grants.length !== previous.required.length ||
      grants.some(({ path }, index) => path !== previous.required[index])
    )
      throw new CommandDeniedError(STEP_PROTECTION.changed, command);
    return undefined;
  }
  if (grants.length === required.length) return undefined;
  // A parent grant subsumes its nested homes. Omit those aliases together, while
  // retaining every directory already covered by a mandatory grant.
  const optional = supervisor.readRoots.filter(
    (home) => !required.some((root) => contains(root, home)),
  );
  const names = HOME_NAMES.filter((key) =>
    optional.includes(supervisor.toolchainHomes?.[key] ?? ""),
  );
  if (!optional.every((root) => names.some((key) => supervisor.toolchainHomes?.[key] === root)))
    return undefined;
  return { required, optional, names };
}

// The executable's own toolchain folder passes the same admission as the named homes, by its real
// path; a folder inside the execution root is the workspace copy's own, which holds no credential.
function admittedToolchain(
  executable: string,
  executionRoot: string,
  supervisor: WindowsStepSupervisor,
  command: string,
): string {
  const folder = windowsToolchainRoot(executable);
  if (contains(executionRoot, folder)) return folder;
  const admitted = supervisor.admitReadRoot(folder);
  if (admitted === undefined) {
    throw new CommandDeniedError(STEP_PROTECTION.toolchain, command);
  }
  return admitted;
}

// The named toolchain homes were admitted when the supervisor was resolved; each is admitted again
// before every step, so a credential-named entry added to one later refuses the step instead of
// reaching it (#4496). The Maven repository is the launcher's explicit exception and is not a home.
function stepGrants(
  executable: string,
  executionRoot: string,
  supervisor: StepSupervisor,
  command: string,
  stepNodeDirectory?: string,
): Pick<WindowsStepLaunch, "grants" | "optional" | "omitted"> {
  const toolchain = admittedToolchain(executable, executionRoot, supervisor, command);
  const roots = windowsStepReadRoots(executable, executionRoot, supervisor);
  const required = new Set<string>();
  if (stepNodeDirectory !== undefined) required.add(stepNodeDirectory);
  const extra: string[] = [];
  for (const root of roots) {
    if (root === supervisor.mavenRepository) required.add(root);
    else {
      const admitted = supervisor.admitReadRoot(root);
      if (admitted === undefined || admitted !== root)
        throw new CommandDeniedError(STEP_PROTECTION.home, command);
      extra.push(admitted);
    }
  }
  const grant = (paths: string[]): readonly WindowsFilesystemGrant[] =>
    windowsStepGrants(executionRoot, toolchain, paths, command, supervisor.profile);
  const grants = grant([...required, ...extra]);
  const mandatory = extra.length === 0 ? grants : grant([...required]);
  const optional = optionalGrants(
    supervisor,
    grants,
    mandatory.map(({ path }) => path),
    command,
  );
  return { grants, optional, omitted: supervisor[NARROWED]?.names };
}

export function windowsStepLaunch(
  invocation: WindowsInvocationPlan,
  executable: string,
  executionRoot: string,
  supervisor: WindowsStepSupervisor,
  command: string,
  stepNodeDirectory?: string,
): WindowsStepLaunch {
  return {
    image: invocation.command,
    args:
      typeof invocation.args === "function"
        ? invocation.args
        : invocation.args.map(quoteWindowsArgument),
    ...stepGrants(executable, executionRoot, supervisor, command, stepNodeDirectory),
    recoveryHandle: randomBytes(16).toString("hex"),
    ...(stepNodeDirectory === undefined ? {} : { pathPrefix: stepNodeDirectory }),
  };
}

// A separator continues a path inside a grant. Delimiters in serialized text and
// those inside a single raw argument have different meanings.
const PATH_SEPARATORS = new Set(["\\", "/"]);
const PATH_ENDINGS = new Set(['"', "'", ";", ",", "|", "<", ">", " ", "\t", "\r", "\n"]);
// A root right after a letter or digit is part of another word (`XC:\work`), never the path; an
// option glued to a path (`-IC:\work`) therefore keeps its real path and fails closed.
const NAME_CHARACTER = /[\p{L}\p{N}_]/u;

function withoutTrailingSeparator(value: string): string {
  let end = value.length;
  while (end > 0 && PATH_SEPARATORS.has(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

function sameCharacter(left: string, right: string): boolean {
  const slash = (value: string): string => (value === "/" ? "\\" : value.toLowerCase());
  return slash(left) === slash(right);
}

function rootAt(value: string, index: number, root: string): boolean {
  if (index + root.length > value.length) return false;
  for (let offset = 0; offset < root.length; offset++) {
    if (!sameCharacter(value.charAt(index + offset), root.charAt(offset))) return false;
  }
  return true;
}

// Only a drive-absolute entry is resolved: a relative one would resolve against Keiko's own folder,
// not the step's, and a share (`\\server\share`) can stall the server while it answers (#4492). A
// mapped network drive letter is drive-absolute and can stall the same way; executable resolution
// already probes every PATH entry with the same exposure.
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;

// A space, apostrophe, comma or semicolon can continue a Windows folder name. A raw
// argument only separates roots at an explicit list boundary. The serialized command
// and environment retain their existing delimiter rules.
function endsPath(value: string, index: number, next: string, rawArgument: boolean): boolean {
  if (!rawArgument) return next === "" || PATH_ENDINGS.has(next);
  if (next !== "," && next !== ";") return next === '"';
  if (DRIVE_ABSOLUTE.test(value.slice(index + 1, index + 4))) return true;
  return next === "," && value.startsWith("-Dmaven.repo.local.tail=");
}

// The drive and how much of the value it replaces at `index`, or undefined for no granted root.
function driveAt(
  value: string,
  index: number,
  drives: readonly WindowsStepDrive[],
  rawArgument: boolean,
): { readonly replacement: string; readonly length: number } | undefined {
  if (index > 0 && NAME_CHARACTER.test(value.charAt(index - 1))) return undefined;
  for (const { root, drive } of drives) {
    if (!rootAt(value, index, root)) continue;
    // Carets are literal here. The wrapper quotes each raw argument only after mapping.
    const end = index + root.length;
    const next = value.charAt(end) || (rawArgument ? '"' : "");
    if (endsPath(value, end, next, rawArgument)) {
      // `"X:\"` would read back as an escaped quote; `X:\.` names the same directory.
      return {
        replacement: next === '"' ? `${drive}${win32.sep}.` : `${drive}${win32.sep}`,
        length: root.length,
      };
    }
    if (PATH_SEPARATORS.has(next)) return { replacement: drive, length: root.length };
  }
  return undefined;
}

/**
 * `value` with each granted directory named through its drive letter (#4496), the longest root
 * first; a sibling or a longer name that merely starts with a root is left alone.
 */
export function throughWindowsStepDrives(
  value: string,
  drives: readonly WindowsStepDrive[],
  rawArgument = false,
): string {
  if (drives.length === 0) return value;
  const ordered = drives
    .map(({ root, drive }) => ({ root: withoutTrailingSeparator(root), drive }))
    .filter(({ root }) => root.length > 0)
    .sort((left, right) => right.root.length - left.root.length);
  let result = "";
  let index = 0;
  while (index < value.length) {
    const found = driveAt(value, index, ordered, rawArgument);
    if (found === undefined) {
      result += value.charAt(index);
      index++;
      continue;
    }
    result += found.replacement;
    index += found.length;
  }
  return result;
}

/** The real folder a search-path entry names (through a junction or link), or undefined. */
export type WindowsStepRealPath = (entry: string) => string | undefined;

// Each PATH entry is one directory. A space or comma can be part of that directory's
// name. Use the same Windows containment check as the grant owner for both the lexical
// and real forms, including the parent-step rule.
function throughSearchDirectory(
  entry: string,
  ordered: readonly WindowsStepDrive[],
): string | undefined {
  const quoted = entry.startsWith('"') && entry.endsWith('"');
  const path = quoted ? entry.slice(1, -1) : entry;
  if (!DRIVE_ABSOLUTE.test(path) || path.includes('"')) return undefined;
  const grant = ordered.find(({ root }) => DRIVE_ABSOLUTE.test(root) && contains(root, path));
  if (!grant) return undefined;
  const suffix = win32.relative(grant.root, path);
  const mapped = grant.drive + win32.sep + suffix;
  if (!quoted) return mapped;
  return '"' + mapped + (suffix === "" ? "." : "") + '"';
}

/**
 * A search path with each entry named through its drive letter. An entry no granted root names
 * lexically is tried by its real folder: Scoop puts its `current` junction on PATH while the
 * executable is granted by the folder it resolves to, and through the junction the step found npm
 * but not the `node` its script runs (#4492).
 */
function throughSearchPath(
  value: string,
  drives: readonly WindowsStepDrive[],
  realPath: WindowsStepRealPath,
): string {
  const ordered = [...drives].sort((a, b) => b.root.length - a.root.length);
  return value
    .split(";")
    .map((entry) => {
      const named = throughSearchDirectory(entry, ordered);
      if (named !== undefined) return named;
      if (!DRIVE_ABSOLUTE.test(entry) || entry.includes('"')) return entry;
      const real = realPath(entry);
      return real === undefined ? entry : (throughSearchDirectory(real, ordered) ?? entry);
    })
    .join(";");
}

// The step's variables with the patched Node.js folder first on `PATH` (#4492): `node` and every
// `node_modules\.bin` shim, which falls back to `node` on `PATH`, then run the patched binary. A
// step whose environment has no `PATH` gets one holding only that folder.
function withStepNodeFirst(
  env: Readonly<Record<string, string>>,
  directory: string | undefined,
): [string, string][] {
  const entries = Object.entries(env);
  if (directory === undefined) return entries;
  if (!entries.some(([name]) => name.toUpperCase() === "PATH")) {
    return [...entries, ["PATH", directory]];
  }
  return entries.map(([name, value]) =>
    name.toUpperCase() === "PATH"
      ? [name, prependWindowsSearchPath(value, directory)]
      : [name, value],
  );
}

/**
 * The launch and the grants, in the order the supervisor reads them. The image, the working
 * directory, the arguments and every variable name a granted directory through its drive letter;
 * the grants keep the real paths, where the access entries live. A variable whose name the
 * supervisor's packet cannot carry (such as `ProgramFiles(x86)`) is left out of the step.
 */
export function windowsStepFrames(
  launch: WindowsStepLaunch,
  cwd: string,
  env: Readonly<Record<string, string>>,
  drives: readonly WindowsStepDrive[],
  realPath: WindowsStepRealPath = (): undefined => undefined,
): Buffer {
  const through = (value: string): string => throughWindowsStepDrives(value, drives);
  // For a script the image is the verified System32 interpreter itself.
  const executable = typeof launch.args === "function" ? launch.image : through(launch.image);
  const args =
    typeof launch.args === "function"
      ? launch.args((part) => throughWindowsStepDrives(part, drives, true))
      : launch.args.map(through);
  const carried = Object.fromEntries(
    withStepNodeFirst(Object.fromEntries(withStepNodeFirst(env, launch.npmCopy)), launch.pathPrefix)
      .filter(
        ([name]) =>
          ENVIRONMENT_NAME.test(name) &&
          !(launch.omitted as readonly string[] | undefined)?.includes(name.toUpperCase()),
      )
      .map(([name, value]) => [
        name,
        name.toUpperCase() === "PATH" ? throughSearchPath(value, drives, realPath) : through(value),
      ]),
  );
  return Buffer.concat([
    encodeLaunchPacket(
      { recoveryHandle: launch.recoveryHandle, args, env: carried },
      { executable, cwd: through(cwd) },
    ),
    encodeWindowsGatewayGrants(launch.grants),
  ]);
}

/** KRC1 terminate: the supervisor ends the whole job with 137, then reaps and revokes. */
export function windowsStepTerminateFrame(): Buffer {
  return encodeControlPacket(3);
}

/** The supervisor's answer, read from its response descriptor. */
export type WindowsStepAnswer =
  | { readonly kind: "pending" }
  | { readonly kind: "prepared" }
  | { readonly kind: "authorized" }
  | { readonly kind: "launched" }
  | { readonly kind: "reaped"; readonly exitCode: number; readonly activeProcesses: number }
  | { readonly kind: "refused"; readonly code: number }
  | { readonly kind: "malformed" };

const RESPONSE_HEADER = 12;

/** Reads the confined step's KRS1 launch and terminal proof in order. */
export class WindowsStepResponses {
  private pending: Buffer = Buffer.alloc(0);
  private current: WindowsStepAnswer = { kind: "pending" };
  private started = false;
  private prepared = false;

  public feed(chunk: Buffer): void {
    if (this.current.kind === "malformed") return;
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= RESPONSE_HEADER && !this.terminal()) {
      const length = this.pending.readUInt32LE(8);
      if (!validResponseHeader(this.pending, length)) {
        this.current = { kind: "malformed" };
        return;
      }
      if (this.pending.length < RESPONSE_HEADER + length) break;
      this.current = decodeAnswer(
        this.pending.readUInt16LE(6),
        this.pending.subarray(RESPONSE_HEADER, RESPONSE_HEADER + length),
        this.current.kind,
      );
      this.recordPhase();
      this.pending = this.pending.subarray(RESPONSE_HEADER + length);
    }
    // The suspended supervisor must wait for START after PREPARED. A complete refusal may
    // already be queued; a partial frame cannot authorize a launch.
    if ((this.terminal() || this.current.kind === "prepared") && this.pending.length > 0)
      this.current = { kind: "malformed" };
  }

  private recordPhase(): void {
    if (this.current.kind === "prepared") this.prepared = true;
    if (this.current.kind === "launched") this.started = true;
  }

  private terminal(): boolean {
    return (
      this.current.kind === "reaped" ||
      this.current.kind === "refused" ||
      this.current.kind === "malformed"
    );
  }

  public answer(): WindowsStepAnswer {
    return this.current;
  }

  /** Reserves the single START after the caller has checked its live execution deadline. */
  public authorizeStart(): Buffer | undefined {
    if (this.current.kind !== "prepared") return undefined;
    this.current = { kind: "authorized" };
    return encodeControlPacket(1);
  }

  /** Whether the supervisor reported the step launched, whatever it answered afterwards. */
  public launched(): boolean {
    return this.started;
  }

  // Only an initial refusal can establish the step never reached PREPARED.
  public refusedGrants(): boolean {
    return !this.prepared && this.current.kind === "refused" && this.current.code === 8;
  }
}

function validResponseHeader(header: Buffer, length: number): boolean {
  return (
    header.subarray(0, 4).toString("latin1") === "KRS1" &&
    header.readUInt16LE(4) === 1 &&
    length <= 16
  );
}

function decodeAnswer(
  kind: number,
  payload: Buffer,
  previous: WindowsStepAnswer["kind"],
): WindowsStepAnswer {
  if (kind === 4 && payload.length === 0 && previous === "pending") return { kind: "prepared" };
  if (kind === 1 && payload.length === 16 && previous === "authorized") return { kind: "launched" };
  if (kind === 2) return decodeReapedStep(payload, previous);
  if (kind === 3 && payload.length === 2) return { kind: "refused", code: payload.readUInt16LE(0) };
  return { kind: "malformed" };
}

function decodeReapedStep(payload: Buffer, previous: WindowsStepAnswer["kind"]): WindowsStepAnswer {
  if (previous !== "launched" || payload.length !== 8 || payload.readUInt32LE(4) !== 0)
    return { kind: "malformed" };
  return { kind: "reaped", exitCode: payload.readUInt32LE(0), activeProcesses: 0 };
}

const WINDOWS_STEP_REFUSALS: ReadonlyMap<number, string> = new Map([
  [1, "the supervisor could not accept the step protocol"],
  [2, "Windows could not create the step's Job Object"],
  [3, "Windows could not start the protected process"],
  [5, "Windows could not confirm that all processes had ended"],
  [6, "the supervisor could not validate the directory grants"],
  [7, "a directory the step needs is missing or is a link"],
  [
    8,
    "Windows could not grant the required folder access, so nothing ran. Run the check again. If Windows still refuses and a tool the check uses, such as Maven, is installed for all users, use one installed for your own account or ask your administrator to let application packages read its folder",
  ],
  [12, "the user environment could not be closed to the step"],
  [14, "Windows could not create an AppContainer profile for the step"],
  // The words a Coding run gives refusals 18 and 19 (supervisorRefusal.ts, #4495).
  [
    18,
    "Keiko was not started in a signed-in desktop session, for example over a remote shell " +
      "or as a service",
  ],
  [19, "the path of Keiko's folder is too long; move it to a shorter path"],
  [20, "the step was stopped before it could start"],
]);

/** The closed words for a supervisor refusal code, which never ran the step. */
export function windowsStepRefusal(code: number): string {
  const reason =
    WINDOWS_STEP_REFUSALS.get(code) ?? `the supervisor refused the launch (${String(code)})`;
  return `Windows execution isolation refused the step: ${reason}`;
}

// The verification report retains only a redacted detail. Recover a closed explanation
// for display, never arbitrary command output. This decision grants no execution authority.
const STEP_WORDS: ReadonlySet<string> = new Set([
  ...Object.values(STEP_PROTECTION),
  ...Object.values(STEP_UNAVAILABLE),
  STEP_SUPERVISOR_WAITING,
  ...Array.from(WINDOWS_STEP_REFUSALS.keys(), windowsStepRefusal),
  // The words for code 8 in reports stored by 1.7.2 and earlier.
  "Windows execution isolation refused the step: this account may not grant the step a directory " +
    "it needs, such as a toolchain an administrator installed outside Program Files",
]);

export function closedWindowsStepIssue(detail: unknown): string | undefined {
  if (typeof detail !== "string" || detail.length > 512) return undefined;
  const notice = windowsToolchainNotice(detail);
  const reason = closedStepReason(withoutToolchainNotice(detail));
  if (notice === undefined) return reason;
  return reason ? notice + "\n" + reason : notice;
}

export function withoutToolchainNotice(detail: string): string {
  const notice = windowsToolchainNotice(detail);
  return notice === undefined ? detail : detail.slice(notice.length + 1);
}

function closedStepReason(detail: string): string | undefined {
  const text = detail.replace(/^isolation unavailable: /u, "");
  if (STEP_WORDS.has(text)) return text;
  const match = /\((\d{1,5})\)$/u.exec(text);
  if (match === null) return undefined;
  const code = Number(match[1]);
  return code <= 65535 && text === windowsStepRefusal(code) ? text : undefined;
}
