import { lstatSync, readdirSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { win32 } from "node:path";
import {
  assertWindowsLocalVolume,
  assertWindowsLocalVolumeAsync,
} from "@oscharko-dev/keiko-security/windows-local-volume";
import {
  inspectWindowsOwnerPrivateFiles,
  inspectWindowsOwnerPrivateFilesAsync,
  protectWindowsOwnerPrivateFile,
  protectWindowsOwnerPrivateFileAsync,
  windowsOwnerPrivateDirectoryVerdict,
  windowsOwnerPrivateVerdict,
  type WindowsOwnerPrivateFacts,
  type WindowsOwnerPrivateInspection,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitServerDiagnostic } from "../diagnostics-log.js";
import { processServerLogSinkFor } from "../process-log-sink.js";
import { isWindowsLocalDriveFilePath } from "../windowsHostPath.js";

interface CheckedDirectory {
  readonly path: string;
  readonly identity: BigIntStats;
}

export interface WindowsHelperCopyCustody<Prepared = void> {
  readonly root: string;
  readonly protect: (directory: CheckedDirectory) => Prepared;
  readonly attest: (directory: CheckedDirectory, path: string, opened: BigIntStats) => Prepared;
}

type CopyCustodyStage = "profile" | "ancestor" | "parent" | "directory" | "file";

function unsafeCopy(): never {
  throw new Error("native-runtime-helper-copy-not-owner-private");
}

function verifyCopyStage<T>(correlationId: string, stage: CopyCustodyStage, check: () => T): T {
  try {
    return check();
  } catch (error) {
    recordCopyStageRefusal(correlationId, stage);
    throw error;
  }
}

async function verifyCopyStageAsync<T>(
  correlationId: string,
  stage: CopyCustodyStage,
  signal: AbortSignal,
  check: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  try {
    const result = await check();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    recordCopyStageRefusal(correlationId, stage);
    throw error;
  }
}

function recordCopyStageRefusal(correlationId: string, stage: CopyCustodyStage): void {
  emitServerDiagnostic(undefined, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "coding.runtime.native-helper",
    source: "coding.runtime.native-helper",
    errorClass: "WindowsHelperCopyCustodyFailure",
    message: "runtime-turn-failed",
    code: `stage=windows-helper-copy:reason=${stage}`,
  });
}

function copyParent(): string {
  // Unlike homedir() on Windows, userInfo obtains the profile from the OS account, independent
  // of USERPROFILE, LOCALAPPDATA, and the process's temporary-directory settings.
  const profile = win32.normalize(userInfo().homedir);
  if (!isWindowsLocalDriveFilePath(profile) || win32.parse(profile).root === profile)
    return unsafeCopy();
  return profile;
}

function directoryChain(root: string): readonly string[] {
  const paths = [root];
  let child = root;
  for (;;) {
    const parent = win32.dirname(child);
    if (parent === child) return paths.reverse();
    paths.push(parent);
    child = parent;
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function inspectedFact(
  inspection: WindowsOwnerPrivateInspection,
  index: number,
): WindowsOwnerPrivateFacts {
  return inspection.files[index] ?? unsafeCopy();
}

function attestDirectory(
  path: string,
  index: number,
  inspection: WindowsOwnerPrivateInspection,
  policy: "none" | "directory-ancestor" | "directory-parent",
): CheckedDirectory {
  const identity = lstatSync(path, { bigint: true });
  const verdict = windowsOwnerPrivateDirectoryVerdict(
    inspectedFact(inspection, index),
    inspection.principal,
    identity,
    policy,
  );
  if (!identity.isDirectory() || verdict.kind !== "owner-private") return unsafeCopy();
  return { path, identity };
}

function attestOpenedCopy(
  path: string,
  opened: BigIntStats,
  inspection: WindowsOwnerPrivateInspection,
  index: number,
): void {
  const current = lstatSync(path, { bigint: true });
  const facts = inspectedFact(inspection, index);
  if (facts.kind !== "facts" || facts.links !== 1) return unsafeCopy();
  const verdict = windowsOwnerPrivateVerdict(facts, inspection.principal, opened, "none");
  if (
    !current.isFile() ||
    current.nlink !== 1n ||
    !sameIdentity(current, opened) ||
    !opened.isFile() ||
    opened.nlink !== 1n ||
    verdict.kind !== "owner-private"
  )
    unsafeCopy();
}

function attestParent(
  root: string,
  path: string,
  index: number,
  inspection: WindowsOwnerPrivateInspection,
  correlationId: string,
): CheckedDirectory {
  return path === root
    ? verifyCopyStage(correlationId, "parent", () =>
        attestDirectory(path, index, inspection, "directory-parent"),
      )
    : verifyCopyStage(correlationId, "ancestor", () =>
        attestDirectory(path, index, inspection, "directory-ancestor"),
      );
}

function assertFreshCopyDirectory({ path, identity }: CheckedDirectory): void {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || !sameIdentity(current, identity) || readdirSync(path).length !== 0)
    unsafeCopy();
}

interface CheckedProfile {
  readonly root: string;
  readonly account: string;
  readonly parents: readonly CheckedDirectory[];
  readonly correlationId: string;
}

function checkedProfile(
  root: string,
  paths: readonly string[],
  inspection: WindowsOwnerPrivateInspection,
  correlationId: string,
): CheckedProfile {
  return {
    root,
    account: inspection.principal.userSid,
    parents: paths.map((path, index) => attestParent(root, path, index, inspection, correlationId)),
    correlationId,
  };
}

function attestCopyDirectory(
  profile: CheckedProfile,
  directory: CheckedDirectory,
  facts: WindowsOwnerPrivateInspection,
): void {
  if (facts.principal.userSid !== profile.account) return unsafeCopy();
  const checked = attestDirectory(directory.path, profile.parents.length, facts, "none");
  if (!sameIdentity(checked.identity, directory.identity)) unsafeCopy();
}

function attestProfileParents(profile: CheckedProfile, facts: WindowsOwnerPrivateInspection): void {
  const { root, parents, correlationId } = profile;
  parents.forEach(({ path: folder, identity }, index) => {
    verifyCopyStage(correlationId, folder === root ? "parent" : "ancestor", () => {
      const policy = folder === root ? "directory-parent" : "directory-ancestor";
      const current = attestDirectory(folder, index, facts, policy);
      if (!sameIdentity(current.identity, identity)) unsafeCopy();
    });
  });
}

function attestCopyFile(
  profile: CheckedProfile,
  facts: WindowsOwnerPrivateInspection,
  path: string,
  opened: BigIntStats,
): void {
  attestProfileParents(profile, facts);
  verifyCopyStage(profile.correlationId, "file", () => {
    attestOpenedCopy(path, opened, facts, profile.parents.length + 1);
  });
}

function allocationProfile(correlationId: string): CheckedProfile {
  const securityLogSink = processServerLogSinkFor(correlationId);
  const root = verifyCopyStage(correlationId, "profile", () => {
    const profile = copyParent();
    assertWindowsLocalVolume(profile, { securityLogSink });
    return profile;
  });
  const paths = directoryChain(root);
  const inspection = verifyCopyStage(correlationId, "ancestor", () =>
    inspectWindowsOwnerPrivateFiles(paths, { securityLogSink }),
  );
  return checkedProfile(root, paths, inspection, correlationId);
}

async function prepareAllocationProfile(
  signal: AbortSignal,
  correlationId: string,
  select: () => string,
): Promise<CheckedProfile> {
  const check = { securityLogSink: processServerLogSinkFor(correlationId) };
  const root = await verifyCopyStageAsync(correlationId, "profile", signal, async () => {
    const profile = select();
    await assertWindowsLocalVolumeAsync(profile, signal, check);
    return profile;
  });
  const paths = directoryChain(root);
  const inspection = await verifyCopyStageAsync(correlationId, "ancestor", signal, () =>
    inspectWindowsOwnerPrivateFilesAsync(paths, check, signal),
  );
  return checkedProfile(root, paths, inspection, correlationId);
}

export interface WindowsRunStateCustody {
  readonly localAppData: string;
  readonly protect: (base: string) => Promise<void>;
  readonly inspect: (parent: string, base?: string) => Promise<void>;
}

// An inherited variable cannot nominate a different tree, even on another local disk.
// The volume and every ancestor (including AppData and Local) must also pass custody.
function checkedLocalAppData(): string {
  const local = win32.join(copyParent(), "AppData", "Local");
  const configured = process.env.LOCALAPPDATA;
  if (
    configured === undefined ||
    !isWindowsLocalDriveFilePath(configured) ||
    win32.relative(local, configured) !== ""
  )
    return unsafeCopy();
  return local;
}

/** Reuse the supervisor's local account and ancestor proof for private Windows run state. */
export async function prepareWindowsRunStateCustody(
  signal: AbortSignal,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): Promise<WindowsRunStateCustody> {
  const profile = await prepareAllocationProfile(signal, correlationId, checkedLocalAppData);
  const { root, parents } = profile;
  let parentIdentity: BigIntStats | undefined;
  const securityLogSink = processServerLogSinkFor(correlationId);
  return {
    localAppData: root,
    protect(base): Promise<void> {
      return verifyCopyStageAsync(correlationId, "directory", signal, () => {
        assertFreshCopyDirectory({ path: base, identity: lstatSync(base, { bigint: true }) });
        const options = { inheritToChildren: true, securityLogSink };
        return protectWindowsOwnerPrivateFileAsync(base, options, signal);
      });
    },
    inspect(parent, base): Promise<void> {
      return verifyCopyStageAsync(correlationId, "directory", signal, async () => {
        const paths = [...parents.map(({ path }) => path), parent];
        if (base !== undefined) paths.push(base);
        const facts = await inspectWindowsOwnerPrivateFilesAsync(
          paths,
          { securityLogSink },
          signal,
        );
        if (facts.principal.userSid !== profile.account) unsafeCopy();
        attestProfileParents(profile, facts);
        const current = attestDirectory(parent, parents.length, facts, "none");
        if (parentIdentity !== undefined && !sameIdentity(parentIdentity, current.identity))
          unsafeCopy();
        parentIdentity = current.identity;
        if (base !== undefined) attestDirectory(base, parents.length + 1, facts, "none");
      });
    },
  };
}

/** Proves the Windows allocation root before creation, then re-proves it with the opened copy. */
export function windowsHelperCopyCustody(
  correlationId: string = UNKNOWN_CORRELATION_ID,
): WindowsHelperCopyCustody {
  const securityLogSink = processServerLogSinkFor(correlationId);
  const profile = allocationProfile(correlationId);
  const { root } = profile;
  const paths = profile.parents.map(({ path }) => path);
  return {
    root,
    protect(directory): void {
      verifyCopyStage(correlationId, "directory", () => {
        assertFreshCopyDirectory(directory);
        protectWindowsOwnerPrivateFile(directory.path, {
          inheritToChildren: true,
          securityLogSink,
        });
      });
    },
    attest(directory, path, opened): void {
      const current = verifyCopyStage(correlationId, "directory", () => {
        const facts = inspectWindowsOwnerPrivateFiles([...paths, directory.path, path], {
          securityLogSink,
        });
        attestCopyDirectory(profile, directory, facts);
        return facts;
      });
      attestCopyFile(profile, current, path, opened);
    },
  };
}

/** Performs the same custody checks off the listener's event loop under its original signal. */
export async function prepareWindowsHelperCopyCustody(
  signal: AbortSignal,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): Promise<WindowsHelperCopyCustody<Promise<void>>> {
  const securityLogSink = processServerLogSinkFor(correlationId);
  const check = { securityLogSink };
  const profile = await prepareAllocationProfile(signal, correlationId, copyParent);
  const { root } = profile;
  const paths = profile.parents.map(({ path }) => path);
  return {
    root,
    protect(directory): Promise<void> {
      return verifyCopyStageAsync(correlationId, "directory", signal, () => {
        assertFreshCopyDirectory(directory);
        return protectWindowsOwnerPrivateFileAsync(
          directory.path,
          { inheritToChildren: true, securityLogSink },
          signal,
        );
      });
    },
    async attest(directory, path, opened): Promise<void> {
      const current = await verifyCopyStageAsync(correlationId, "directory", signal, async () => {
        const facts = await inspectWindowsOwnerPrivateFilesAsync(
          [...paths, directory.path, path],
          check,
          signal,
        );
        signal.throwIfAborted();
        attestCopyDirectory(profile, directory, facts);
        return facts;
      });
      attestCopyFile(profile, current, path, opened);
    },
  };
}
