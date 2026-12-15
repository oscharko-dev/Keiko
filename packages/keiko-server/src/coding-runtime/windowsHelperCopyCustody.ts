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

function unsafeCopy(): never {
  throw new Error("native-runtime-helper-copy-not-owner-private");
}

function copyParent(): string {
  // Unlike homedir() on Windows, userInfo obtains the profile from the OS account, independent
  // of USERPROFILE, LOCALAPPDATA, and the process's temporary-directory settings.
  const profile = userInfo().homedir;
  if (!isWindowsLocalDriveFilePath(profile) || win32.parse(profile).root === profile)
    return unsafeCopy();
  return win32.join(profile, "AppData", "Local");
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
  policy: "none" | "directory-ancestor",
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

/** Proves the Windows allocation root before creation, then re-proves it with the opened copy. */
export function windowsHelperCopyCustody(
  correlationId: string = UNKNOWN_CORRELATION_ID,
): WindowsHelperCopyCustody {
  const root = copyParent();
  const securityLogSink = processServerLogSinkFor(correlationId);
  assertWindowsLocalVolume(root, { securityLogSink });
  const paths = directoryChain(root);
  const inspection = inspectWindowsOwnerPrivateFiles(paths, { securityLogSink });
  const parents = paths.map((path, index) =>
    attestDirectory(path, index, inspection, path === root ? "none" : "directory-ancestor"),
  );
  const account = inspection.principal.userSid;
  return {
    root,
    protect({ path, identity }): void {
      const current = lstatSync(path, { bigint: true });
      if (
        !current.isDirectory() ||
        !sameIdentity(current, identity) ||
        readdirSync(path).length !== 0
      )
        return unsafeCopy();
      protectWindowsOwnerPrivateFile(path, { inheritToChildren: true, securityLogSink });
    },
    attest(directory, path, opened): void {
      const current = inspectWindowsOwnerPrivateFiles([...paths, directory.path, path], {
        securityLogSink,
      });
      if (current.principal.userSid !== account) return unsafeCopy();
      const ancestors = [...parents, directory];
      ancestors.forEach(({ path: folder, identity }, index) => {
        const policy = folder === root || folder === directory.path ? "none" : "directory-ancestor";
        if (!sameIdentity(attestDirectory(folder, index, current, policy).identity, identity))
          unsafeCopy();
      });
      attestOpenedCopy(path, opened, current, ancestors.length);
    },
  };
}
