// Read failures of the install inventory (#3618).
//
// The inventory never fails because one place cannot be read: a damaged manifest, an unreadable
// shortcut or a folder it may not look into becomes a finding or a skipped place. The failure itself
// is still evidence. Every caught read failure is recorded here as a closed step and a closed error
// kind, the terminal says how many places could not be read, and the doctor's Activity Log line
// carries the count, the steps and the kinds. Never the path, the message or the stack.

import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";

export const INSTALL_READ_FAILURE_STEPS = [
  "package-manifest",
  "real-path",
  "folder-stat",
  "portable-attestation",
  "portable-registration",
  "portable-setup-manifest",
  "launcher-shortcut",
  "launcher-state",
] as const;
export type InstallReadFailureStep = (typeof INSTALL_READ_FAILURE_STEPS)[number];

export const INSTALL_READ_FAILURE_KINDS = [
  "permission-denied",
  "unavailable",
  "validation-failed",
  "timeout",
  "read-failed",
] as const satisfies readonly ActivityLogErrorKind[];
export type InstallReadFailureKind = (typeof INSTALL_READ_FAILURE_KINDS)[number];

export interface InstallReadFailure {
  readonly step: InstallReadFailureStep;
  readonly errorKind: InstallReadFailureKind;
}

export interface InstallReadFailureLog {
  // Repeated failures at the same place in the same step count once. The result omits the location.
  readonly record: (step: InstallReadFailureStep, error: unknown, place: string) => void;
  readonly failures: () => readonly InstallReadFailure[];
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EBUSY"]);
const PERMISSION_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM"]);

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

// A closed kind from the error's code or class; never its message.
export function installReadFailureKindOf(error: unknown): InstallReadFailureKind {
  if (error instanceof SyntaxError) return "validation-failed";
  // A wrapped error keeps the system's code on its cause.
  const code = errorCodeOf(error) ?? errorCodeOf(error instanceof Error ? error.cause : undefined);
  if (code === undefined) return "read-failed";
  if (PERMISSION_CODES.has(code)) return "permission-denied";
  if (UNAVAILABLE_CODES.has(code)) return "unavailable";
  return code === "ETIMEDOUT" ? "timeout" : "read-failed";
}

export function createInstallReadFailureLog(): InstallReadFailureLog {
  const recorded: InstallReadFailure[] = [];
  const seen = new Set<string>();
  return {
    record: (step, error, place): void => {
      const key = `${step}\u0000${place}`;
      if (seen.has(key)) return;
      seen.add(key);
      recorded.push({ step, errorKind: installReadFailureKindOf(error) });
    },
    failures: () => [...recorded],
  };
}
