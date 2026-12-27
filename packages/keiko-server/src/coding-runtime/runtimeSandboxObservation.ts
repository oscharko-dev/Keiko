import type { LongLivedRuntimeSandboxAttestation } from "@oscharko-dev/keiko-sandbox";

type WindowsProcessObservation = Pick<
  LongLivedRuntimeSandboxAttestation,
  | "schemaVersion"
  | "runtimeSource"
  | "modelSource"
  | "authorityEnvelopeDigest"
  | "reviewedEgressReceipt"
  | "policyDigest"
> & {
  readonly platform: "win32";
  readonly backend: "windows-process-tree";
  readonly plannedBackend: "windows-wfp";
  readonly isolation: "process-guard-unavailable";
  readonly networkEnforced: false;
  readonly policyKind: "loopback-only";
};

/** A launched tree reports its actual protection. Only an enforcing plan can authorize launch. */
export type RuntimeSandboxObservation =
  LongLivedRuntimeSandboxAttestation | WindowsProcessObservation;

export function windowsProcessObservation(
  plan: LongLivedRuntimeSandboxAttestation | WindowsProcessObservation,
): WindowsProcessObservation {
  const validBackend = validWindowsBackend(plan);
  if (!validBackend || plan.platform !== "win32" || plan.policyKind !== "loopback-only")
    throw new Error("invalid Windows process observation");
  return Object.freeze({
    schemaVersion: 1,
    backend: "windows-process-tree",
    plannedBackend: "windows-wfp",
    platform: "win32",
    networkEnforced: false,
    isolation: "process-guard-unavailable",
    policyKind: "loopback-only",
    runtimeSource: plan.runtimeSource,
    modelSource: plan.modelSource,
    authorityEnvelopeDigest: plan.authorityEnvelopeDigest,
    reviewedEgressReceipt: plan.reviewedEgressReceipt,
    policyDigest: plan.policyDigest,
  });
}

function validWindowsBackend(value: {
  readonly networkEnforced: unknown;
  readonly backend: string;
  readonly isolation?: string | undefined;
  readonly plannedBackend?: string;
}): boolean {
  return value.networkEnforced === true
    ? value.backend === "windows-wfp" && value.isolation === undefined
    : value.networkEnforced === false &&
        value.backend === "windows-process-tree" &&
        value.plannedBackend === "windows-wfp" &&
        value.isolation === "process-guard-unavailable";
}
