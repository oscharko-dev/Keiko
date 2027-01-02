import type { ClientUpdateNoticeKind } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { OptionalWidgetTranslate as I18nTranslate } from "@/lib/optional-widget-i18n";
import type {
  ReleaseImpactRemediation,
  UpdatePreflightReport,
  UpdateReleaseImpactInput,
  UpdateRemediationActionStatus,
  UpdateRemediationFeatureState,
  UpdateRemediationStatusReport,
  UpdateSession,
  UpdateSessionStatus,
} from "@/lib/types";

export type UpdateTone = "neutral" | "info" | "success" | "warning" | "danger";

/** Whether an ended session speaks about another update than the one the report offers now. */
function isOutdatedSession(session: UpdateSession, report: UpdatePreflightReport): boolean {
  if (!report.updateAvailable) return false;
  // The running version still needs this update, so an earlier finished one says nothing about now:
  // the person went back to the old version, or cancelled before Keiko was restarted.
  if (isReleaseImpactPending(report) && session.phase !== "failed") return true;
  if (report.targetVersion !== undefined && session.targetVersion !== report.targetVersion)
    return true;
  if (report.candidate === undefined || session.candidateId === report.candidate.candidateId)
    return false;
  // A failure stays visible until the person checks again, however long the update had run.
  return session.phase !== "failed" || report.checkedAt >= session.updatedAt;
}

export function sessionForDisplay(
  status: UpdateSessionStatus,
  report?: UpdatePreflightReport,
): UpdateSession | undefined {
  const last = status.lastSession;
  if (status.activeSession !== undefined) return status.activeSession;
  if (last === undefined || report === undefined) return last;
  // A finished attempt cannot explain a later lookup. Keep active and recovery actions reachable.
  if (
    report.packageSourceCause !== undefined &&
    last.phase !== "restart-required" &&
    !awaitsFollowUp(last)
  )
    return undefined;
  return isOutdatedSession(last, report) ? undefined : last;
}

export function isSessionInProgress(session: UpdateSession | undefined): boolean {
  return session?.phase === "preparing" || session?.phase === "running";
}

export function hasStartupUpdateSignal(report: UpdatePreflightReport): boolean {
  return (
    report.updateAvailable ||
    report.severity === "critical" ||
    report.manualUpdateRequired ||
    report.userActionRequired
  );
}

/** Availability is asserted only by the server's version comparison, never setup severity. */
export function startupUpdateNoticeKind(report: UpdatePreflightReport): ClientUpdateNoticeKind {
  if (report.updateAvailable)
    return report.severity === "critical" ? "critical-update-available" : "update-available";
  if (isPortableExternallyManaged(report)) return "externally-managed";
  if (isPortableUpdateUnavailable(report)) return "portable-update-unavailable";
  if (isPortableBootstrapSetupRequired(report)) return "portable-setup-required";
  if (isPortableReleaseMetadataUnavailable(report) || isUpdateCheckUnavailable(report))
    return "check-unavailable";
  return hasStartupUpdateSignal(report) ? "action-required" : "no-update-signal";
}

/** An npm update whose changes nobody has read yet: the next check reads them, nothing is wrong. */
export function isReleaseImpactPending(report: UpdatePreflightReport): boolean {
  return report.blockers.some((blocker) => blocker.code === "release-impact-not-loaded");
}

const PACKAGE_UPDATE_ISSUES = {
  "package-manager-unavailable": "npmUnavailable",
  "package-folder-not-writable": "folderNotWritable",
  "package-disk-space-low": "diskSpaceLow",
  "package-sign-in-required": "signInRequired",
  "package-checksum-mismatch": "checksumMismatch",
  "package-unreadable": "unreadable",
  "package-download-failed": "downloadFailed",
} as const;

export type PackageUpdateIssue = (typeof PACKAGE_UPDATE_ISSUES)[keyof typeof PACKAGE_UPDATE_ISSUES];

/** Why Keiko cannot fetch or install the new npm version itself. */
export function packageUpdateIssue(report: UpdatePreflightReport): PackageUpdateIssue | undefined {
  const issues: Readonly<Partial<Record<string, PackageUpdateIssue>>> = PACKAGE_UPDATE_ISSUES;
  return report.blockers
    .map((blocker) => issues[blocker.code])
    .find((issue) => issue !== undefined);
}

export function isManualUpdatePath(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
): boolean {
  return (
    report.packageSourceCause === undefined &&
    report.updateAvailable &&
    (report.manualUpdateRequired ||
      (!report.oneClickEligible && !isReleaseImpactPending(report)) ||
      session.installMode.status === "unsupported" ||
      !session.policy.enabled)
  );
}

function isPortableManagedInstall(session: UpdateSessionStatus): boolean {
  const mode = session.installMode;
  return (
    mode.status === "supported" &&
    (mode.installKind === "portable-managed" ||
      mode.recommendedAction === "portable-managed-update" ||
      mode.portable?.status === "managed")
  );
}

export function isPortableManagedPolicyDisabled(session: UpdateSessionStatus): boolean {
  return isPortableManagedInstall(session) && !session.policy.enabled;
}

export function isPortableBootstrapSetupRequired(
  report: UpdatePreflightReport,
  session?: UpdateSessionStatus | undefined,
): boolean {
  if (isPortableExternallyManaged(report, session) || isPortableUpdateUnavailable(report, session))
    return false;
  return (
    report.blockers.some((blocker) => blocker.code === "portable-install-mode-ineligible") &&
    (session === undefined
      ? report.portableAsset?.status === "install-mode-ineligible"
      : session.installMode.reason === "portable-bootstrap" ||
        session.installMode.recommendedAction === "portable-bootstrap-setup" ||
        session.installMode.installKind === "portable-bootstrap" ||
        session.installMode.portable?.status === "bootstrap")
  );
}

export function isPortableExternallyManaged(
  report: UpdatePreflightReport,
  session?: UpdateSessionStatus | undefined,
): boolean {
  return (
    report.blockers.some((blocker) => blocker.code === "portable-install-managed-externally") ||
    session?.installMode.reason === "portable-it-managed" ||
    session?.installMode.installKind === "portable-it-managed" ||
    session?.installMode.portable?.status === "it-managed"
  );
}

export function isPortableUpdateUnavailable(
  report: UpdatePreflightReport,
  session?: UpdateSessionStatus | undefined,
): boolean {
  return (
    report.blockers.some((blocker) => blocker.code === "portable-update-unavailable") ||
    session?.installMode.reason === "portable-update-unavailable"
  );
}

/**
 * An archive install on a platform Keiko publishes no archive for any more (Linux, ADR-0183). It
 * carries the same blocker as a package that cannot update itself, but its way forward is npm.
 */
export function isPortableArchiveRetired(report: UpdatePreflightReport): boolean {
  return (
    report.portableAsset?.target.startsWith("linux-") === true &&
    report.blockers.some((blocker) => blocker.code === "portable-update-unavailable")
  );
}

/**
 * Why the Windows installation folder stops in-app updates (#4358): it is not on a local disk, or
 * Windows could not check it just now. Read from the blocker code, so it works without a session.
 */
export type PortableVolumeIssue = "notLocal" | "unverified";

export function portableVolumeIssue(
  report: UpdatePreflightReport,
): PortableVolumeIssue | undefined {
  if (report.blockers.some((blocker) => blocker.code === "portable-install-volume-not-local")) {
    return "notLocal";
  }
  if (report.blockers.some((blocker) => blocker.code === "portable-install-volume-unverified")) {
    return "unverified";
  }
  return undefined;
}

export function isPortableManagedOneClickPath(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
): boolean {
  return (
    report.updateAvailable &&
    report.oneClickEligible &&
    report.installabilitySource === "github-release-asset" &&
    report.portableAsset?.status === "eligible" &&
    session.policy.enabled &&
    session.installMode.status === "supported" &&
    isPortableManagedInstall(session)
  );
}

export function isPortableManagedManualPath(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
): boolean {
  return isManualUpdatePath(report, session) && isPortableManagedInstall(session);
}

const PORTABLE_INTEGRITY_BLOCKER_CODES = new Set<string>([
  "portable-checksum-missing",
  "portable-checksum-mismatch",
  "portable-signing-unverified",
]);

export function isPortableIntegrityBlocked(report: UpdatePreflightReport): boolean {
  return report.blockers.some((blocker) => PORTABLE_INTEGRITY_BLOCKER_CODES.has(blocker.code));
}

export function isPortableReleaseMetadataUnavailable(report: UpdatePreflightReport): boolean {
  return (
    (report.installabilitySource === "github-release-asset" ||
      report.portableAsset?.source === "github-release-asset") &&
    !report.updateAvailable &&
    (report.releaseMetadataStatus === "unavailable" ||
      report.portableAsset?.status === "unavailable" ||
      report.blockers.some((blocker) => blocker.code === "portable-release-unavailable"))
  );
}

export function isUpdateCheckUnavailable(report: UpdatePreflightReport): boolean {
  return report.status === "degraded" && !report.updateAvailable;
}

export function updateTone(
  report: UpdatePreflightReport,
  session: UpdateSession | undefined,
  remediation: UpdateRemediationStatusReport,
): UpdateTone {
  if (session?.phase === "failed") return "danger";
  if (report.severity === "critical" || report.blockers.some((item) => item.userActionRequired)) {
    return "warning";
  }
  if (session?.phase === "succeeded" || remediation.overallStatus === "completed") return "success";
  if (report.updateAvailable || isUpdateCheckUnavailable(report)) return "info";
  return "neutral";
}

function dominantRemediation(
  remediations: readonly ReleaseImpactRemediation[] | undefined,
): ReleaseImpactRemediation | undefined {
  const actionable = remediations?.find((entry) => entry !== "no-action-required");
  return actionable ?? remediations?.[0];
}

export function impactInput(report: UpdatePreflightReport): UpdateReleaseImpactInput | undefined {
  if (report.impact === undefined) return undefined;
  return {
    affectedStateStores: report.impact.affectedStateStores,
    stateImpact: report.impact.stateImpact,
    remediation: dominantRemediation(report.impact.remediations),
    userActionRequired: report.impact.userActionRequired,
  };
}

export function statusTitle(
  report: UpdatePreflightReport,
  session: UpdateSession | undefined,
  t: I18nTranslate,
): string {
  if (session?.phase === "failed") return t("updates.status.failed");
  if (session !== undefined && awaitsFollowUp(session)) return t("updates.status.success");
  if (session?.phase === "restart-required") return t("updates.status.restart");
  if (session?.phase === "succeeded") return t("updates.status.success");
  if (session?.phase === "preparing" || session?.phase === "running") {
    return t("updates.status.installing");
  }
  if (report.updateAvailable && report.severity === "critical") return t("updates.status.critical");
  if (isPortableReleaseMetadataUnavailable(report)) return t("updates.status.releaseUnavailable");
  if (isUpdateCheckUnavailable(report)) return t("updates.status.unavailable");
  if (report.updateAvailable) return t("updates.status.available");
  return t("updates.status.current");
}

export function remediationLabel(value: ReleaseImpactRemediation, t: I18nTranslate): string {
  if (value === "restart-required") return t("updates.remediation.restart");
  if (value === "repair-required") return t("updates.remediation.repair");
  if (value === "local-knowledge-reindex-required") {
    return t("updates.remediation.reindex");
  }
  if (value === "migration-required") return t("updates.remediation.migration");
  if (value === "manual-review-required") return t("updates.remediation.manualReview");
  return t("updates.remediation.none");
}

export function actionStatusLabel(status: UpdateRemediationActionStatus, t: I18nTranslate): string {
  if (status === "not-needed") return t("updates.actionStatus.notNeeded");
  if (status === "pending") return t("updates.actionStatus.pending");
  if (status === "running") return t("updates.actionStatus.running");
  if (status === "completed") return t("updates.actionStatus.completed");
  if (status === "failed") return t("updates.actionStatus.failed");
  if (status === "deferred") return t("updates.actionStatus.deferred");
  return t("updates.actionStatus.manualReview");
}

export function featureStateLabel(state: UpdateRemediationFeatureState, t: I18nTranslate): string {
  if (state === "ready") return t("updates.featureState.ready");
  if (state === "degraded") return t("updates.featureState.degraded");
  if (state === "unavailable") return t("updates.featureState.unavailable");
  return t("updates.featureState.manualReview");
}

/** The new version already runs; only a follow-up action keeps the update open. */
export function awaitsFollowUp(session: UpdateSession): boolean {
  return session.phase === "restart-required" && session.lifecycle.phase === "remediation-required";
}

export function sessionPhaseLabel(session: UpdateSession, t: I18nTranslate): string {
  if (awaitsFollowUp(session)) return t("updates.phase.succeeded");
  if (session.phase === "preparing") return t("updates.phase.preparing");
  if (session.phase === "running") return t("updates.phase.running");
  if (session.phase === "restart-required") return t("updates.phase.restartRequired");
  if (session.phase === "succeeded") return t("updates.phase.succeeded");
  if (session.phase === "failed") return t("updates.phase.failed");
  return t("updates.phase.cancelled");
}

/** Keiko restarts itself only for a package update, and only where it knows its own command. */
export function canRestartItself(session: UpdateSession): boolean {
  return (
    session.phase === "restart-required" &&
    !awaitsFollowUp(session) &&
    session.packageManager !== undefined &&
    session.restartCommandPreview?.args[0] === "restart"
  );
}

/** A Keiko started with `keiko ui` ends only in its own terminal. */
export function runsInTerminal(session: UpdateSession): boolean {
  return session.restartCommandPreview?.args[0] === "start";
}

export function restartRefusalText(
  code: string | undefined,
): "updates.restart.otherRunning" | "updates.restart.notStarted" {
  return code === "UPDATE_RESTART_OTHER_RUNNING"
    ? "updates.restart.otherRunning"
    : "updates.restart.notStarted";
}

/** Only an npm update that Keiko installs itself keeps the current version to go back to. */
export function returnsByItself(
  report: UpdatePreflightReport,
  status: UpdateSessionStatus,
): boolean {
  return report.oneClickEligible && status.installMode.packageManager === "npm";
}

const NPM_FAILURE_TEXTS = {
  "non-zero-exit": "updates.package.failed.install",
  "timed-out": "updates.package.failed.install",
  "package-verification-failed": "updates.package.failed.verification",
  "package-preparation-failed": "updates.package.failed.preparation",
  "package-update-elsewhere": "updates.package.failed.elsewhere",
  "package-activation-failed": "updates.package.failed.activation",
  "package-files-in-use": "updates.package.failed.filesInUse",
  "package-replaced-meanwhile": "updates.package.failed.replaced",
} as const;

function npmFailureText(session: UpdateSession, t: I18nTranslate): string {
  const texts: Readonly<
    Partial<Record<string, (typeof NPM_FAILURE_TEXTS)[keyof typeof NPM_FAILURE_TEXTS]>>
  > = NPM_FAILURE_TEXTS;
  const key = texts[session.failureReason] ?? "updates.package.failed.other";
  return t(key, { version: session.targetVersion });
}

/** npm changes the running installation itself where Keiko does not know its folder layout. */
export function replacesInPlace(session: UpdateSession): boolean {
  return (
    session.lifecycle.phase === "activating" ||
    session.lifecycle.cancellationCutoff === "mutation-started"
  );
}

function openNpmSessionMessage(session: UpdateSession, t: I18nTranslate): string {
  if (awaitsFollowUp(session))
    return t("updates.versionInstalled", { version: session.targetVersion });
  if (session.phase === "restart-required") {
    return session.lifecycle.phase === "handoff-pending"
      ? t("updates.restart.ready", { version: session.targetVersion })
      : session.message;
  }
  return session.lifecycle.phase === "staging"
    ? t("updates.package.checking")
    : t("updates.package.installing");
}

function releaseFailureMessage(session: UpdateSession, t: I18nTranslate): string | undefined {
  const failure = session.releaseFailure;
  if (session.phase === "failed" && failure?.packageSourceCause !== undefined) {
    const origin = t(
      failure.releaseSource === "mirror" ? "sourceNotice.mirror" : "sourceNotice.github",
    );
    const cause =
      failure.packageSourceCause === "unreachable" && (failure.packageSourceHttpStatus ?? 0) >= 500
        ? "offline"
        : failure.packageSourceCause;
    return [origin, t(`sourceNotice.${cause}.title`), t(`sourceNotice.${cause}.text`)].join(" · ");
  }
  return undefined;
}

/** An npm update runs beside the running version; the other kinds keep the server's own words. */
export function sessionMessage(session: UpdateSession, t: I18nTranslate): string {
  const reason = releaseFailureMessage(session, t);
  if (reason !== undefined) return reason;
  if (session.packageManager !== "npm" || replacesInPlace(session)) return session.message;
  if (session.phase === "failed") return npmFailureText(session, t);
  if (session.phase === "cancelled") return t("updates.package.cancelled");
  if (session.phase === "succeeded")
    return t("updates.versionInstalled", { version: session.targetVersion });
  return openNpmSessionMessage(session, t);
}

export function storeLabel(store: string): string {
  return store.replace(/[-_]+/gu, " ");
}
