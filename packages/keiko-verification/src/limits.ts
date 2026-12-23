// Builds the four-dimension appliedLimits record for a step (ADR-0007 D2), with HONEST `enforced`
// flags: wall-time and output-size are enforced by #6; memory is enforced only with a complete
// process-tree sampler and a ceiling; network egress is OS/container-enforced for a `network:"none"` run via keiko-sandbox
// (ADR-0043) and documented-not-enforced for an inherited-network run. `breached` is set only on the
// single dimension that actually fired for the step. Pure — no IO; the caller passes the run's
// network-enforcement attestation (false means this particular run had no enforcing attestation).

import { VERIFICATION_RUNAWAY_OUTPUT_BYTES } from "@oscharko-dev/keiko-contracts/runtime/verification";
import type { ResourceLimitDecision, VerificationResourceLimits } from "./types.js";

// Which dimension (if any) tripped for this step, so exactly one row is marked breached:true.
export type BreachedDimension = "wall-time" | "output-size" | "memory" | undefined;

const NETWORK_OFF_NOTE =
  "documented; OS-level isolation deferred to the container wave (ADR-0006) for an inherited-network " +
  'run. A network:"none" run is OS/container-enforced via keiko-sandbox (ADR-0043).';
const NETWORK_ON_NOTE =
  'OS/container-enforced via keiko-sandbox for a network:"none" run (ADR-0043)';
const MEMORY_OFF_NOTE =
  "not enforced; complete process-tree memory sampling is unavailable on this run";

function memoryEnforced(
  limits: VerificationResourceLimits,
  processTreeMemoryEnforced: boolean | undefined,
): boolean {
  return limits.maxMemoryBytes !== undefined && processTreeMemoryEnforced === true;
}

function appliedNetwork(
  limits: VerificationResourceLimits,
  networkEnforced: boolean,
  windowsHost: boolean,
): ResourceLimitDecision {
  const networkOffNote = windowsHost
    ? "Windows Workbench used the host network without OS-level isolation."
    : NETWORK_OFF_NOTE;
  return {
    dimension: "network",
    limit: windowsHost ? "inherit" : limits.network,
    enforced: networkEnforced,
    note: networkEnforced ? NETWORK_ON_NOTE : networkOffNote,
    breached: undefined,
  };
}

export function buildAppliedLimits(
  limits: VerificationResourceLimits,
  breached: BreachedDimension,
  networkEnforced = false,
  processTreeMemoryEnforced?: boolean,
  windowsHost = false,
): readonly ResourceLimitDecision[] {
  const memEnforced = memoryEnforced(limits, processTreeMemoryEnforced);
  return [
    {
      dimension: "wall-time",
      limit: limits.wallTimeMs,
      enforced: true,
      breached: breached === "wall-time" ? true : undefined,
    },
    {
      dimension: "output-size",
      // The runaway ceiling: output volume below it never ends a step (it only trims the retained
      // head and tail), so the ceiling is the limit a step can breach.
      limit: limits.runawayOutputBytes ?? VERIFICATION_RUNAWAY_OUTPUT_BYTES,
      enforced: true,
      breached: breached === "output-size" ? true : undefined,
    },
    {
      dimension: "memory",
      limit: limits.maxMemoryBytes ?? 0,
      enforced: memEnforced,
      note: memEnforced ? undefined : MEMORY_OFF_NOTE,
      breached: breached === "memory" ? true : undefined,
    },
    appliedNetwork(limits, networkEnforced, windowsHost),
  ];
}
