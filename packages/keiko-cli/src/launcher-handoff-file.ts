import { closeSync, constants, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  emitSecurityLogEvent,
  securityErrorKind,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";

/** The file channel's environment, naming only where the secret is, never the secret itself. */
export interface LauncherSecretFile {
  readonly environment: Readonly<Record<string, string>>;
  readonly discard: () => void;
}

const LAUNCHER_SECRET_CLEANUP_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.launcher-secret.cleanup-failed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "launcher-secret-file.reportCleanupFailure",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["write", "discard"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["process-startup"],
  proofIds: ["cli.launcher-secret.cleanup-failed.phase"],
  releaseImpact: "patch",
});

const LAUNCHER_SECRET_FILE_PREFIX = "launcher-secret-";

/** The one place a launch's secret file lives; the BFF reads exactly this path and nothing else. */
export function launcherSecretFilePath(stateDir: string, launchId: string): string {
  return join(stateDir, `${LAUNCHER_SECRET_FILE_PREFIX}${launchId}`);
}

/**
 * The writer's exact name rule: the prefix and a real launch id. Repair and uninstall recognize the
 * file an interrupted launch left behind by it, and nothing else that merely looks similar.
 */
export function isLauncherSecretFileName(name: string): boolean {
  return (
    name.startsWith(LAUNCHER_SECRET_FILE_PREFIX) &&
    isKeikoUiLaunchId(name.slice(LAUNCHER_SECRET_FILE_PREFIX.length))
  );
}

function reportCleanupFailure(
  phase: "write" | "discard",
  sink: SecurityLogSink | undefined,
  error: unknown,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      LAUNCHER_SECRET_CLEANUP_FAILED_OPERATION,
      { level: "warn", errorKind: "write-failed" },
      { phase, failureKind: securityErrorKind(error) },
    ),
  );
}

// Removes the file; an absent file is already clean. Any other failure is recorded body-free and
// never replaces the caller's own outcome.
function removeLauncherSecretFile(
  path: string,
  phase: "write" | "discard",
  sink: SecurityLogSink | undefined,
): void {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    reportCleanupFailure(phase, sink, error);
  }
}

// Writes the whole secret and closes the descriptor; the first failure is the one returned.
// Closes a descriptor whose write already failed; a close failure is recorded, never rethrown, so
// the write's own failure stays the one the caller sees.
function closeAfterFailedWrite(fd: number, sink: SecurityLogSink | undefined): void {
  try {
    closeSync(fd);
  } catch (error) {
    reportCleanupFailure("write", sink, error);
  }
}

// Writes the whole secret and closes the descriptor, or removes the partial file and rethrows.
function writeWholeSecret(
  path: string,
  fd: number,
  pairingSecret: string,
  sink: SecurityLogSink | undefined,
): void {
  const bytes = Buffer.from(pairingSecret, "utf8");
  try {
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("launcher-secret-short-write");
  } catch (error) {
    closeAfterFailedWrite(fd, sink);
    removeLauncherSecretFile(path, "write", sink);
    throw error;
  }
  try {
    closeSync(fd);
  } catch (error) {
    removeLauncherSecretFile(path, "write", sink);
    throw error;
  }
}

/**
 * ADR-0141 D2: a launcher that cannot write the child's standard input (the native UI supervisor)
 * hands the pairing secret over in an owner-only file inside the state directory, which a native
 * Coding run cannot read. The file is created exclusively, never follows a link, and the BFF
 * deletes it as soon as it has read it; `discard` removes it when the launch fails first. A write
 * that does not complete removes the partial file and rethrows its original failure.
 */
export function writeLauncherSecretFile(
  stateDir: string,
  launchId: string,
  pairingSecret: string,
  sink?: SecurityLogSink,
): LauncherSecretFile {
  const path = launcherSecretFilePath(stateDir, launchId);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  writeWholeSecret(path, fd, pairingSecret, sink);
  return {
    environment: {
      [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path,
    },
    // Idempotent and never throws, so a failed cleanup never replaces the launch's own outcome.
    discard: (): void => {
      removeLauncherSecretFile(path, "discard", sink);
    },
  };
}
