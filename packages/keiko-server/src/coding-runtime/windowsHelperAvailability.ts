/** A loader can report absence only after verifying the distribution and the declared pin.
 * A digest mismatch, malformed file or failed protocol never counts as a missing helper. */
export type HelperUnavailable = "missing" | "policy-refused";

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
