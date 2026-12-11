import { closeSync, constants, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";

/** The file channel's environment, naming only where the secret is, never the secret itself. */
export interface LauncherSecretFile {
  readonly environment: Readonly<Record<string, string>>;
  readonly discard: () => void;
}

/** The one place a launch's secret file lives; the BFF reads exactly this path and nothing else. */
export function launcherSecretFilePath(stateDir: string, launchId: string): string {
  return join(stateDir, `launcher-secret-${launchId}`);
}

/**
 * ADR-0141 D2: a launcher that cannot write the child's standard input (the native UI supervisor)
 * hands the pairing secret over in an owner-only file inside the state directory, which a native
 * Coding run cannot read. The file is created exclusively, never follows a link, and the BFF
 * deletes it as soon as it has read it; `discard` removes it when the launch fails first.
 */
export function writeLauncherSecretFile(
  stateDir: string,
  launchId: string,
  pairingSecret: string,
): LauncherSecretFile {
  const path = launcherSecretFilePath(stateDir, launchId);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  try {
    writeSync(fd, pairingSecret);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
  return {
    environment: {
      [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path,
    },
    // Idempotent and never throws, so a failed cleanup never replaces the launch's own outcome; a
    // file it could not remove is spent anyway once the BFF has read it, and is single-use.
    discard: (): void => {
      try {
        rmSync(path, { force: true });
      } catch {
        return;
      }
    },
  };
}
