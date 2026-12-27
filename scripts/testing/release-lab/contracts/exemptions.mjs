import { validateActivityLogRegistryExemptions } from "../../../generate-op-catalog.mjs";

// Exercise the production validator with a single operation. The fixture clock makes the day
// boundary deterministic even when checked on the date of the same annual release.
const operation = {
  op: "lab.contract.completed",
  owner: "keiko-contracts",
  failureClasses: ["fixture-failure"],
};

export function exemptionViolations(expiresOn) {
  const request = {
    contractKind: "activity-log-exemption",
    schemaVersion: 1,
    id: "lab-platform-boundary",
    operation: operation.op,
    failureClass: operation.failureClasses[0],
    boundary: "platform",
    owner: operation.owner,
    reason: "The test platform cannot deliver this signal.",
    trackingIssue: 3529,
    expiresOn,
  };
  return validateActivityLogRegistryExemptions(
    [request],
    [operation],
    new Date("2026-01-01T00:00:00Z"),
  );
}
