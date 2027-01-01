import type { UpdatePreflightReport } from "@oscharko-dev/keiko-contracts";

export interface UpdateResult {
  readonly result: "current" | "update-available" | "blocked" | "could-not-check";
  readonly message: string;
  readonly source?: string;
  readonly nextStep?: string;
}

function failedCheck(report: UpdatePreflightReport): UpdateResult {
  const portable = report.registryStatus === "not-used";
  const source = portable ? "GitHub Releases" : (report.registryHost ?? "configured npm registry");
  const nextStep = "Check access to the source, then run `keiko update check`.";
  return {
    result: "could-not-check",
    source,
    nextStep,
    message: `Could not check for updates using ${source}. ${nextStep}`,
  };
}

// Externally managed and ineligible installations stop before a version lookup.
function installationBlocked(report: UpdatePreflightReport): boolean {
  return report.registryStatus === "not-used" && report.releaseMetadataStatus === "not-needed";
}

export function updateResult(
  report: UpdatePreflightReport,
  guard: string | undefined,
): UpdateResult {
  if (report.status === "current" && !report.updateAvailable) {
    return { result: "current", message: "Keiko is up to date." };
  }
  if (report.status === "degraded" && installationBlocked(report)) {
    return { result: "blocked", message: "Update blocked. Review the installation requirements." };
  }
  if (
    report.status !== "update-available" ||
    !report.updateAvailable ||
    report.targetVersion === undefined
  ) {
    return failedCheck(report);
  }
  if (guard !== undefined) return { result: "blocked", message: `Update blocked. ${guard}` };
  return { result: "update-available", message: "Update available." };
}

export function updateSummary(outcome: UpdateResult, exitCode: number): string {
  const { result, source, nextStep } = outcome;
  return JSON.stringify({ result, exitCode, source, nextStep }) + "\n";
}
