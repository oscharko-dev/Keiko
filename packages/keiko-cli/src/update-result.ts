import type { PackageSourceCause, UpdatePreflightReport } from "@oscharko-dev/keiko-contracts";

export interface UpdateResult {
  readonly result: "current" | "update-available" | "blocked" | "could-not-check";
  readonly message: string;
  readonly source?: string;
  readonly nextStep?: string;
}

// The same causes and words as the update window's notice.
const SOURCE_CAUSES: Readonly<Record<PackageSourceCause, string>> = {
  "login-missing":
    "Set up access to the package source. Enter your credentials or ask IT to do it.",
  "login-rejected":
    "Sign-in to the package source expired or wrong. Renew your credentials or ask IT to do it.",
  "access-denied":
    "No access to a package. Ask the administrator of your package source for read access.",
  "rate-limited": "The package source is limiting requests. Wait a few minutes and try again.",
  "proxy-blocked": "The proxy blocked the connection. Ask IT to allow access to the update source.",
  "proxy-auth-required":
    "The proxy requires sign-in. Check your proxy sign-in with IT and try again.",
  unreachable: "The package source cannot be reached. Check your network or VPN and try again.",
  "certificate-unknown":
    "The package source's certificate is unknown. Ask IT to install the company certificate.",
  "certificate-invalid":
    "The package source's certificate is not valid. It has expired or does not match the address. Pass the details to IT.",
  "login-unusable":
    "Add an access token for the package source. Your password is too short, incomplete or unreadable. IT can give you a token.",
};

export function sourceReason(
  report: Pick<UpdatePreflightReport, "packageSourceCause" | "packageSourceHttpStatus">,
): string | undefined {
  const cause = report.packageSourceCause;
  if (cause === undefined) return undefined;
  const status = report.packageSourceHttpStatus;
  if (cause === "unreachable" && status !== undefined && status >= 500) {
    return `The package source cannot be reached. The service is temporarily unavailable (HTTP ${String(status)}). Try again later.`;
  }
  const answered = status === undefined ? "" : ` (HTTP ${String(status)})`;
  return `${SOURCE_CAUSES[cause]}${answered}`;
}

function checkSource(report: UpdatePreflightReport): string {
  if (report.releaseSource === "mirror") return "the release mirror";
  if (report.releaseSource === "github" || report.registryStatus === "not-used")
    return "GitHub Releases";
  return report.registryHost ?? "configured npm registry";
}

function failedCheck(report: UpdatePreflightReport): UpdateResult {
  const source = checkSource(report);
  const reason = sourceReason(report);
  const nextStep =
    reason === undefined
      ? "Check access to the source, then run `keiko update check`."
      : reason + " Then run `keiko update check`.";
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
  if (report.packageSourceCause !== undefined) return failedCheck(report);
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
