import {
  windowsHostStillStarting,
  windowsProgramDidNotRun,
  WindowsSystemBinaryMissingError,
} from "@oscharko-dev/keiko-security";
import { windowsLocalVolumeProgramDidNotStart } from "@oscharko-dev/keiko-security/windows-local-volume";
import { windowsOwnerInspectionDidNotStart } from "@oscharko-dev/keiko-security/windows-owner-private";

/** A loader can report absence only after verifying the distribution and the declared pin.
 * A digest mismatch, malformed file or failed protocol never counts as a missing helper. */
export type HelperUnavailable = "missing" | "policy-refused";

/** Why a run starts without the helper: it cannot be used, or the person chose that for the project. */
export type WindowsSupervisorAbsence = HelperUnavailable | "chosen-standalone";

export interface WorkbenchHelperStatus {
  readonly windowsSupervisorUnavailable?: HelperUnavailable | undefined;
  readonly readerUnavailable?: HelperUnavailable | undefined;
}

export function unavailableHelperReason(error: unknown): HelperUnavailable | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  if (error.code === "ENOENT") return "missing";
  if (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY")
    return "policy-refused";
  return undefined;
}

/** Only preparing an optional, pinned helper may use this result. An absent
 * prerequisite never grants permission to use an unverified copy. A check that only needed too long
 * refused nothing: it reads like a start check that is still waiting. Neither does a host without free
 * resources: that fails the preparation, and the person can start again. */
export function unavailableHelperPreparation(
  error: unknown,
): HelperUnavailable | "probe-waiting" | undefined {
  if (windowsHostStillStarting(error)) return "probe-waiting";
  if (
    (error instanceof WindowsSystemBinaryMissingError &&
      error.inspectionResourceCode === undefined) ||
    windowsLocalVolumeProgramDidNotStart(error) ||
    windowsOwnerInspectionDidNotStart(error)
  )
    return "policy-refused";
  // An unanswered check carries the code of its own failed host, which says nothing about the helper.
  if (windowsProgramDidNotRun(error)) return undefined;
  return unavailableHelperReason(error);
}

/** Missing fields alone are ambiguous. Only an explicit, verified discovery outcome can
 * select plain operation without a probe. Never run the path from an incomplete binding. */
export function unavailableWindowsSupervisor(
  runtime: WorkbenchHelperStatus & {
    readonly target: string;
    readonly nativeHelperPath?: string | undefined;
    readonly nativeHelperSha256?: string | undefined;
  },
): HelperUnavailable | undefined {
  return runtime.target === "windows-x64" &&
    runtime.nativeHelperPath === undefined &&
    runtime.nativeHelperSha256 === undefined
    ? runtime.windowsSupervisorUnavailable
    : undefined;
}
