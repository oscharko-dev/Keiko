// #4496 (ADR-0043 D21): the Windows execution-root backend of a governed verification run. The
// supervisor is the runtime's own, verified against the same pin that admits a Windows Coding run;
// each step gets a private copy written from those verified bytes. Without that supervisor the
// backend is absent and a step is refused as isolation unavailable, exactly as before. The
// runtime's patched Node.js (#4492) is verified here too; without a verified one the steps run as
// they did before and the log names it, so a project that needs no Node.js is unaffected.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  PreparedWindowsStepSupervisorCopy,
  WindowsStepDrive,
  WindowsStepSupervisor,
  WindowsStepSupervisorCopy,
} from "@oscharko-dev/keiko-contracts";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  discoverActivatedRuntime,
  discoverSupervisorRuntime,
  discoverSupervisorRuntimeCandidates,
  type SupervisorRuntimeDiscovery,
} from "../coding-runtime/runtimeLaneDiscovery.js";
import {
  unavailableHelperPreparation,
  unavailableWindowsSupervisor,
  type HelperUnavailable,
} from "../coding-runtime/windowsHelperAvailability.js";
import {
  probeWindowsHelperLaunch,
  type HelperLaunchProbe,
  type HelperLaunchProbeOutcome,
} from "../coding-runtime/windowsUnguardedRuntime.js";
import { sha256FileAsync, sha256FileSync } from "../file-sha256.js";
import {
  discardVerifiedHelperCopy,
  prepareVerifiedHelperExecutionCopy,
  verifiedHelperExecutionCopy,
  type VerifiedHelperExecutionCopy,
} from "../coding-runtime/nativeRuntimeProcessBackend.js";
import {
  windowsGatewayHelperPin,
  type ResolvedPortableOpenCodeRuntime,
} from "../coding-runtime/productionOpenCodeBackend.js";
import { NATIVE_HOME_DENIED_LOCATIONS } from "@oscharko-dev/keiko-sandbox";
import {
  STEP_SUPERVISOR_WAITING,
  WindowsStepUnavailableError,
} from "@oscharko-dev/keiko-tools/internal/exec";
import { CommandDeniedError } from "@oscharko-dev/keiko-security";
import { isCredentialNamedSegment } from "@oscharko-dev/keiko-workspace";
import { ISOLATION_UNAVAILABLE_DENIAL_PREFIX } from "@oscharko-dev/keiko-verification";
import type { NpmLaneStepNodeApproval } from "../coding-runtime/npmLaneRuntimeApprovals.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import {
  mapWindowsStepDrives,
  nodeWindowsDriveHost,
  unmapWindowsStepDrives,
  type WindowsDriveHost,
  type WindowsStepDriveScope,
} from "./windowsStepDrives.js";
import {
  isRealDirectory,
  resolveStepNode,
  resolveStepNodeAsync,
  windowsStepNodeFor,
  windowsStepNodePin,
} from "./windowsStepNode.js";
import { windowsStepNpmCopies } from "./windowsStepNpm.js";

export { isRealDirectory } from "./windowsStepNode.js";

const WINDOWS_STEP_SUPERVISOR_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-step-supervisor",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.windowsStepSupervisor.resolve",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["available", "no-runtime", "no-pin", "pin-mismatch", "unreadable"],
    },
    readRootCount: { type: "integer", dataClass: "count", required: true },
    // #4496: named toolchain homes left out, by reason: they are a drive root, hold or sit in the
    // profile's `.m2`, hold or sit in a credential store or hold a credential-named entry, or
    // cannot be listed. Never their paths.
    readRootRefusedDriveRootCount: { type: "integer", dataClass: "count", required: true },
    readRootRefusedM2Count: { type: "integer", dataClass: "count", required: true },
    readRootRefusedCredentialCount: { type: "integer", dataClass: "count", required: true },
    readRootRefusedUnlistableCount: { type: "integer", dataClass: "count", required: true },
    // #4496: whether the person's profile folder is known; without it every step is refused.
    profileKnown: { type: "boolean", dataClass: "closed-enum", required: true },
    // #4492: whether a Maven step may read the person's repository; never its path.
    mavenRepository: { type: "boolean", dataClass: "closed-enum", required: true },
    // #4492: the runtime's patched Node.js. `absent` runs the steps as before, `mismatch` is a
    // build that is not the pinned one and is never offered.
    stepNode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["patched", "absent", "mismatch"],
    },
    // #4496: which check a `mismatch` missed; `none` for the other outcomes.
    stepNodeMismatch: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "not-real-folder",
        "extra-entries",
        "not-ordinary-file",
        "size",
        "hash",
        "unreadable",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  // A missing supervisor is the backend's absence: the step is refused as isolation unavailable.
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.windows-step-supervisor.emitted-line"],
  releaseImpact: "patch",
});

// #4492: the supervisor's closed refusal code. Without it a refused step was only "denied", and a
// supervisor that could not take its per-user lock looked like a policy decision.
const WINDOWS_STEP_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-step-refused",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.windowsStepSupervisor.refused",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["before-launch", "after-launch"],
    },
    refusalCode: { type: "integer", dataClass: "count", required: true },
    // Present when the start check refused the step, before anything was framed to the supervisor.
    startCheck: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["spawn-refused", "probe-waiting", "probe-mismatch", "probe-silent-exit"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.windows-step-refused.emitted-line"],
  releaseImpact: "patch",
});

const WINDOWS_STEP_TOOLCHAIN_ROOTS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-step-toolchain-roots",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.windowsStepSupervisor.omittedToolchainRoots",
  fields: {
    omittedCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.windows-step-toolchain-roots.emitted-line"],
  releaseImpact: "patch",
});

function omittedToolchainRoots(scope: WindowsStepDriveScope, omittedCount: number): void {
  if (!Number.isSafeInteger(omittedCount) || omittedCount <= 0) return;
  scope.activityLog.write(
    activityLogEvent(
      WINDOWS_STEP_TOOLCHAIN_ROOTS_OPERATION,
      { level: "info", correlationId: scope.correlationId ?? UNKNOWN_CORRELATION_ID },
      { omittedCount },
    ),
  );
}

/** The toolchain homes a step reads besides its executable's own folder: Java's and Maven's. */
const READ_ROOT_VARIABLES = ["JAVA_HOME", "MAVEN_HOME", "M2_HOME"] as const;

// A drive path, as the supervisor accepts a grant: `X:\...`, never a relative or rooted one.
const DRIVE_PATH = /^[A-Za-z]:\\/u;

/** The two file-system reads `realDirectory` makes; injectable so a test can make them throw. */
export interface RealDirectoryFs {
  readonly isDirectory: (path: string) => boolean | undefined;
  readonly realpath: (path: string) => string;
}

const NODE_REAL_DIRECTORY_FS: RealDirectoryFs = {
  isDirectory: (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory(),
  realpath: (path) => realpathSync.native(path),
};

// The real path: long names for 8.3 ones, links and junctions resolved, so every containment test
// below compares the folders a grant actually reads (#4496). A folder that cannot be resolved (an
// unreadable ancestor, a reparse point the resolver refuses) is no folder: a named home is then left
// out, a step's own toolchain folder refused, and an unresolvable profile refuses every step.
export function realDirectory(
  value: string | undefined,
  fs: RealDirectoryFs = NODE_REAL_DIRECTORY_FS,
): string | undefined {
  return realDrivePath(value, fs, true);
}

// The real drive path of an existing file or folder: a protected location such as `.netrc` or
// `.git-credentials` is a file, and a link can place it inside a toolchain folder just as a
// junction places a folder there. One that cannot be resolved keeps only its named path.
export function realLocation(
  value: string,
  fs: RealDirectoryFs = NODE_REAL_DIRECTORY_FS,
): string | undefined {
  return realDrivePath(value, fs, false);
}

function realDrivePath(
  value: string | undefined,
  fs: RealDirectoryFs,
  directoryOnly: boolean,
): string | undefined {
  if (value === undefined || value === "") return undefined;
  const path = win32.normalize(value);
  if (!DRIVE_PATH.test(path)) return undefined;
  try {
    if (directoryOnly && fs.isDirectory(path) !== true) return undefined;
    const real = win32.normalize(fs.realpath(path));
    return DRIVE_PATH.test(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** What the read-root check asks of the file system; injectable so tests need no Windows host. */
export interface WindowsReadRootHost {
  /** The directory's real drive path, or `undefined` when it is none (missing, a file, UNC). */
  readonly realDirectory: (value: string | undefined) => string | undefined;
  /** A file's or directory's real drive path, or `undefined` when it is missing or unresolvable. */
  readonly realLocation: (value: string) => string | undefined;
  /** The directory's entry names, or `undefined` when it cannot be listed. */
  readonly entryNames: (directory: string) => readonly string[] | undefined;
}

// An unlistable home is refused by `readRootRefusal` and counted as `unlistable`.
function listEntryNames(directory: string): readonly string[] | undefined {
  try {
    return readdirSync(directory);
  } catch {
    return undefined;
  }
}

const NODE_READ_ROOT_HOST: WindowsReadRootHost = {
  realDirectory: (value) => realDirectory(value),
  realLocation: (value) => realLocation(value),
  entryNames: listEntryNames,
};

// Whether `child` is `parent` or lies inside it, with Windows' case-insensitive comparison.
function windowsPathContains(parent: string, child: string): boolean {
  const relative = win32.relative(parent, child);
  const leaves = relative === ".." || relative.startsWith("..\\");
  return !leaves && !win32.isAbsolute(relative);
}

/** Why a toolchain folder is not granted to a step; closed, so the log names it without a path. */
export type WindowsReadRootRefusal = "drive-root" | "m2" | "credential" | "unlistable";

// The profile's credential stores, as the macOS profile denies them under the home, plus the
// Windows stores of the same kind (#4496). A read root may neither hold nor sit in one.
const WINDOWS_PROFILE_CREDENTIAL_LOCATIONS: readonly string[] = Object.freeze([
  ...NATIVE_HOME_DENIED_LOCATIONS,
  "AppData/Roaming/Microsoft/Credentials",
  "AppData/Local/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Protect",
  "AppData/Roaming/Microsoft/Crypto",
  "AppData/Roaming/GitHub CLI",
]);

// A drive's root directory (`D:\`): granting it would open the whole drive for reading.
const DRIVE_ROOT = /^[A-Za-z]:\\$/u;

// Each protected location (a folder or a file) where the profile names it and, when it differs,
// where it really lies.
function protectedFolders(named: readonly string[], host: WindowsReadRootHost): readonly string[] {
  return named.flatMap((folder) => {
    const resolved = host.realLocation(folder);
    return resolved === undefined || resolved === folder ? [folder] : [folder, resolved];
  });
}

function overlapsAny(root: string, folders: readonly string[]): boolean {
  return folders.some(
    (folder) => windowsPathContains(root, folder) || windowsPathContains(folder, root),
  );
}

// A drive root opens the whole drive. A folder that holds or sits inside the profile's `.m2` would
// hand a read of its settings and their credentials to the step; `MAVEN_HOME\conf` (Maven's own
// global settings) stays readable. The same holds for the profile's credential stores. All paths
// are real ones, and each protected folder is compared both where it is named and where it really
// lies, so a short name, a junction or a relocated folder cannot hide the overlap.
function readRootRefusal(
  root: string,
  protectedRoots: { readonly m2: readonly string[]; readonly credential: readonly string[] },
  host: WindowsReadRootHost,
): WindowsReadRootRefusal | undefined {
  if (DRIVE_ROOT.test(root)) return "drive-root";
  if (overlapsAny(root, protectedRoots.m2)) return "m2";
  if (overlapsAny(root, protectedRoots.credential)) return "credential";
  // A folder that cannot be listed cannot be shown free of credentials, so it is refused.
  const names = host.entryNames(root);
  if (names === undefined) return "unlistable";
  return names.some((name) => isCredentialNamedSegment(name)) ? "credential" : undefined;
}

type ReadRootAdmission = (root: string) => {
  readonly root?: string;
  readonly refusal?: WindowsReadRootRefusal;
};

// The admission of an already real folder against the profile's `.m2` and credential stores, named
// and resolved. They are resolved again on every admission, so one relocated after the supervisor
// was resolved is seen.
function realReadRootAdmission(profile: string, host: WindowsReadRootHost): ReadRootAdmission {
  const m2 = [win32.join(profile, ".m2")];
  const credential = WINDOWS_PROFILE_CREDENTIAL_LOCATIONS.map((location) =>
    win32.join(profile, location),
  );
  return (root) => {
    const refusal = readRootRefusal(
      root,
      { m2: protectedFolders(m2, host), credential: protectedFolders(credential, host) },
      host,
    );
    return refusal === undefined ? { root } : { refusal };
  };
}

/**
 * The read-root admission every toolchain folder of a step passes: the named folder's real path,
 * or `undefined` when it is none or is refused. Without a known profile nothing is admitted.
 */
export function windowsReadRootAdmission(
  profile: string | undefined,
  host: WindowsReadRootHost = NODE_READ_ROOT_HOST,
): (directory: string | undefined) => {
  readonly root?: string;
  readonly refusal?: WindowsReadRootRefusal;
} {
  if (profile === undefined) return () => ({});
  const admit = realReadRootAdmission(profile, host);
  return (directory) => {
    const root = host.realDirectory(directory);
    return root === undefined ? {} : admit(root);
  };
}

/** How many named homes each refusal left out, for the supervisor line. */
export type WindowsReadRootRefusals = Readonly<Record<WindowsReadRootRefusal, number>>;

type ToolchainName = (typeof READ_ROOT_VARIABLES)[number];

// Group names after resolving each once. Admit each real directory once and retain every
// alias to it, so a later grant can remove exactly the names that refer to that directory.
function realToolchainHomes(
  env: NodeJS.ProcessEnv,
  host: WindowsReadRootHost,
): ReadonlyMap<string, readonly ToolchainName[]> {
  const homes = new Map<string, ToolchainName[]>();
  for (const name of READ_ROOT_VARIABLES) {
    const folder = host.realDirectory(env[name]);
    if (folder !== undefined) homes.set(folder, [...(homes.get(folder) ?? []), name]);
  }
  return homes;
}

export function windowsStepReadRoots(
  env: NodeJS.ProcessEnv,
  host: WindowsReadRootHost = NODE_READ_ROOT_HOST,
): {
  readonly roots: readonly string[];
  readonly toolchainHomes?: WindowsStepSupervisor["toolchainHomes"];
  readonly profile: string | undefined;
  readonly refused: WindowsReadRootRefusals;
} {
  const profile = host.realDirectory(env.USERPROFILE);
  const refused = { "drive-root": 0, m2: 0, credential: 0, unlistable: 0 };
  if (profile === undefined) return { roots: Object.freeze([]), profile, refused };
  const admit = realReadRootAdmission(profile, host);
  const roots: string[] = [];
  const toolchainHomes: Partial<Record<ToolchainName, string>> = {};
  for (const [folder, names] of realToolchainHomes(env, host)) {
    const { root, refusal } = admit(folder);
    if (root !== undefined) {
      roots.push(root);
      for (const name of names) toolchainHomes[name] = root;
    }
    if (refusal !== undefined) refused[refusal] += 1;
  }
  return {
    roots: Object.freeze(roots),
    ...(roots.length === 0 ? {} : { toolchainHomes: Object.freeze(toolchainHomes) }),
    profile,
    refused: Object.freeze(refused),
  };
}

/**
 * The person's Maven repository (`%USERPROFILE%\.m2\repository`), which a Maven step reads
 * read-only and offline (#4492, ADR-0184); `.m2` itself, with its settings and their credentials,
 * is never granted.
 */
export function windowsMavenRepository(
  env: NodeJS.ProcessEnv,
  isDirectory: (path: string) => boolean = isRealDirectory,
): string | undefined {
  const profile = env.USERPROFILE;
  if (profile === undefined || !DRIVE_PATH.test(profile)) return undefined;
  const repository = win32.join(profile, ".m2", "repository");
  return isDirectory(repository) ? repository : undefined;
}

// What a step needs of the installed runtime, found the way the Coding activation finds it:
// packaged release, dev checkout, then the npm runtime package (#4491), so an installation whose
// Coding runs start has governed steps too. On the npm lane only the supervisor is located: the
// OpenCode payload tree is the sidecar's own launch attestation, not a step's. Nothing is
// remembered between resolutions: a refused discovery, or a runtime package reinstalled meanwhile,
// is seen by the next verification execution, which resolves its supervisor once.
function discoveredSupervisor(
  input: WindowsStepSupervisorInput,
  env: NodeJS.ProcessEnv,
): SupervisorRuntimeDiscovery | undefined {
  if (input.runtime !== undefined) {
    const runtime = input.runtime();
    return runtime === undefined ? undefined : { kind: "activated-runtime", runtime };
  }
  return discoverSupervisorRuntime(supervisorDiscoveryHost(input, env));
}

function supervisorDiscoveryHost(
  input: WindowsStepSupervisorInput,
  env: NodeJS.ProcessEnv,
): Parameters<typeof discoverSupervisorRuntime>[0] {
  return {
    env,
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
  };
}

function discoveredCandidates(
  input: WindowsStepSupervisorInput,
  env: NodeJS.ProcessEnv,
): readonly SupervisorRuntimeDiscovery[] {
  if (input.runtime === undefined) {
    return discoverSupervisorRuntimeCandidates(supervisorDiscoveryHost(input, env));
  }
  const found = discoveredSupervisor(input, env);
  return found === undefined ? [] : [found];
}

/** How long each byte attestation of a resolution took, in whole milliseconds. */
export interface WindowsStepAttestationTimings {
  readonly supervisorMs: number;
  readonly stepNodeMs: number;
}

export interface WindowsStepSupervisorInput {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly activityLog: ServerLogSink;
  readonly correlationId?: string | undefined;
  /** Injectable for tests; defaults to the runtime the Coding activation finds. */
  readonly runtime?: (() => ResolvedPortableOpenCodeRuntime | undefined) | undefined;
  /** Injectable for tests; defaults to the person's `.m2\repository` when it is a real folder. */
  readonly mavenRepository?: ((env: NodeJS.ProcessEnv) => string | undefined) | undefined;
  /** Injectable for tests; defaults to `subst.exe` in this logon session. */
  readonly driveHost?: WindowsDriveHost | undefined;
  /** Directory lookups for initial admission and the live checks on each step. */
  readonly readRootHost?: WindowsReadRootHost | undefined;
  /** Injectable for tests; defaults to the step Node.js pin compiled into this server. */
  readonly stepNodePin?: (() => NpmLaneStepNodeApproval | undefined) | undefined;
  /**
   * The start check of the supervisor, asked before a step is framed to it and, for an authorized
   * Workbench step, before the host is chosen.
   */
  readonly probeHelperLaunch?: HelperLaunchProbe | undefined;
  /** Hermetic test seam: the clock the attestation durations are measured with. */
  readonly now?: (() => number) | undefined;
}

/** The supervisor to attest: where it is, and the digest and size it must carry. */
interface SupervisorCandidate {
  readonly helperPath: string;
  readonly pin: string;
  readonly sizeBytes?: number | undefined;
}

type SupervisorBinary =
  | { readonly outcome: "available"; readonly helperPath: string; readonly pin: string }
  | { readonly outcome: "no-runtime" | "no-pin" | "pin-mismatch" | "unreadable" };

type SupervisorSelection =
  { readonly candidate: SupervisorCandidate } | { readonly outcome: "no-runtime" | "no-pin" };

function supervisorSelection(found: SupervisorRuntimeDiscovery | undefined): SupervisorSelection {
  if (found === undefined) return { outcome: "no-runtime" };
  if (found.kind === "npm-supervisor") {
    return {
      candidate: {
        helperPath: found.supervisorPath,
        pin: found.sha256,
        sizeBytes: found.sizeBytes,
      },
    };
  }
  const helperPath = found.runtime.nativeHelperPath;
  if (helperPath === undefined) return { outcome: "no-runtime" };
  const pin = windowsGatewayHelperPin(found.runtime);
  return pin === undefined ? { outcome: "no-pin" } : { candidate: { helperPath, pin } };
}

// Whether the file is there at the pinned size; the digest is compared by the caller.
function candidateSizeMatches(candidate: SupervisorCandidate): boolean {
  if (!existsSync(candidate.helperPath)) return false;
  return (
    candidate.sizeBytes === undefined || statSync(candidate.helperPath).size === candidate.sizeBytes
  );
}

function attestedBinary(candidate: SupervisorCandidate, sha256: string): SupervisorBinary {
  return sha256 === candidate.pin
    ? { outcome: "available", helperPath: candidate.helperPath, pin: candidate.pin }
    : { outcome: "pin-mismatch" };
}

// Whether the installed bytes carry the pin now, read once; each step's copy is verified again when
// written. Never remembered: the next verification reads the bytes it is about to execute.
async function attestSupervisor(
  selection: SupervisorSelection,
  sha256: (path: string) => Promise<string>,
  correlationId: string | undefined,
): Promise<SupervisorBinary> {
  if (!("candidate" in selection)) return { outcome: selection.outcome };
  const { candidate } = selection;
  try {
    if (!candidateSizeMatches(candidate)) return { outcome: "pin-mismatch" };
    return attestedBinary(candidate, await sha256(candidate.helperPath));
  } catch (error) {
    return reportUnreadableSupervisor(error, correlationId);
  }
}

function attestSupervisorSync(
  selection: SupervisorSelection,
  correlationId: string | undefined,
): SupervisorBinary {
  if (!("candidate" in selection)) return { outcome: selection.outcome };
  const { candidate } = selection;
  try {
    if (!candidateSizeMatches(candidate)) return { outcome: "pin-mismatch" };
    return attestedBinary(candidate, sha256FileSync(candidate.helperPath));
  } catch (error) {
    return reportUnreadableSupervisor(error, correlationId);
  }
}

// A supervisor that cannot be read to attest it (unreadable, or gone after it was found) is no
// supervisor: the verification never aborts on it, and `unreadable` tells it from a pin mismatch.
function reportUnreadableSupervisor(
  error: unknown,
  correlationId: string | undefined,
): SupervisorBinary {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "editor.verification.windows-step-supervisor.unreadable",
      source: "editor.verification.windows-step-supervisor",
      error,
      redact: () => "The Windows step supervisor could not be read to verify it.",
    }),
  );
  return { outcome: "unreadable" };
}

// Every caller gets a denial. Only an attested Workbench can act on a typed non-start.
// A changed digest, invalid file or unknown failure always stays a plain denial.
function verifiedCopy(
  helperPath: string,
  pin: string,
  correlationId: string | undefined,
): VerifiedHelperExecutionCopy {
  try {
    return verifiedHelperExecutionCopy(helperPath, pin, { correlationId });
  } catch (error) {
    throw verifiedCopyRefusal(error, correlationId);
  }
}

function verifiedCopyRefusal(
  error: unknown,
  correlationId: string | undefined,
): CommandDeniedError {
  const unavailable = unavailableHelperPreparation(error);
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "editor.verification.windows-step-supervisor.copy-refused",
      source: "editor.verification.windows-step-supervisor",
      error,
      redact: () =>
        unavailable === undefined
          ? "The Windows step supervisor could not be verified against its pin."
          : "Windows could not prepare the step supervisor copy.",
    }),
  );
  // Not a refusal: another attempt can get the answer, so this never selects a run without it.
  if (unavailable === "probe-waiting")
    return new CommandDeniedError(
      ISOLATION_UNAVAILABLE_DENIAL_PREFIX + STEP_SUPERVISOR_WAITING,
      "keiko-runtime-supervisor.exe",
    );
  if (unavailable !== undefined)
    return new WindowsStepUnavailableError("keiko-runtime-supervisor.exe", unavailable);
  return new CommandDeniedError(
    `${ISOLATION_UNAVAILABLE_DENIAL_PREFIX}the Windows step supervisor could not be verified against its pin`,
    "keiko-runtime-supervisor.exe",
  );
}

function discardCopy(
  copy: VerifiedHelperExecutionCopy,
  correlationId: string | undefined,
): Promise<void> {
  return discardVerifiedHelperCopy(copy, {
    operation: "editor.verification.windows-step-supervisor.cleanup",
    source: "editor.verification.windows-step-supervisor",
    correlationId,
  });
}

/**
 * Each step's private copy, written from the verified bytes, with a drive letter for each of the
 * step's granted directories; both are removed when the step ends.
 */
function bindVerifiedCopy(
  copy: VerifiedHelperExecutionCopy,
  grantedRoots: readonly string[],
  drives: WindowsStepDriveScope,
  discard: () => Promise<void>,
): WindowsStepSupervisorCopy {
  let mapped: readonly WindowsStepDrive[];
  let released = false;
  let stranded = false;
  try {
    mapped = mapWindowsStepDrives(grantedRoots, drives, (): void => {
      stranded = true;
    });
  } catch (error) {
    void discard();
    throw error;
  }
  return {
    path: copy.path,
    drives: mapped,
    release: (): void => {
      released = unmapWindowsStepDrives(mapped, drives) && !stranded;
      void discard();
    },
    drivesReleased: (): boolean => released,
    refused: (code, launched): void => {
      drives.activityLog.write(
        activityLogEvent(
          WINDOWS_STEP_REFUSED_OPERATION,
          {
            level: "warn",
            errorKind: "unavailable",
            correlationId: drives.correlationId ?? UNKNOWN_CORRELATION_ID,
          },
          { phase: launched ? "after-launch" : "before-launch", refusalCode: code },
        ),
      );
    },
  };
}

// A program that application control puts in the supervisor's place may start and then say nothing,
// so a step framed to it would wait for an answer until its whole wall time is spent. It has to
// identify itself first, within the start check's own allowance.
async function assertSupervisorStarts(
  probe: HelperLaunchProbe,
  copy: VerifiedHelperExecutionCopy,
  drives: WindowsStepDriveScope,
  signal: AbortSignal,
): Promise<void> {
  const { correlationId } = drives;
  let outcome: HelperLaunchProbeOutcome;
  try {
    outcome = await probe(copy.path, signal, copy.source, "use", correlationId);
  } catch (error) {
    signal.throwIfAborted();
    // Keiko is closing and ended the wait: no step may start on a verdict that never came.
    if (error instanceof Error && error.name === "AbortError") throw error;
    // A check that could not run is no verdict and is recorded by the probe itself; the step stays
    // under the supervisor and reports its own failure.
    return;
  }
  if (outcome === "started" || outcome === "probe-failed") return;
  // Written for every refused step: a remembered verdict leaves no probe line under this run's id.
  drives.activityLog.write(
    activityLogEvent(
      WINDOWS_STEP_REFUSED_OPERATION,
      {
        level: "warn",
        errorKind: "unavailable",
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      },
      { phase: "before-launch", refusalCode: 0, startCheck: outcome },
    ),
  );
  throw new WindowsStepUnavailableError("keiko-runtime-supervisor.exe", outcome);
}

async function prepareStepSupervisorCopy(
  helperPath: string,
  pin: string,
  drives: WindowsStepDriveScope,
  signal: AbortSignal,
  probe: HelperLaunchProbe,
): Promise<PreparedWindowsStepSupervisorCopy> {
  const { correlationId } = drives;
  let copy: VerifiedHelperExecutionCopy;
  try {
    copy = await prepareVerifiedHelperExecutionCopy(helperPath, pin, { correlationId, signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw verifiedCopyRefusal(error, correlationId);
  }
  let removal: Promise<void> | undefined;
  // A check still watching its program keeps the file until that program ends.
  const discard = (): Promise<void> => (removal ??= discardCopy(copy, correlationId));
  try {
    await assertSupervisorStarts(probe, copy, drives, signal);
  } catch (error) {
    await discard();
    throw error;
  }
  return {
    acquire: (grantedRoots) => bindVerifiedCopy(copy, grantedRoots, drives, discard),
    discard,
  };
}

// The one supervisor line a resolution writes: counts, closed values and flags, never a path.
function recordResolution(
  input: WindowsStepSupervisorInput,
  resolved: {
    readonly outcome: SupervisorBinary["outcome"];
    readonly readRoots: readonly string[];
    readonly refused: WindowsReadRootRefusals;
    readonly profile: string | undefined;
    readonly mavenRepository: string | undefined;
    readonly stepNode: ReturnType<typeof resolveStepNode>;
  },
): void {
  const { refused, stepNode } = resolved;
  input.activityLog.write(
    activityLogEvent(
      WINDOWS_STEP_SUPERVISOR_OPERATION,
      { correlationId: input.correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        outcome: resolved.outcome,
        readRootCount: resolved.readRoots.length,
        readRootRefusedDriveRootCount: refused["drive-root"],
        readRootRefusedM2Count: refused.m2,
        readRootRefusedCredentialCount: refused.credential,
        readRootRefusedUnlistableCount: refused.unlistable,
        profileKnown: resolved.profile !== undefined,
        mavenRepository: resolved.mavenRepository !== undefined,
        stepNode: stepNode.outcome,
        stepNodeMismatch: stepNode.outcome === "mismatch" ? stepNode.mismatch : "none",
      },
    ),
  );
}

// The read roots and Maven directory are the same for every installed supervisor candidate.
interface ResolutionPlan {
  readonly env: NodeJS.ProcessEnv;
  readonly readRoots: readonly string[];
  readonly toolchainHomes?: WindowsStepSupervisor["toolchainHomes"];
  readonly profile: string | undefined;
  readonly refused: WindowsReadRootRefusals;
  readonly mavenRepository: string | undefined;
}

function planResolution(input: WindowsStepSupervisorInput): ResolutionPlan {
  const env = input.env ?? process.env;
  const {
    roots: readRoots,
    toolchainHomes,
    profile,
    refused,
  } = windowsStepReadRoots(env, input.readRootHost);
  const mavenRepository = (input.mavenRepository ?? windowsMavenRepository)(env);
  return {
    env,
    readRoots,
    ...(toolchainHomes === undefined ? {} : { toolchainHomes }),
    profile,
    refused,
    mavenRepository,
  };
}

function stepNodeInput(
  binary: SupervisorBinary,
  pin: NpmLaneStepNodeApproval | undefined,
  correlationId: string | undefined,
): Parameters<typeof resolveStepNode>[0] {
  return {
    supervisorPath: binary.outcome === "available" ? binary.helperPath : undefined,
    pin,
    isDirectory: isRealDirectory,
    correlationId,
  };
}

// The supervisor the steps are framed to, once its bytes and the step Node.js are attested.
function finishResolution(
  input: WindowsStepSupervisorInput,
  plan: ResolutionPlan,
  binary: SupervisorBinary,
  stepNode: ReturnType<typeof resolveStepNode>,
): WindowsStepSupervisor | undefined {
  const { env, readRoots, profile, refused, mavenRepository } = plan;
  // Checked again for each step's own toolchain folder, so a credential added later is seen too.
  const admitReadRoot = windowsReadRootAdmission(profile, input.readRootHost);
  recordResolution(input, {
    outcome: binary.outcome,
    readRoots,
    refused,
    profile,
    mavenRepository,
    stepNode,
  });
  if (binary.outcome !== "available") return undefined;
  const drives: WindowsStepDriveScope = {
    host: input.driveHost ?? nodeWindowsDriveHost(env),
    activityLog: input.activityLog,
    correlationId: input.correlationId,
  };
  return {
    acquire: (grantedRoots): WindowsStepSupervisorCopy => {
      const copy = verifiedCopy(binary.helperPath, binary.pin, drives.correlationId);
      return bindVerifiedCopy(copy, grantedRoots, drives, () =>
        discardCopy(copy, drives.correlationId),
      );
    },
    prepare: (signal) =>
      prepareStepSupervisorCopy(
        binary.helperPath,
        binary.pin,
        drives,
        signal,
        input.probeHelperLaunch ?? probeWindowsHelperLaunch,
      ),
    readRoots,
    ...(plan.toolchainHomes === undefined ? {} : { toolchainHomes: plan.toolchainHomes }),
    omittedToolchainRoots: (count): void => {
      omittedToolchainRoots(drives, count);
    },
    profile,
    admitReadRoot: (directory) => admitReadRoot(directory).root,
    mavenRepository,
    ...(stepNode.outcome === "patched"
      ? { stepNode: windowsStepNodeFor(stepNode, input), npmCopies: windowsStepNpmCopies(input) }
      : {}),
  };
}

/** A resolved supervisor and how long its two byte attestations took. */
export type WorkbenchStepProbe = (
  signal: AbortSignal,
) => Promise<HelperLaunchProbeOutcome | HelperUnavailable | undefined>;

export interface AttestedWindowsStepSupervisor {
  readonly probeWorkbench?: WorkbenchStepProbe | undefined;
  readonly supervisor: WindowsStepSupervisor | undefined;
  readonly attestation: WindowsStepAttestationTimings;
}

interface AttestedSupervisorCandidate {
  readonly binary: SupervisorBinary;
  readonly stepNode: ReturnType<typeof resolveStepNode>;
  readonly attestation: WindowsStepAttestationTimings;
}

async function attestCandidate(
  discovery: SupervisorRuntimeDiscovery | undefined,
  pin: NpmLaneStepNodeApproval | undefined,
  correlationId: string | undefined,
  clock: () => number,
): Promise<AttestedSupervisorCandidate> {
  const started = clock();
  const binary = await attestSupervisor(
    supervisorSelection(discovery),
    sha256FileAsync,
    correlationId,
  );
  const stepNodeStarted = clock();
  const stepNode = await resolveStepNodeAsync(stepNodeInput(binary, pin, correlationId));
  return {
    binary,
    stepNode,
    attestation: {
      supervisorMs: Math.max(0, stepNodeStarted - started),
      stepNodeMs: Math.max(0, clock() - stepNodeStarted),
    },
  };
}

function attestPreferredSupervisor(
  candidates: readonly SupervisorRuntimeDiscovery[],
  input: WindowsStepSupervisorInput,
): Promise<AttestedSupervisorCandidate> {
  const pin = (input.stepNodePin ?? windowsStepNodePin)();
  const clock = input.now ?? Date.now;
  const [first, ...later] = candidates;
  return later.reduce(
    async (previous, candidate) => {
      const preferred = await previous;
      if (
        preferred.binary.outcome === "available" &&
        (pin === undefined || preferred.stepNode.outcome === "patched")
      )
        return preferred;

      const attested = await attestCandidate(candidate, pin, input.correlationId, clock);
      const selected =
        attested.binary.outcome === "available" &&
        (preferred.binary.outcome !== "available" || attested.stepNode.outcome === "patched")
          ? attested
          : preferred;
      return {
        ...selected,
        attestation: {
          supervisorMs: preferred.attestation.supervisorMs + attested.attestation.supervisorMs,
          stepNodeMs: preferred.attestation.stepNodeMs + attested.attestation.stepNodeMs,
        },
      };
    },
    attestCandidate(first, pin, input.correlationId, clock),
  );
}

// A failed strict discovery is ambiguous. Only a verified Workbench installation can
// confirm that its optional image is absent. Never reinterpret a refused pin.
function verifiedAbsence(input: WindowsStepSupervisorInput): HelperUnavailable | undefined {
  const runtime =
    input.runtime === undefined
      ? discoverActivatedRuntime({
          ...supervisorDiscoveryHost(input, input.env ?? process.env),
          workbench: true,
        })
      : input.runtime();
  return runtime === undefined ? undefined : unavailableWindowsSupervisor(runtime);
}

function workbenchStepProbe(
  input: WindowsStepSupervisorInput,
  binary: SupervisorBinary,
): WorkbenchStepProbe {
  return async (signal) => {
    signal.throwIfAborted();
    if (binary.outcome !== "available") {
      return binary.outcome === "no-runtime" || binary.outcome === "unreadable"
        ? verifiedAbsence(input)
        : undefined;
    }
    const { correlationId } = input;
    let copy: VerifiedHelperExecutionCopy;
    try {
      copy = await prepareVerifiedHelperExecutionCopy(binary.helperPath, binary.pin, {
        correlationId,
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      const reason = unavailableHelperPreparation(error);
      if (reason === undefined) throw error;
      return reason;
    }
    try {
      return await (input.probeHelperLaunch ?? probeWindowsHelperLaunch)(
        copy.path,
        signal,
        copy.source,
        "use",
        correlationId,
      );
    } finally {
      await discardCopy(copy, correlationId);
    }
  };
}

/**
 * The supervisor a verification run's steps are framed to on Windows, resolved without blocking the
 * event loop, with the duration of each attestation. A verification checks only what its steps
 * execute: the supervisor (size and digest, read once) and the step Node.js (hashed on every use);
 * never the OpenCode payload tree. Nothing is cached: every resolution reads the bytes again.
 */
export async function attestWindowsStepSupervisor(
  input: WindowsStepSupervisorInput,
): Promise<AttestedWindowsStepSupervisor> {
  const none = { supervisorMs: 0, stepNodeMs: 0 };
  if ((input.platform ?? process.platform) !== "win32") {
    return { supervisor: undefined, attestation: none };
  }
  const plan = planResolution(input);
  const { binary, stepNode, attestation } = await attestPreferredSupervisor(
    discoveredCandidates(input, plan.env),
    input,
  );
  return {
    supervisor: finishResolution(input, plan, binary, stepNode),
    attestation,
    probeWorkbench: workbenchStepProbe(input, binary),
  };
}

/** The supervisor of `attestWindowsStepSupervisor`, without the timings. */
export async function resolveWindowsStepSupervisor(
  input: WindowsStepSupervisorInput,
): Promise<WindowsStepSupervisor | undefined> {
  return (await attestWindowsStepSupervisor(input)).supervisor;
}

/**
 * The same resolution for the one synchronous caller (the workflow dispatch's capability probe),
 * which has no request stream to keep flowing. Same checks, same bytes read, nothing cached.
 */
export function resolveWindowsStepSupervisorSync(
  input: WindowsStepSupervisorInput,
): WindowsStepSupervisor | undefined {
  if ((input.platform ?? process.platform) !== "win32") return undefined;
  const plan = planResolution(input);
  const selection = supervisorSelection(discoveredSupervisor(input, plan.env));
  const binary = attestSupervisorSync(selection, input.correlationId);
  const pin = (input.stepNodePin ?? windowsStepNodePin)();
  return finishResolution(
    input,
    plan,
    binary,
    resolveStepNode(stepNodeInput(binary, pin, input.correlationId)),
  );
}
