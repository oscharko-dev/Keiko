import { lstatSync, readdirSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { win32 } from "node:path";
import { assertWindowsLocalVolume } from "@oscharko-dev/keiko-security/windows-local-volume";
import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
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

export interface WindowsHelperCopyCustody {
  readonly root: string;
  readonly protect: (directory: CheckedDirectory) => void;
  readonly attest: (directory: CheckedDirectory, path: string, opened: BigIntStats) => void;
}

type CopyCustodyStage = "profile" | "ancestor" | "parent" | "directory" | "file";

function unsafeCopy(): never {
  throw new Error("native-runtime-helper-copy-not-owner-private");
}

function verifyCopyStage<T>(correlationId: string, stage: CopyCustodyStage, check: () => T): T {
  try {
    return check();
  } catch (error) {
    emitServerDiagnostic(undefined, {
      correlationId,
      timestamp: new Date().toISOString(),
      operation: "coding.runtime.native-helper",
      source: "coding.runtime.native-helper",
      errorClass: "WindowsHelperCopyCustodyFailure",
      message: "runtime-turn-failed",
      code: `stage=windows-helper-copy:reason=${stage}`,
    });
    throw error;
  }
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

function protectCopyDirectory(
  { path, identity }: CheckedDirectory,
  securityLogSink: ReturnType<typeof processServerLogSinkFor>,
): void {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || !sameIdentity(current, identity) || readdirSync(path).length !== 0)
    unsafeCopy();
  protectWindowsOwnerPrivateFile(path, { inheritToChildren: true, securityLogSink });
}

/** Proves the Windows allocation root before creation, then re-proves it with the opened copy. */
export function windowsHelperCopyCustody(
  correlationId: string = UNKNOWN_CORRELATION_ID,
): WindowsHelperCopyCustody {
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
  const parents = paths.map((path, index) =>
    attestParent(root, path, index, inspection, correlationId),
  );
  const account = inspection.principal.userSid;
  return {
    root,
    protect(directory): void {
      verifyCopyStage(correlationId, "directory", () => {
        protectCopyDirectory(directory, securityLogSink);
      });
    },
    attest(directory, path, opened): void {
      const current = verifyCopyStage(correlationId, "directory", () => {
        const facts = inspectWindowsOwnerPrivateFiles([...paths, directory.path, path], {
          securityLogSink,
        });
        if (facts.principal.userSid !== account) return unsafeCopy();
        const checked = attestDirectory(directory.path, parents.length, facts, "none");
        if (!sameIdentity(checked.identity, directory.identity)) return unsafeCopy();
        return facts;
      });
      parents.forEach(({ path: folder, identity }, index) => {
        verifyCopyStage(correlationId, folder === root ? "parent" : "ancestor", () => {
          const policy = folder === root ? "directory-parent" : "directory-ancestor";
          if (!sameIdentity(attestDirectory(folder, index, current, policy).identity, identity))
            unsafeCopy();
        });
      });
      verifyCopyStage(correlationId, "file", () => {
        attestOpenedCopy(path, opened, current, parents.length + 1);
      });
    },
  };
}
