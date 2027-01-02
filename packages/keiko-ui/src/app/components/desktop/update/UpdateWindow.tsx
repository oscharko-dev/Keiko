"use client";

import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  cancelUpdateSession,
  checkUpdatePreflight,
  fetchStartupUpdatePreflight,
  fetchUpdateRemediationStatus,
  fetchUpdateSessionStatus,
  prepareUpdateRemediationStatus,
  restartForUpdate,
  runUpdateRemediationAction,
  startUpdateSession,
  verifyUpdateRestart,
  ApiError,
  type UpdateSessionClaimRequest,
} from "@/lib/api";

import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import { PackageSourceNotice } from "../widgets/shared/PackageSourceNotice";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import type {
  UpdatePreflightReport,
  UpdateRemediationAction,
  UpdateRemediationAffectedFeature,
  UpdateRemediationStatusReport,
  UpdateSession,
  UpdateSessionStatus,
} from "@/lib/types";
import { Icons } from "../Icons";
import {
  actionStatusLabel,
  awaitsFollowUp,
  canRestartItself,
  replacesInPlace,
  restartRefusalText,
  returnsByItself,
  runsInTerminal,
  featureStateLabel,
  impactInput,
  isManualUpdatePath,
  isPortableBootstrapSetupRequired,
  isPortableExternallyManaged,
  portableVolumeIssue,
  type PortableVolumeIssue,
  isPortableIntegrityBlocked,
  isPortableManagedManualPath,
  isPortableManagedOneClickPath,
  isPortableManagedPolicyDisabled,
  isPortableReleaseMetadataUnavailable,
  isPortableArchiveRetired,
  isPortableUpdateUnavailable,
  isReleaseImpactPending,
  isSessionInProgress,
  isUpdateCheckUnavailable,
  packageUpdateIssue,
  remediationLabel,
  sessionForDisplay,
  sessionMessage,
  sessionPhaseLabel,
  statusTitle,
  storeLabel,
  updateTone,
} from "./update-copy";
import styles from "./UpdateWindow.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const CopyIcon = Icons.copy;
const CheckIcon = Icons.check;
const InfoIcon = Icons.info;
const ExternalIcon = Icons.external;
const ChevronRightIcon = Icons.chevronR;

export interface UpdateWindowApi {
  readonly fetchPreflight: () => Promise<UpdatePreflightReport>;
  readonly checkPreflight: () => Promise<UpdatePreflightReport>;
  readonly fetchSessionStatus: () => Promise<UpdateSessionStatus>;
  readonly startSession: typeof startUpdateSession;
  readonly cancelSession: typeof cancelUpdateSession;
  readonly restart: typeof restartForUpdate;
  readonly verifyRestart: typeof verifyUpdateRestart;
  readonly fetchRemediationStatus: () => Promise<UpdateRemediationStatusReport>;
  readonly prepareRemediationStatus: typeof prepareUpdateRemediationStatus;
  readonly runRemediationAction: typeof runUpdateRemediationAction;
}

interface UpdateWindowProps {
  readonly api?: UpdateWindowApi;
}

type LoadState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly report: UpdatePreflightReport;
      readonly session: UpdateSessionStatus;
      readonly remediation: UpdateRemediationStatusReport;
    }
  | { readonly status: "error"; readonly message: string }
  /** Keiko restarted and opened itself in another window; this one belongs to the ended process. */
  | { readonly status: "reopened" };

type BusyAction = "checking" | "starting" | "cancelling" | "restart" | "remediation" | undefined;

type ManualInstallDisplayState = "standard" | "verified";
type ManualCopyState = "idle" | "pressed" | "copied" | "selected" | "failed";
type ManualCopyResult = Exclude<ManualCopyState, "idle" | "pressed" | "failed">;

interface RemediationProjection {
  readonly key: string;
  readonly report: UpdateRemediationStatusReport;
}

const COPY_PRESSED_RESET_MS = 240;
const COPY_FEEDBACK_RESET_MS = 900;
const POLL_DELAYS_MS = [2_500, 5_000, 10_000, 20_000] as const;
// The running Keiko still answers for a moment; after a minute it has not restarted. One that no
// longer answers is switching and starting, which protection software can slow down.
const RESTART_ANSWERING_LIMIT_MS = 60_000;
const RESTART_SILENT_LIMIT_MS = 180_000;
const KEIKO_RELEASES_PAGE_URL = "https://github.com/oscharko-dev/Keiko/releases";

const DEFAULT_API: UpdateWindowApi = {
  fetchPreflight: fetchStartupUpdatePreflight,
  checkPreflight: checkUpdatePreflight,
  fetchSessionStatus: fetchUpdateSessionStatus,
  startSession: startUpdateSession,
  cancelSession: cancelUpdateSession,
  restart: restartForUpdate,
  verifyRestart: verifyUpdateRestart,
  fetchRemediationStatus: fetchUpdateRemediationStatus,
  prepareRemediationStatus: prepareUpdateRemediationStatus,
  runRemediationAction: runUpdateRemediationAction,
};

function errorMessage(error: unknown, t: I18nTranslate): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return t("updates.error.load");
}

function isTransientPollFailure(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === "STARTUP_RECOVERY_PENDING") return true;
    return error.code === "INTERNAL" && [502, 503, 504].includes(error.status);
  }
  if (error instanceof TypeError) return true;
  return (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function candidateRequest(report: UpdatePreflightReport): UpdateSessionClaimRequest | undefined {
  const candidate = report.candidate;
  if (candidate === undefined || candidate.targetVersion !== report.targetVersion) return undefined;
  return {
    candidateId: candidate.candidateId,
    confirmationDigest: candidate.confirmationDigest,
    executionToken: candidate.executionToken,
  };
}

async function loadRemediation(
  api: UpdateWindowApi,
  report: UpdatePreflightReport,
): Promise<UpdateRemediationStatusReport> {
  const impact = impactInput(report);
  if (report.targetVersion !== undefined && impact !== undefined) {
    return api.prepareRemediationStatus({
      targetVersion: report.targetVersion,
      impact,
      persist: true,
    });
  }
  return api.fetchRemediationStatus();
}

function remediationProjectionKey(
  report: UpdatePreflightReport,
  status: UpdateSessionStatus,
): string {
  const selected = sessionForDisplay(status, report);
  let sessionLocation = "none";
  if (status.activeSession !== undefined) sessionLocation = "active";
  else if (status.lastSession !== undefined) sessionLocation = "last";
  return JSON.stringify({
    targetVersion: report.targetVersion,
    impact: impactInput(report),
    persistence: status.persistence,
    sessionLocation,
    session:
      selected === undefined
        ? undefined
        : {
            sessionId: selected.sessionId,
            candidateId: selected.candidateId,
            targetVersion: selected.targetVersion,
            phase: selected.phase,
            lifecyclePhase: selected.lifecycle.phase,
            cancellationCutoff: selected.lifecycle.cancellationCutoff,
            failureReason: selected.failureReason,
            restartRequired: selected.restartRequired,
          },
  });
}

function selectCopyTarget(target: HTMLElement | null): boolean {
  if (target === null || typeof window === "undefined") return false;
  const selection = window.getSelection();
  if (selection === null || typeof document === "undefined") return false;
  const range = document.createRange();
  range.selectNodeContents(target);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

async function writeTextWithFallback(
  text: string,
  visibleTarget: HTMLElement | null,
): Promise<ManualCopyResult> {
  const writeText = typeof navigator === "undefined" ? undefined : navigator.clipboard?.writeText;
  if (writeText !== undefined && navigator.clipboard !== undefined) {
    try {
      await writeText.call(navigator.clipboard, text);
      return "copied";
    } catch {
      // Restricted clipboard contexts can still allow the selection-backed fallback.
    }
  }
  if (selectCopyTarget(visibleTarget)) return "selected";
  throw new Error("clipboard-unavailable");
}

function versionText(
  report: UpdatePreflightReport,
  t: I18nTranslate,
  manualInstallState: ManualInstallDisplayState,
  session?: UpdateSessionStatus | undefined,
  visibleSession?: UpdateSession | undefined,
): string {
  if (manualInstallState === "verified") {
    return t("updates.versionInstalled", { version: report.currentVersion });
  }
  if (isPortableExternallyManaged(report, session)) {
    return t("updates.versionExternallyManaged", { current: report.currentVersion });
  }
  if (isPortableUpdateUnavailable(report, session)) {
    return t("updates.versionPortableUpdateUnavailable", { current: report.currentVersion });
  }
  if (isPortableBootstrapSetupRequired(report, session)) {
    return t("updates.versionSetupRequired", { current: report.currentVersion });
  }
  if (isPortableReleaseMetadataUnavailable(report)) {
    return t("updates.versionReleaseUnavailable", { current: report.currentVersion });
  }
  if (visibleSession?.phase === "succeeded") {
    return t("updates.versionLine", {
      current: visibleSession.targetVersion,
      target: visibleSession.targetVersion,
    });
  }
  if (isUpdateCheckUnavailable(report)) {
    return t("updates.versionUnavailable", { current: report.currentVersion });
  }
  const target = report.targetVersion ?? t("updates.versionUnknown");
  return t("updates.versionLine", { current: report.currentVersion, target });
}

function hasReleaseNotes(report: UpdatePreflightReport): boolean {
  return report.patchNotes !== undefined || report.release !== undefined;
}

function patchNotesReportFor(
  report: UpdatePreflightReport,
  session: ReturnType<typeof sessionForDisplay>,
  cachedReport: UpdatePreflightReport | undefined,
): UpdatePreflightReport {
  if (hasReleaseNotes(report)) return report;
  if (
    session?.phase === "succeeded" &&
    cachedReport?.targetVersion === session.targetVersion &&
    hasReleaseNotes(cachedReport)
  ) {
    return cachedReport;
  }
  return report;
}

function copyFeedbackLabel(
  copyState: ManualCopyState,
  buttonLabel: string,
  t: I18nTranslate,
): string {
  if (copyState === "copied") return t("updates.manual.copyCopied");
  if (copyState === "selected") return t("updates.manual.copySelectedShort");
  if (copyState === "failed") return t("updates.manual.copyFailedShort");
  return buttonLabel;
}

// Keep a long option on the next line as a whole. Preserve every space for selection and copying.
function commandOptions(text: string): ReactNode {
  return Array.from(text.matchAll(/[^ ]+| +/gu), (match) => {
    const word = match[0];
    if (!word.startsWith("--")) return word;
    return (
      <span className={styles.cmpCommandOption} key={match.index}>
        {word}
      </span>
    );
  });
}

function ManualInstructionCopyTarget({
  command,
  text,
  targetRef,
}: {
  readonly command: boolean;
  readonly text: string;
  readonly targetRef: RefObject<HTMLElement | null>;
}): ReactNode {
  if (command) {
    return (
      <code ref={targetRef} className={styles.cmpCommandCopyCode}>
        {commandOptions(text)}
      </code>
    );
  }
  return (
    <span ref={targetRef} className="upd-command-copy-text">
      {text}
    </span>
  );
}

function ManualInstructionCopyButton({
  copyState,
  buttonLabel,
  buttonFeedbackLabel,
  onCopy,
}: {
  readonly copyState: ManualCopyState;
  readonly buttonLabel: string;
  readonly buttonFeedbackLabel: string;
  readonly onCopy: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      className="upd-command-copy-btn"
      data-copied={copyState === "copied" ? "true" : "false"}
      data-pressed={copyState === "pressed" ? "true" : "false"}
      data-selected={copyState === "selected" ? "true" : "false"}
      data-failed={copyState === "failed" ? "true" : "false"}
      aria-label={buttonLabel}
      title={buttonFeedbackLabel}
      onClick={onCopy}
    >
      <CopyIcon size={14} aria-hidden="true" />
      <span className="sr-only">{buttonLabel}</span>
    </button>
  );
}

function ManualInstructionCopyFrame({
  text,
  command,
  label,
  copyLabel,
}: {
  readonly text: string;
  readonly command: boolean;
  readonly label?: string | undefined;
  readonly copyLabel?: string | undefined;
}): ReactNode {
  const t = useTranslate();
  const [copyState, setCopyState] = useState<ManualCopyState>("idle");
  const copyTargetRef = useRef<HTMLElement>(null);
  const frameLabel =
    label ??
    (command ? t("updates.manual.copyCommandLabel") : t("updates.manual.copyInstructionLabel"));
  const buttonLabel =
    copyLabel ?? (command ? t("updates.manual.copyCommand") : t("updates.manual.copyInstructions"));
  const buttonFeedbackLabel = copyFeedbackLabel(copyState, buttonLabel, t);
  const copyStatusLabel =
    copyState === "copied" || copyState === "selected" || copyState === "failed"
      ? buttonFeedbackLabel
      : "";
  useEffect(() => {
    if (copyState === "idle" || typeof window === "undefined") return;
    const resetMs = copyState === "pressed" ? COPY_PRESSED_RESET_MS : COPY_FEEDBACK_RESET_MS;
    const timer = window.setTimeout(() => setCopyState("idle"), resetMs);
    return (): void => window.clearTimeout(timer);
  }, [copyState]);
  const handleCopy = (): void => {
    setCopyState("pressed");
    void writeTextWithFallback(text, copyTargetRef.current).then(
      (result) => setCopyState(result),
      () => setCopyState("failed"),
    );
  };
  return (
    <div className="upd-command-copy" data-kind={command ? "command" : "instruction"}>
      <strong>{frameLabel}</strong>
      <div className={classNames("upd-command-line", styles.cmpCommandLine)}>
        <ManualInstructionCopyTarget command={command} text={text} targetRef={copyTargetRef} />
        <ManualInstructionCopyButton
          copyState={copyState}
          buttonLabel={buttonLabel}
          buttonFeedbackLabel={buttonFeedbackLabel}
          onCopy={handleCopy}
        />
        <span className="sr-only" role="status" aria-live="polite">
          {copyStatusLabel}
        </span>
      </div>
    </div>
  );
}

type ManualPackageManager = "npm" | "yarn";

interface ManualPackageCommand {
  readonly manager: ManualPackageManager;
  readonly text: string;
}

function detectedManualPackageManager(
  session: UpdateSessionStatus,
): ManualPackageManager | undefined {
  const manager = session.installMode.packageManager;
  return manager === "npm" || manager === "yarn" ? manager : undefined;
}

function packageCommandText(
  manager: ManualPackageManager,
  packageName: string,
  packageVersion: string,
): string {
  const packageSpec = `${packageName}@${packageVersion}`;
  return manager === "npm"
    ? `npm install --global --ignore-scripts ${packageSpec}`
    : `yarn global add --ignore-scripts ${packageSpec}`;
}

function packageManagerLabel(manager: ManualPackageManager): string {
  return manager === "npm" ? "npm" : "Yarn";
}

function manualPackageManagerCommands(
  session: UpdateSessionStatus,
  targetVersion: string | undefined,
): readonly ManualPackageCommand[] {
  if (targetVersion === undefined) return [];
  const detectedManager = detectedManualPackageManager(session);
  const managers: readonly ManualPackageManager[] =
    detectedManager === undefined ? ["npm", "yarn"] : [detectedManager];
  return managers.map((manager) => ({
    manager,
    text: packageCommandText(manager, session.installMode.packageName, targetVersion),
  }));
}

interface RestartCommand {
  readonly id: "restart";
  readonly label: string;
  readonly text: string;
}

function restartCommands(session: UpdateSession, t: I18nTranslate): readonly RestartCommand[] {
  const preview = session.restartCommandPreview;
  if (preview === undefined) return [];
  return [{ id: "restart", label: t("updates.restart.commandLabel"), text: preview.label }];
}

function installModeDetailText(session: UpdateSessionStatus, t: I18nTranslate): string {
  const kind = session.installMode.installKind;
  if (kind === "portable-managed") return t("updates.details.installModePortableManaged");
  return kind ?? session.installMode.status;
}

function primaryActionTextForOpenSession(
  session: UpdateSession,
  t: I18nTranslate,
): string | undefined {
  if (awaitsFollowUp(session)) return t("updates.primary.followUp");
  if (session.phase === "restart-required") {
    return canRestartItself(session)
      ? t("updates.primary.restartNow", { version: session.targetVersion })
      : t("updates.primary.restart");
  }
  const beside = session.packageManager === "npm" && !replacesInPlace(session);
  return beside ? t("updates.primary.running") : undefined;
}

function primaryActionTextForSession(
  visibleSession: ReturnType<typeof sessionForDisplay>,
  remediation: UpdateRemediationStatusReport,
  t: I18nTranslate,
): string | undefined {
  if (visibleSession?.phase === "succeeded") {
    return remediation.updateCanComplete
      ? t("updates.primary.installed")
      : t("updates.primary.followUp");
  }
  if (visibleSession === undefined) return undefined;
  if (visibleSession.phase === "cancelled") return t("updates.primary.cancelled");
  if (visibleSession.phase === "failed") return t("updates.primary.failed");
  return primaryActionTextForOpenSession(visibleSession, t);
}

function primaryActionTextForAvailableReport(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  remediation: UpdateRemediationStatusReport,
  t: I18nTranslate,
): string {
  if (isUpdateCheckUnavailable(report)) return t("updates.primary.unavailable");
  if (isManualUpdatePath(report, session)) return t("updates.primary.manual");
  if (isReleaseImpactPending(report)) return t("updates.primary.reviewPending");
  if (report.updateAvailable && candidateRequest(report) === undefined) {
    return t("updates.primary.claimUnavailable");
  }
  if (remediation.overallStatus === "manual-review-required") {
    return t("updates.primary.manualReview");
  }
  if (isPortableManagedOneClickPath(report, session)) return t("updates.primary.portableAvailable");
  return report.updateAvailable ? t("updates.primary.available") : t("updates.primary.current");
}

function primaryActionTextForPortable(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  t: I18nTranslate,
): string | undefined {
  if (isPortableExternallyManaged(report, session)) {
    return t("updates.primary.portableExternallyManaged");
  }
  if (isPortableArchiveRetired(report)) return t("updates.portableArchiveRetired.guidance");
  if (isPortableUpdateUnavailable(report, session)) {
    return t("updates.portableUpdateUnavailable.guidance");
  }
  if (isPortableBootstrapSetupRequired(report, session)) {
    return t("updates.primary.portableSetupRequired");
  }
  if (isPortableReleaseMetadataUnavailable(report)) {
    return t("updates.primary.releaseUnavailable");
  }
  if (report.updateAvailable && isPortableManagedPolicyDisabled(session)) {
    return t("updates.primary.policyDisabled");
  }
  return undefined;
}

function primaryActionText(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  remediation: UpdateRemediationStatusReport,
  t: I18nTranslate,
  manualInstallState: ManualInstallDisplayState,
): string {
  const visibleSession = sessionForDisplay(session, report);
  if (manualInstallState === "verified") return t("updates.primary.installed");
  const sessionText = primaryActionTextForSession(visibleSession, remediation, t);
  if (sessionText !== undefined) return sessionText;
  const portableText = primaryActionTextForPortable(report, session, t);
  if (portableText !== undefined) return portableText;
  return primaryActionTextForAvailableReport(report, session, remediation, t);
}

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values
    .filter((value): value is string => value !== false && value !== undefined)
    .join(" ");
}

function blocksAutomaticInstall(remediation: UpdateRemediationStatusReport): boolean {
  return (
    remediation.overallStatus === "manual-review-required" || remediation.overallStatus === "failed"
  );
}

function manualReviewRisk(feature: UpdateRemediationAffectedFeature, t: I18nTranslate): string {
  const reason = feature.reason.trim();
  return reason.length > 0
    ? reason
    : t("updates.manualReview.featureRisk", { feature: feature.label });
}

function summaryTitleText(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  visibleSession: ReturnType<typeof sessionForDisplay>,
  manualInstallState: ManualInstallDisplayState,
  t: I18nTranslate,
): string {
  if (manualInstallState === "verified") return t("updates.status.success");
  const volumeIssue = portableVolumeIssue(report);
  if (volumeIssue !== undefined) return t(`updates.status.portableVolume.${volumeIssue}`);
  if (isPortableExternallyManaged(report, session)) {
    return t("updates.status.portableExternallyManaged");
  }
  if (isPortableUpdateUnavailable(report, session)) {
    return t("updates.status.portableUpdateUnavailable");
  }
  if (isPortableBootstrapSetupRequired(report, session)) {
    return t("updates.status.portableSetupRequired");
  }
  return statusTitle(report, visibleSession, t);
}

function SummaryCard({
  report,
  session,
  remediation,
  manualInstallState,
  titleRef,
}: {
  readonly report: UpdatePreflightReport;
  readonly session: UpdateSessionStatus;
  readonly remediation: UpdateRemediationStatusReport;
  readonly manualInstallState: ManualInstallDisplayState;
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
}): ReactNode {
  const t = useTranslate();
  const visibleSession = sessionForDisplay(session, report);
  const showBackupAdvice =
    report.updateAvailable &&
    visibleSession === undefined &&
    report.packageSourceCause === undefined;
  const tone = updateTone(report, visibleSession, remediation);
  return (
    <div className="upd-summary" data-tone={tone}>
      <span className="upd-summary-icon" aria-hidden="true">
        {tone === "success" ? <CheckIcon size={18} /> : <InfoIcon size={18} />}
      </span>
      <div>
        <p className="upd-kicker">{t("updates.window.kicker")}</p>
        <h2
          id="updates-window-title"
          ref={titleRef}
          tabIndex={-1}
          className="upd-title"
          aria-describedby={showBackupAdvice ? "updates-backup-advice" : undefined}
        >
          {summaryTitleText(report, session, visibleSession, manualInstallState, t)}
        </h2>
        <p className="upd-body">
          {versionText(report, t, manualInstallState, session, visibleSession)}
        </p>
        {showBackupAdvice ? (
          <p className="upd-body" id="updates-backup-advice">
            {t("updates.backupBeforeInstall")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

interface SessionPrimaryActionProps {
  readonly session: NonNullable<ReturnType<typeof sessionForDisplay>>;
  readonly busy: BusyAction;
  readonly onCheck: () => void;
  readonly onCancel: () => void;
  readonly onRestart: () => void;
  readonly onVerifyRestart: () => void;
  readonly canVerifyRestart: boolean;
}

function RestartActions({
  session,
  disabled,
  canVerifyRestart,
  onRestart,
  onVerifyRestart,
}: Pick<
  SessionPrimaryActionProps,
  "session" | "canVerifyRestart" | "onRestart" | "onVerifyRestart"
> & {
  readonly disabled: boolean;
}): ReactNode {
  const t = useTranslate();
  if (canRestartItself(session)) {
    // The restarted Keiko settles the update itself, so there is nothing left to confirm.
    return (
      <button type="button" className="upd-primary-btn" disabled={disabled} onClick={onRestart}>
        {t("updates.action.restart")}
      </button>
    );
  }
  if (awaitsFollowUp(session)) {
    return (
      <button
        type="button"
        className="upd-secondary-btn"
        disabled={disabled || !canVerifyRestart}
        onClick={onVerifyRestart}
      >
        {t("updates.action.check")}
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        className="upd-primary-btn"
        aria-describedby="updates-restart-verification-help"
        disabled={disabled || !canVerifyRestart}
        onClick={onVerifyRestart}
      >
        {t("updates.action.verifyRestart")}
      </button>
      <span id="updates-restart-verification-help" className="sr-only">
        {t("updates.restart.verifyHelp")}
      </span>
    </>
  );
}

function canCancelSession(session: SessionPrimaryActionProps["session"]): boolean {
  return (
    isSessionInProgress(session) &&
    session.cancelable &&
    session.lifecycle.cancellationCutoff === "not-reached"
  );
}

function SessionPrimaryAction(props: SessionPrimaryActionProps): ReactNode {
  const { session, busy, onCheck, onCancel } = props;
  const t = useTranslate();
  const disabled = busy !== undefined;
  if (session.phase === "restart-required") {
    return <RestartActions {...props} disabled={disabled} />;
  }
  if (session.phase === "failed" && session.retryable) {
    return (
      <UpdateCheckButton
        className="upd-primary-btn"
        disabled={disabled}
        onCheck={onCheck}
        label={t("updates.action.retry")}
      />
    );
  }
  if (session.phase === "succeeded" || session.phase === "cancelled") {
    return (
      <UpdateCheckButton
        className="upd-secondary-btn"
        disabled={disabled}
        onCheck={onCheck}
        label={t("updates.action.check")}
      />
    );
  }
  if (!canCancelSession(session)) return null;
  return (
    <UpdateCheckButton
      className="upd-secondary-btn"
      disabled={disabled}
      onCheck={onCancel}
      label={t("updates.action.cancel")}
    />
  );
}

function UpdateCheckButton({
  className,
  disabled,
  onCheck,
  label,
}: {
  readonly className: string;
  readonly disabled: boolean;
  readonly onCheck: () => void;
  readonly label: string;
}): ReactNode {
  return (
    <button type="button" className={className} disabled={disabled} onClick={onCheck}>
      {label}
    </button>
  );
}

interface PrimaryActionsProps {
  readonly report: UpdatePreflightReport;
  readonly session: UpdateSessionStatus;
  readonly remediation: UpdateRemediationStatusReport;
  readonly busy: BusyAction;
  readonly onCheck: () => void;
  readonly onStart: () => void;
  readonly onCancel: () => void;
  readonly onRestart: () => void;
  readonly onVerifyRestart: () => void;
  readonly canVerifyRestart: boolean;
}

function shouldShowCheckAction(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  remediation: UpdateRemediationStatusReport,
): boolean {
  return (
    !report.updateAvailable ||
    blocksAutomaticInstall(remediation) ||
    candidateRequest(report) === undefined
  );
}

function PrimaryActions({
  report,
  session,
  remediation,
  busy,
  onCheck,
  onStart,
  onCancel,
  onRestart,
  onVerifyRestart,
  canVerifyRestart,
}: PrimaryActionsProps): ReactNode {
  const t = useTranslate();
  const visibleSession = sessionForDisplay(session, report);
  const disabled = busy !== undefined;
  const manual = isManualUpdatePath(report, session);
  const portableManaged = isPortableManagedOneClickPath(report, session);
  if (visibleSession !== undefined)
    return (
      <SessionPrimaryAction
        session={visibleSession}
        busy={busy}
        onCheck={onCheck}
        onCancel={onCancel}
        onRestart={onRestart}
        onVerifyRestart={onVerifyRestart}
        canVerifyRestart={canVerifyRestart}
      />
    );
  if (manual || shouldShowCheckAction(report, session, remediation)) {
    if (manual) return null;
    return (
      <UpdateCheckButton
        className="upd-secondary-btn"
        disabled={disabled}
        onCheck={onCheck}
        label={t("updates.action.check")}
      />
    );
  }
  return (
    <UpdateCheckButton
      className="upd-primary-btn"
      disabled={disabled}
      onCheck={onStart}
      label={portableManaged ? t("updates.action.updatePortable") : t("updates.action.install")}
    />
  );
}

function ProgressPanel({ session }: { readonly session: ReturnType<typeof sessionForDisplay> }) {
  const t = useTranslate();
  if (session === undefined || !isSessionInProgress(session)) return null;
  const { completedBytes, totalBytes } = session.lifecycle.progress;
  const hasBoundedProgress = totalBytes !== undefined && totalBytes > 0;
  return (
    <section className="upd-panel" role="status" aria-live="polite">
      <div className="upd-panel-head">
        <strong>{sessionPhaseLabel(session, t)}</strong>
        <span>{sessionMessage(session, t)}</span>
      </div>
      <progress
        className="upd-progress"
        aria-label={t("updates.progress.label")}
        {...(hasBoundedProgress
          ? { max: totalBytes, value: Math.min(Math.max(completedBytes, 0), totalBytes) }
          : {})}
      />
    </section>
  );
}

function RestartRequiredDetails({
  session,
  restartFailed,
}: {
  readonly session: UpdateSession;
  readonly restartFailed: boolean;
}): ReactNode {
  const t = useTranslate();
  const commands = restartCommands(session, t);
  const byHand = !canRestartItself(session);
  return (
    <details className="upd-details upd-restart-details" open={byHand || restartFailed}>
      <summary>{t(byHand ? "updates.restart.summary" : "updates.restart.summaryByHand")}</summary>
      <div className="upd-details-body">
        {byHand ? <p>{t("updates.restart.ready", { version: session.targetVersion })}</p> : null}
        {runsInTerminal(session) ? <p>{t("updates.restart.stopFirst")}</p> : null}
        <p>
          {commands.length > 0
            ? t("updates.restart.instructions")
            : t("updates.restart.genericInstructions")}
        </p>
        {commands.length > 0 ? (
          <div className="upd-command-list" aria-label={t("updates.restart.commandListLabel")}>
            {commands.map((command) => (
              <ManualInstructionCopyFrame
                key={command.id}
                text={command.text}
                command
                label={command.label}
                copyLabel={t("updates.manual.copyCommand")}
              />
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function RestartVerificationFeedback({
  session,
}: {
  readonly session: ReturnType<typeof sessionForDisplay>;
}): ReactNode {
  const t = useTranslate();
  if (session?.phase !== "restart-required" || session.failureReason !== "restart-version-mismatch")
    return null;
  return (
    <div className="upd-restart-verification-feedback" role="status" aria-live="polite">
      {t("updates.restart.notDetected")}
    </div>
  );
}

function SessionOutcomePanel({
  session,
  patchNotesReport,
  restartFailed,
}: {
  readonly session: ReturnType<typeof sessionForDisplay>;
  readonly patchNotesReport: UpdatePreflightReport;
  readonly restartFailed: boolean;
}): ReactNode {
  const t = useTranslate();
  if (session === undefined || isSessionInProgress(session)) return null;
  if (session.phase === "succeeded" && hasReleaseNotes(patchNotesReport)) {
    return (
      <details className="upd-panel upd-outcome-details">
        <summary className="upd-outcome-summary">
          <div className="upd-panel-head">
            <strong>{sessionPhaseLabel(session, t)}</strong>
            <span>{sessionMessage(session, t)}</span>
          </div>
          <span className="upd-secondary-btn upd-outcome-patch-trigger">
            {t("updates.patchNotes.summary")}
          </span>
        </summary>
        <div className="upd-outcome-notes">
          <PatchNotesContent report={patchNotesReport} />
        </div>
      </details>
    );
  }
  if (session.phase === "restart-required" && !awaitsFollowUp(session)) {
    return <RestartRequiredDetails session={session} restartFailed={restartFailed} />;
  }
  return (
    <section
      className="upd-panel"
      role={session.phase === "failed" ? "alert" : undefined}
      aria-live={session.phase === "failed" ? "assertive" : "polite"}
    >
      <div className="upd-panel-head">
        <strong>{sessionPhaseLabel(session, t)}</strong>
        <span>{sessionMessage(session, t)}</span>
      </div>
    </section>
  );
}

/** An action names what to do afterwards, not that a changed store may bar the way back. */
function mayBarTheWayBack(report: UpdatePreflightReport, session: UpdateSessionStatus): boolean {
  return (report.impact?.stateImpact ?? []).length > 0 && returnsByItself(report, session);
}

function hidesImpact(
  remediation: UpdateRemediationStatusReport,
  impacts: number,
  goingBack: boolean,
): boolean {
  if (remediation.overallStatus === "manual-review-required") return true;
  if (remediation.actions.length > 0) return !goingBack || !remediation.actions.some(actionVisible);
  return impacts === 0 && remediation.affectedFeatures.length === 0;
}

function ImpactPanel({
  report,
  session,
  remediation,
}: {
  readonly report: UpdatePreflightReport;
  readonly session: UpdateSessionStatus;
  readonly remediation: UpdateRemediationStatusReport;
}): ReactNode {
  const t = useTranslate();
  const impacts = report.impact?.stateImpact ?? [];
  const goingBack = mayBarTheWayBack(report, session);
  if (hidesImpact(remediation, impacts.length, goingBack)) return null;
  return (
    <section className="upd-panel" aria-labelledby="updates-impact-title">
      <div className="upd-panel-head">
        <strong id="updates-impact-title">{t("updates.impact.title")}</strong>
        <span>{t("updates.impact.body")}</span>
      </div>
      {goingBack ? <p>{t("updates.impact.goingBack")}</p> : null}
      {impacts.length > 0 ? (
        <ul className="upd-impact-list">
          {impacts.map((impact) => (
            <li key={`${impact.store}:${impact.remediation}`}>
              <span>{impact.description}</span>
              <small>{storeLabel(impact.store)}</small>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function remediationHasFailure(remediation: UpdateRemediationStatusReport): boolean {
  return (
    remediation.overallStatus === "failed" ||
    remediation.actions.some((action) => action.status === "failed")
  );
}

function actionStatusOpen(action: UpdateRemediationAction): boolean {
  return action.status === "pending" || action.status === "failed" || action.status === "deferred";
}

function actionVisible(action: UpdateRemediationAction): boolean {
  return action.status !== "completed" && action.status !== "not-needed";
}

function remediationRunnable(session: ReturnType<typeof sessionForDisplay>): boolean {
  return session?.phase === "restart-required" || session?.phase === "succeeded";
}

function featureForAction(
  remediation: UpdateRemediationStatusReport,
  action: UpdateRemediationAction,
) {
  return remediation.affectedFeatures.find((feature) =>
    feature.actionIds.includes(action.actionId),
  );
}

function PlannedRemediationPanel({
  remediation,
}: {
  readonly remediation: UpdateRemediationStatusReport;
}): ReactNode {
  const t = useTranslate();
  const visibleActions = remediation.actions.filter(actionVisible);
  if (visibleActions.length === 0) return null;
  return (
    <section className="upd-panel" aria-labelledby="updates-planned-remediation-title">
      <div className="upd-panel-head">
        <strong id="updates-planned-remediation-title">
          {t("updates.remediation.plannedTitle")}
        </strong>
        <span>{t("updates.remediation.plannedBody")}</span>
      </div>
      {visibleActions.map((action) => {
        const feature = featureForAction(remediation, action);
        return (
          <div className="upd-action" key={action.actionId}>
            <div>
              <div className="upd-action-title">
                <strong>{remediationLabel(action.remediation, t)}</strong>
              </div>
              <small>{feature?.reason ?? action.message}</small>
            </div>
          </div>
        );
      })}
    </section>
  );
}

function remediationHeaderTitle(
  isManualReview: boolean,
  hasFailedAction: boolean,
  hasDeferredAction: boolean,
  t: I18nTranslate,
): string {
  if (isManualReview) return t("updates.manualReview.title");
  if (hasFailedAction) return t("updates.remediation.failedTitle");
  if (hasDeferredAction) return t("updates.remediation.deferredTitle");
  return t("updates.remediation.title");
}

function remediationHeaderBody(
  isManualReview: boolean,
  hasFailedAction: boolean,
  hasDeferredAction: boolean,
  remediation: UpdateRemediationStatusReport,
  t: I18nTranslate,
): string {
  if (isManualReview) return t("updates.manualReview.body");
  if (hasFailedAction) return t("updates.remediation.failedBody");
  if (hasDeferredAction) return t("updates.remediation.deferredBody");
  if (remediation.updateCanComplete) return t("updates.remediation.canComplete");
  return t("updates.remediation.needsAction");
}

function RemediationFeatureSummary({
  showFeatureSummary,
  isManualReview,
  remediation,
  t,
}: {
  readonly showFeatureSummary: boolean;
  readonly isManualReview: boolean;
  readonly remediation: UpdateRemediationStatusReport;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!showFeatureSummary) return null;
  if (isManualReview) {
    return (
      <>
        {remediation.affectedFeatures.map((feature) => (
          <div className="upd-action" key={feature.featureId}>
            <div>
              <div className="upd-action-title">
                <strong>{feature.label}</strong>
              </div>
              <small>{manualReviewRisk(feature, t)}</small>
            </div>
          </div>
        ))}
      </>
    );
  }
  if (remediation.affectedFeatures.length === 0) return null;
  return (
    <ul className="upd-feature-list">
      {remediation.affectedFeatures.map((feature) => (
        <li key={feature.featureId}>
          <span>{feature.label}</span>
          <span className="upd-chip">{featureStateLabel(feature.state, t)}</span>
          <small>{feature.reason}</small>
        </li>
      ))}
    </ul>
  );
}

function actionTitleText(
  action: UpdateRemediationAction,
  feature: UpdateRemediationAffectedFeature | undefined,
  manualReviewAction: boolean,
  t: I18nTranslate,
): string {
  if (manualReviewAction) return feature?.label ?? remediationLabel(action.remediation, t);
  return remediationLabel(action.remediation, t);
}

function actionDescriptionText(
  action: UpdateRemediationAction,
  feature: UpdateRemediationAffectedFeature | undefined,
  manualReviewAction: boolean,
  t: I18nTranslate,
): string {
  if (manualReviewAction && feature !== undefined) return manualReviewRisk(feature, t);
  return feature?.reason ?? action.message;
}

function RemediationActionButtons({
  action,
  busy,
  onAction,
  t,
}: {
  readonly action: UpdateRemediationAction;
  readonly busy: BusyAction;
  readonly onAction: (action: UpdateRemediationAction, decision: "run" | "defer") => void;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="upd-action-buttons">
      {action.canRun ? (
        <button
          type="button"
          className="upd-secondary-btn"
          disabled={busy !== undefined}
          onClick={() => onAction(action, "run")}
        >
          {action.status === "deferred"
            ? t("updates.action.runDeferred")
            : t("updates.action.runRemediation")}
        </button>
      ) : null}
      {action.canDefer && action.status !== "deferred" ? (
        <button
          type="button"
          className="upd-ghost-btn"
          disabled={busy !== undefined}
          onClick={() => onAction(action, "defer")}
        >
          {t("updates.action.defer")}
        </button>
      ) : null}
    </div>
  );
}

function RemediationActionItem({
  action,
  remediation,
  busy,
  onAction,
  t,
}: {
  readonly action: UpdateRemediationAction;
  readonly remediation: UpdateRemediationStatusReport;
  readonly busy: BusyAction;
  readonly onAction: (action: UpdateRemediationAction, decision: "run" | "defer") => void;
  readonly t: I18nTranslate;
}): ReactNode {
  const feature = featureForAction(remediation, action);
  const manualReviewAction = action.status === "manual-review-required";
  const open = actionStatusOpen(action);
  return (
    <div className={classNames("upd-action", action.status === "failed" && styles.failedAction)}>
      <div>
        <div className="upd-action-title">
          <strong>{actionTitleText(action, feature, manualReviewAction, t)}</strong>
          {manualReviewAction ? null : (
            <span className="upd-chip">{actionStatusLabel(action.status, t)}</span>
          )}
        </div>
        <small>{actionDescriptionText(action, feature, manualReviewAction, t)}</small>
        {action.instructions !== undefined ? <small>{action.instructions}</small> : null}
        {action.failure === "search-model-change-open" ? (
          <small>{t("updates.remediation.searchModelChange")}</small>
        ) : null}
        {action.failure === "connector-sync-required" ? (
          <small>{t("updates.remediation.connectorSync")}</small>
        ) : null}
        {action.status === "failed" ? (
          <small className={styles.failedCopy}>{t("updates.remediation.failedActionHelp")}</small>
        ) : null}
      </div>
      {open ? (
        <RemediationActionButtons action={action} busy={busy} onAction={onAction} t={t} />
      ) : null}
    </div>
  );
}

function RemediationPanel({
  report,
  remediation,
  busy,
  onAction,
}: {
  readonly report: UpdatePreflightReport;
  readonly remediation: UpdateRemediationStatusReport;
  readonly busy: BusyAction;
  readonly onAction: (action: UpdateRemediationAction, decision: "run" | "defer") => void;
}): ReactNode {
  const t = useTranslate();
  if (remediation.actions.length === 0 && remediation.affectedFeatures.length === 0) return null;
  const visibleActions = remediation.actions.filter(actionVisible);
  if (remediation.actions.length > 0 && visibleActions.length === 0) return null;
  const showFeatureSummary = remediation.actions.length === 0;
  const isManualReview = remediation.overallStatus === "manual-review-required";
  const hasFailedAction = remediationHasFailure(remediation);
  const hasBlockedAction = visibleActions.some(
    (action) =>
      action.failure === "search-model-change-open" || action.failure === "connector-sync-required",
  );
  const hasDeferredAction = visibleActions.some((action) => action.status === "deferred");
  const showDecisionCopy =
    !isManualReview && report.impact?.userActionRequired === true && !remediation.updateCanComplete;
  return (
    <section
      className={classNames(
        "upd-panel",
        (isManualReview || (hasBlockedAction && !hasFailedAction)) && styles.warningRemediation,
        hasFailedAction && styles.failedRemediation,
      )}
      aria-labelledby="updates-remediation-title"
      aria-live={hasFailedAction ? "assertive" : "polite"}
      role={hasFailedAction ? "alert" : undefined}
    >
      <div className="upd-panel-head">
        <strong id="updates-remediation-title">
          {remediationHeaderTitle(isManualReview, hasFailedAction, hasDeferredAction, t)}
        </strong>
        <span>
          {remediationHeaderBody(
            isManualReview,
            hasFailedAction,
            hasDeferredAction,
            remediation,
            t,
          )}
        </span>
      </div>
      <RemediationFeatureSummary
        showFeatureSummary={showFeatureSummary}
        isManualReview={isManualReview}
        remediation={remediation}
        t={t}
      />
      {visibleActions.map((action) => (
        <RemediationActionItem
          key={action.actionId}
          action={action}
          remediation={remediation}
          busy={busy}
          onAction={onAction}
          t={t}
        />
      ))}
      {showDecisionCopy ? (
        <p className="upd-muted">{t("updates.remediation.userActionRequired")}</p>
      ) : null}
    </section>
  );
}

const NPM_INSTALL_COMMAND = "npm install -g @oscharko-dev/keiko";

function portableInstallModePath(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
): ReactNode {
  if (isPortableExternallyManaged(report, session)) return <PortableExternallyManagedPath />;
  if (isPortableArchiveRetired(report)) return <PortableArchiveRetiredPath />;
  if (isPortableUpdateUnavailable(report, session)) {
    return <PortableUpdateUnavailablePath releaseUrl={report.release?.url} />;
  }
  if (isPortableBootstrapSetupRequired(report, session)) return <PortableSetupRequiredPath />;
  return undefined;
}

function ManualPath({
  report,
  session,
  busy,
  instructionsOpen,
  onInstructionsOpenChange,
  onCheck,
}: {
  readonly report: UpdatePreflightReport;
  readonly session: UpdateSessionStatus;
  readonly busy: BusyAction;
  readonly instructionsOpen: boolean;
  readonly onInstructionsOpenChange: (open: boolean) => void;
  readonly onCheck: () => void;
}): ReactNode {
  const t = useTranslate();
  const volumeIssue = portableVolumeIssue(report);
  if (volumeIssue !== undefined) {
    return <PortableVolumePath issue={volumeIssue} busy={busy} onCheck={onCheck} />;
  }
  const installModePath = portableInstallModePath(report, session);
  if (installModePath !== undefined) return installModePath;
  if (!isManualUpdatePath(report, session)) return null;
  if (report.updateAvailable && isPortableManagedPolicyDisabled(session)) {
    return <PortablePolicyDisabledPath busy={busy} onCheck={onCheck} />;
  }
  if (isPortableManagedManualPath(report, session)) {
    return <PortableManualPath report={report} busy={busy} onCheck={onCheck} />;
  }
  const issue = packageUpdateIssue(report);
  const instructions = session.installMode.manualInstructions ?? t("updates.manual.default");
  const commands = manualPackageManagerCommands(session, report.targetVersion);
  const releaseUrl = report.release?.url;
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-manual-title">
      <div className="upd-panel-head">
        <strong id="updates-manual-title">{t("updates.manual.title")}</strong>
        <span>
          {issue === undefined ? t("updates.manual.body") : t(`updates.package.issue.${issue}`)}
        </span>
      </div>
      <ol className="upd-manual-steps">
        <li>{t("updates.manual.stepCommand")}</li>
        <li>{t("updates.manual.stepRestart")}</li>
        <li>{t("updates.manual.stepCheck")}</li>
      </ol>
      <details
        className="upd-manual-commands"
        open={instructionsOpen}
        onToggle={(event) => onInstructionsOpenChange(event.currentTarget.open)}
      >
        <summary>{t("updates.manual.instructionsSummary")}</summary>
        <div className="upd-manual-commands-body">
          <p>{instructions}</p>
          {commands.length > 0 ? (
            <div className="upd-command-list" aria-label={t("updates.manual.commandListLabel")}>
              {commands.map((command) => (
                <ManualInstructionCopyFrame
                  key={command.manager}
                  text={command.text}
                  command
                  label={packageManagerLabel(command.manager)}
                  copyLabel={
                    command.manager === "npm"
                      ? t("updates.manual.copyNpmCommand")
                      : t("updates.manual.copyYarnCommand")
                  }
                />
              ))}
            </div>
          ) : (
            <ManualInstructionCopyFrame text={instructions} command={false} />
          )}
        </div>
      </details>
      <div className="upd-manual-finish">
        <span>{t("updates.manual.finish")}</span>
        <button
          type="button"
          className="upd-secondary-btn"
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {t("updates.action.check")}
        </button>
      </div>
      {releaseUrl !== undefined ? (
        <a className="upd-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">
          {t("updates.manual.releaseLink")}
          <ExternalIcon size={13} aria-hidden="true" />
        </a>
      ) : null}
    </section>
  );
}

// The installation folder stops in-app updates: say which of the two it is and what to do.
function PortableVolumePath({
  issue,
  busy,
  onCheck,
}: {
  readonly issue: PortableVolumeIssue;
  readonly busy: BusyAction;
  readonly onCheck: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-volume-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-volume-title">
          {t(`updates.portableVolume.${issue}.title`)}
        </strong>
        <span>{t(`updates.portableVolume.${issue}.body`)}</span>
      </div>
      <div className="upd-manual-finish">
        <span>{t(`updates.portableVolume.${issue}.action`)}</span>
        <button
          type="button"
          className="upd-secondary-btn"
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {t("updates.action.check")}
        </button>
      </div>
    </section>
  );
}

function PortableUpdateUnavailablePath({
  releaseUrl,
}: {
  readonly releaseUrl: string | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-unavailable-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-unavailable-title">
          {t("updates.status.portableUpdateUnavailable")}
        </strong>
        <span>{t("updates.portableUpdateUnavailable.body")}</span>
      </div>
      <p>{t("updates.portableUpdateUnavailable.guidance")}</p>
      <a
        className="upd-link"
        href={releaseUrl ?? KEIKO_RELEASES_PAGE_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("updates.portableUpdateUnavailable.releases")}
      </a>
    </section>
  );
}

function PortableArchiveRetiredPath(): ReactNode {
  const t = useTranslate();
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-retired-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-retired-title">
          {t("updates.status.portableUpdateUnavailable")}
        </strong>
        <span>{t("updates.portableArchiveRetired.body")}</span>
      </div>
      <p>{t("updates.portableArchiveRetired.guidance")}</p>
      <ManualInstructionCopyFrame
        text={NPM_INSTALL_COMMAND}
        command
        label={packageManagerLabel("npm")}
        copyLabel={t("updates.manual.copyNpmCommand")}
      />
    </section>
  );
}

function PortableSetupRequiredPath(): ReactNode {
  const t = useTranslate();
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-setup-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-setup-title">{t("updates.portableSetup.title")}</strong>
        <span>{t("updates.portableSetup.body")}</span>
      </div>
      <ul className="upd-manual-steps">
        <li>{t("updates.portableSetup.useLauncher")}</li>
        <li>{t("updates.portableSetup.keepUsing")}</li>
        <li>{t("updates.portableSetup.checkAgain")}</li>
      </ul>
    </section>
  );
}

function PortableExternallyManagedPath(): ReactNode {
  const t = useTranslate();
  return (
    <section
      className="upd-panel upd-manual"
      aria-labelledby="updates-portable-externally-managed-title"
    >
      <div className="upd-panel-head">
        <strong id="updates-portable-externally-managed-title">
          {t("updates.portableExternallyManaged.title")}
        </strong>
        <span>{t("updates.portableExternallyManaged.body")}</span>
      </div>
      <ul className="upd-manual-steps">
        <li>{t("updates.portableExternallyManaged.keepUsing")}</li>
        <li>{t("updates.portableExternallyManaged.admin")}</li>
        <li>{t("updates.portableExternallyManaged.checkAgain")}</li>
      </ul>
    </section>
  );
}

function PortablePolicyDisabledPath({
  busy,
  onCheck,
}: {
  readonly busy: BusyAction;
  readonly onCheck: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-policy-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-policy-title">{t("updates.portablePolicy.title")}</strong>
        <span>{t("updates.portablePolicy.body")}</span>
      </div>
      <ul className="upd-manual-steps">
        <li>{t("updates.portablePolicy.keepUsing")}</li>
        <li>{t("updates.portablePolicy.admin")}</li>
        <li>{t("updates.portablePolicy.checkAgain")}</li>
      </ul>
      <div className="upd-manual-finish">
        <span>{t("updates.portablePolicy.finish")}</span>
        <button
          type="button"
          className="upd-secondary-btn"
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {t("updates.action.check")}
        </button>
      </div>
    </section>
  );
}

function PortableManualPath({
  report,
  busy,
  onCheck,
}: {
  readonly report: UpdatePreflightReport;
  readonly busy: BusyAction;
  readonly onCheck: () => void;
}): ReactNode {
  const t = useTranslate();
  const integrityBlocked = isPortableIntegrityBlocked(report);
  const releaseUrl = integrityBlocked ? undefined : report.release?.url;
  return (
    <section className="upd-panel upd-manual" aria-labelledby="updates-portable-manual-title">
      <div className="upd-panel-head">
        <strong id="updates-portable-manual-title">
          {integrityBlocked
            ? t("updates.portableManual.integrityTitle")
            : t("updates.portableManual.title")}
        </strong>
        <span>
          {integrityBlocked
            ? t("updates.portableManual.integrityBody")
            : t("updates.portableManual.body")}
        </span>
      </div>
      <ul className="upd-manual-steps">
        {integrityBlocked ? (
          <>
            <li>{t("updates.portableManual.integrityKeepUsing")}</li>
            <li>{t("updates.portableManual.integrityRetry")}</li>
            <li>{t("updates.portableManual.integrityDoNotInstall")}</li>
            <li>{t("updates.portableManual.integrityDetails")}</li>
          </>
        ) : (
          <>
            <li>{t("updates.portableManual.retry")}</li>
            <li>{t("updates.portableManual.current")}</li>
            <li>{t("updates.portableManual.details")}</li>
            <li>{t("updates.portableManual.download")}</li>
          </>
        )}
      </ul>
      <div className="upd-manual-finish">
        <span>{t("updates.portableManual.finish")}</span>
        <button
          type="button"
          className="upd-secondary-btn"
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {t("updates.action.check")}
        </button>
      </div>
      {releaseUrl !== undefined ? (
        <a className="upd-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">
          {t("updates.portableManual.releaseLink")}
          <ExternalIcon size={13} aria-hidden="true" />
        </a>
      ) : null}
    </section>
  );
}

const PATCH_NOTE_TITLE_KEYS = new Map<string, WidgetMessageKey>([
  ["before you update", "updates.patchNotes.beforeUpdate"],
  ["security", "updates.patchNotes.security"],
  ["new", "updates.patchNotes.new"],
  ["improved", "updates.patchNotes.improved"],
  ["fixed", "updates.patchNotes.fixed"],
  ["known limits", "updates.patchNotes.knownLimits"],
]);

function PatchNoteFold({
  title,
  bullets,
}: {
  readonly title: string;
  readonly bullets: readonly string[];
}): ReactNode {
  const t = useTranslate();
  const id = useId();
  const [open, setOpen] = useState(false);
  const count = bullets.length;
  return (
    <div>
      <button
        type="button"
        className={styles.cmpNoteToggle}
        aria-controls={id}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.cmpNoteName}>{title}</span>{" "}
        <span className={styles.cmpNoteCount}>
          {count === 1
            ? t("updates.patchNotes.oneChange")
            : t("updates.patchNotes.changeCount", { count })}
        </span>
        <ChevronRightIcon size={12} aria-hidden="true" />
      </button>
      <ul lang="en" className={styles.cmpNoteItems} id={id} hidden={!open}>
        {bullets.map((entry) => (
          <li key={entry}>{entry}</li>
        ))}
      </ul>
    </div>
  );
}

function PatchNoteFolds({ report }: { readonly report: UpdatePreflightReport }): ReactNode {
  const t = useTranslate();
  const sections = report.patchNotes?.sections ?? report.release?.noteSections ?? [];
  const sectionEntries = new Set(
    sections.flatMap(({ bullets }) => bullets.map((entry) => entry.toLowerCase())),
  );
  const otherNotes =
    report.release?.notes.filter((entry) => !sectionEntries.has(entry.toLowerCase())) ?? [];
  return (
    <div className={styles.cmpNoteFolds}>
      {otherNotes.length > 0 ? (
        <PatchNoteFold title={t("updates.patchNotes.otherChanges")} bullets={otherNotes} />
      ) : null}
      {sections.map(({ title, bullets }) => {
        const key = PATCH_NOTE_TITLE_KEYS.get(title.toLowerCase());
        return (
          <PatchNoteFold
            key={bullets[0]}
            title={key === undefined ? title : t(key)}
            bullets={bullets}
          />
        );
      })}
    </div>
  );
}

function FullReleaseNotes({ report }: { readonly report: UpdatePreflightReport }): ReactNode {
  const t = useTranslate();
  const version = report.targetVersion;
  if (!isProductVersion(version)) return null;
  const publishedOverflow =
    report.release?.source === "github-release" && report.release.notesTruncated === true;
  const truncated = report.patchNotes?.truncated === true || publishedOverflow;
  const releaseHistory = truncated && !publishedOverflow;
  const url = releaseHistory
    ? KEIKO_RELEASES_PAGE_URL
    : `${KEIKO_RELEASES_PAGE_URL}/tag/v${encodeURIComponent(version)}`;
  return (
    <div className={styles.cmpNotesSource}>
      {truncated ? <p>{t("updates.patchNotes.previewLimited")}</p> : null}
      <a className="upd-link" href={url} target="_blank" rel="noopener noreferrer">
        {t(releaseHistory ? "updates.patchNotes.releaseHistory" : "updates.patchNotes.fullRelease")}
        <ExternalIcon size={13} aria-hidden="true" />
      </a>
    </div>
  );
}

function PatchNotesContent({ report }: { readonly report: UpdatePreflightReport }): ReactNode {
  const notes = report.patchNotes;
  const sections = notes?.sections ?? report.release?.noteSections ?? [];
  const bullets = notes?.bullets ?? report.release?.notes ?? [];
  return (
    <>
      {sections.length > 0 ? (
        <PatchNoteFolds key={report.release?.tag ?? report.targetVersion} report={report} />
      ) : (
        <>
          {notes?.summary !== undefined ? <p>{notes.summary}</p> : null}
          <ul>
            {bullets.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        </>
      )}
      {notes?.details.map((entry) => (
        <p key={entry}>{entry}</p>
      ))}
      <FullReleaseNotes report={report} />
    </>
  );
}

function PatchNotes({ report }: { readonly report: UpdatePreflightReport }): ReactNode {
  const t = useTranslate();
  const notes = report.patchNotes;
  if (notes === undefined && report.release === undefined) return null;
  return (
    <details className="upd-details">
      <summary>{t("updates.patchNotes.summary")}</summary>
      <div className="upd-details-body">
        <PatchNotesContent report={report} />
      </div>
    </details>
  );
}

function SessionLogPreview({ session }: { readonly session: UpdateSession }): ReactNode {
  const t = useTranslate();
  if (session.logs === undefined) return null;
  const output = [session.logs.stdoutPreview, session.logs.stderrPreview]
    .filter(Boolean)
    .join("\n");
  if (output.trim().length === 0) return null;
  return (
    <div className="upd-log-preview">
      <strong>{t("updates.details.installLog")}</strong>
      <pre className="upd-log">{output}</pre>
    </div>
  );
}

function TechnicalDetails({
  report,
  session,
  remediation,
}: {
  readonly report: UpdatePreflightReport;
  readonly session: UpdateSessionStatus;
  readonly remediation: UpdateRemediationStatusReport;
}): ReactNode {
  const t = useTranslate();
  const visibleSession = sessionForDisplay(session, report);
  const diagnostics = Array.from(
    new Set([
      ...report.blockers.map((b) => b.message),
      ...report.warnings,
      ...remediation.warnings,
    ]),
  );
  return (
    <details className="upd-details">
      <summary>{t("updates.details.summary")}</summary>
      <div className="upd-details-body">
        <dl className="upd-tech">
          <div>
            <dt>{t("updates.details.registry")}</dt>
            <dd>{report.registryStatus}</dd>
          </div>
          <div>
            <dt>{t("updates.details.releaseMetadata")}</dt>
            <dd>{report.releaseMetadataStatus}</dd>
          </div>
          <div>
            <dt>{t("updates.details.installMode")}</dt>
            <dd>{installModeDetailText(session, t)}</dd>
          </div>
          <div>
            <dt>{t("updates.details.remediation")}</dt>
            <dd>{remediation.overallStatus}</dd>
          </div>
        </dl>
        {visibleSession?.logs !== undefined ? <SessionLogPreview session={visibleSession} /> : null}
        {diagnostics.map((entry) => (
          <p key={entry} className="upd-diagnostic">
            {entry}
          </p>
        ))}
      </div>
    </details>
  );
}

function computePreviousManualTarget(
  manual: boolean,
  previousReady: Extract<LoadState, { status: "ready" }> | undefined,
): string | undefined {
  if (
    manual &&
    previousReady !== undefined &&
    isManualUpdatePath(previousReady.report, previousReady.session)
  ) {
    return previousReady.report.targetVersion;
  }
  return undefined;
}

function applyReleaseNotesState(
  report: UpdatePreflightReport,
  setReleaseNotesReport: (report: UpdatePreflightReport) => void,
): void {
  if (hasReleaseNotes(report) && report.targetVersion !== undefined) {
    setReleaseNotesReport(report);
  }
}

function applyManualInstallState(
  previousManualTarget: string | undefined,
  report: UpdatePreflightReport,
  setVerifiedManualTargetVersion: (value: string | undefined) => void,
  setManualInstructionsOpen: (open: boolean) => void,
): ManualInstallDisplayState {
  if (
    previousManualTarget !== undefined &&
    !report.updateAvailable &&
    report.currentVersion === previousManualTarget
  ) {
    setVerifiedManualTargetVersion(previousManualTarget);
    setManualInstructionsOpen(false);
    return "verified";
  }
  if (report.updateAvailable) {
    setVerifiedManualTargetVersion(undefined);
  }
  return "standard";
}

function portableInstallModeFeedback(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  t: I18nTranslate,
): string | undefined {
  if (isPortableExternallyManaged(report, session)) {
    return t("updates.check.portableExternallyManaged");
  }
  if (isPortableArchiveRetired(report)) return t("updates.check.portableArchiveRetired");
  if (isPortableUpdateUnavailable(report, session)) {
    return t("updates.check.portableUpdateUnavailable");
  }
  if (isPortableBootstrapSetupRequired(report, session)) {
    return t("updates.check.portableSetupRequired");
  }
  return undefined;
}

function updateSourceLabel(report: UpdatePreflightReport, t: I18nTranslate): string | undefined {
  if (report.releaseSource === "mirror") return t("sourceNotice.mirror");
  if (report.releaseSource === "github") return t("sourceNotice.github");
  if (report.registryHost !== undefined) return t("sourceNotice.npm");
  return undefined;
}

function checkFeedbackMessage(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  manualInstallState: ManualInstallDisplayState,
  t: I18nTranslate,
): string {
  if (report.packageSourceCause !== undefined) return t("updates.check.unavailable");
  if (manualInstallState === "verified") {
    return t("updates.check.manualInstalled", { version: report.currentVersion });
  }
  const volumeIssue = portableVolumeIssue(report);
  if (volumeIssue !== undefined) return t(`updates.check.portableVolume.${volumeIssue}`);
  const installModeFeedback = portableInstallModeFeedback(report, session, t);
  if (installModeFeedback !== undefined) return installModeFeedback;
  if (isPortableReleaseMetadataUnavailable(report)) {
    return t("updates.check.releaseUnavailable");
  }
  if (isUpdateCheckUnavailable(report)) return t("updates.check.unavailable");
  if (!report.updateAvailable) return t("updates.check.current");
  return availableCheckFeedback(report, session, t);
}

function availableCheckFeedback(
  report: UpdatePreflightReport,
  session: UpdateSessionStatus,
  t: I18nTranslate,
): string {
  if (packageUpdateIssue(report) !== undefined) return t("updates.check.packageIssue");
  if (isPortableManagedPolicyDisabled(session)) return t("updates.check.policyDisabled");
  if (isManualUpdatePath(report, session)) return t("updates.check.manualStillRequired");
  return t("updates.check.available");
}

/** Reading what an update changes loads the new version, which can take a while. */
function checkingMessage(report: UpdatePreflightReport | undefined, t: I18nTranslate): string {
  return report !== undefined && isReleaseImpactPending(report)
    ? t("updates.check.reading", { version: report.targetVersion ?? t("updates.versionUnknown") })
    : t("updates.check.checking");
}

async function loadRefreshProjection(
  api: UpdateWindowApi,
  source: "initial" | "manual" | "poll",
  report: UpdatePreflightReport,
  cached: RemediationProjection | undefined,
  refreshRequired: boolean,
): Promise<{
  readonly session: UpdateSessionStatus;
  readonly remediation: UpdateRemediationStatusReport;
}> {
  if (source !== "poll") {
    const [session, remediation] = await Promise.all([
      api.fetchSessionStatus(),
      loadRemediation(api, report),
    ]);
    return { session, remediation };
  }
  const session = await api.fetchSessionStatus();
  const pollKey = remediationProjectionKey(report, session);
  if (!refreshRequired && cached?.key === pollKey) {
    return { session, remediation: cached.report };
  }
  return { session, remediation: await loadRemediation(api, report) };
}

function startFeedback(
  source: "initial" | "manual",
  report: UpdatePreflightReport | undefined,
  t: I18nTranslate,
): string | undefined {
  return source === "manual" ? checkingMessage(report, t) : undefined;
}

/** After a restart Keiko opened a window of its own, and this one is no longer known to it. */
function stateAfterFailure(
  failure: { readonly restarting: boolean; readonly error: unknown },
  t: I18nTranslate,
): LoadState {
  return failure.restarting
    ? { status: "reopened" }
    : { status: "error", message: errorMessage(failure.error, t) };
}

function sessionShownIn(state: LoadState): UpdateSession | undefined {
  return state.status === "ready" ? sessionForDisplay(state.session, state.report) : undefined;
}

function manualInstallShown(
  report: UpdatePreflightReport,
  verifiedTarget: string | undefined,
): ManualInstallDisplayState {
  const verified =
    verifiedTarget !== undefined &&
    !report.updateAvailable &&
    report.currentVersion === verifiedTarget;
  return verified ? "verified" : "standard";
}

/** A review by hand belongs before the update; what Keiko can run itself belongs after it. */
function remediationShown(
  report: UpdatePreflightReport,
  session: UpdateSession | undefined,
  { overallStatus }: Extract<LoadState, { status: "ready" }>["remediation"],
): boolean {
  return overallStatus === "manual-review-required"
    ? report.updateAvailable && session === undefined
    : remediationRunnable(session);
}

export function UpdateWindow({ api = DEFAULT_API }: UpdateWindowProps): ReactNode {
  const t = useTranslate();
  const sessionRedemptions = useCodingAppSessionRedemptions();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [busy, setBusy] = useState<BusyAction>();
  const [checkFeedback, setCheckFeedback] = useState<string>();
  const [reconnecting, setReconnecting] = useState(false);
  const [pollFailures, setPollFailures] = useState(0);
  const [releaseNotesReport, setReleaseNotesReport] = useState<UpdatePreflightReport>();
  const [manualInstructionsOpen, setManualInstructionsOpen] = useState(false);
  const [verifiedManualTargetVersion, setVerifiedManualTargetVersion] = useState<string>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusedRef = useRef(false);
  const refreshGeneration = useRef(0);
  const readyStateRef = useRef<Extract<LoadState, { status: "ready" }> | undefined>(undefined);
  const remediationProjectionRef = useRef<RemediationProjection | undefined>(undefined);
  const remediationRefreshRequiredRef = useRef(true);
  const reviewStartedRef = useRef(false);
  const [restarting, setRestarting] = useState(false);
  const restartingRef = useRef(false);
  const [restartFailed, setRestartFailed] = useState(false);
  const restartStartedRef = useRef(0);
  const noteRestarting = useCallback((next: boolean): void => {
    restartingRef.current = next;
    restartStartedRef.current = Date.now();
    setRestarting(next);
  }, []);

  const refresh = useCallback(
    async (source: "initial" | "manual" | "poll"): Promise<void> => {
      const generation = (refreshGeneration.current += 1);
      const isCurrent = (): boolean => generation === refreshGeneration.current;
      const manual = source === "manual";
      setBusy(manual ? "checking" : undefined);
      // A poll only observes: what the last action said stays until the person acts again.
      if (!restartingRef.current && source !== "poll") {
        setCheckFeedback(startFeedback(source, readyStateRef.current?.report, t));
      }
      try {
        const previousManualTarget = computePreviousManualTarget(manual, readyStateRef.current);
        const report = manual ? await api.checkPreflight() : await api.fetchPreflight();
        if (!isCurrent()) return;
        const { session, remediation } = await loadRefreshProjection(
          api,
          source,
          report,
          remediationProjectionRef.current,
          remediationRefreshRequiredRef.current,
        );
        if (!isCurrent()) return;
        const remediationKey = remediationProjectionKey(report, session);
        remediationProjectionRef.current = { key: remediationKey, report: remediation };
        remediationRefreshRequiredRef.current = false;
        const nextReadyState: Extract<LoadState, { status: "ready" }> = {
          status: "ready",
          report,
          session,
          remediation,
        };
        readyStateRef.current = nextReadyState;
        setState(nextReadyState);
        setReconnecting(false);
        setPollFailures(0);
        applyReleaseNotesState(report, setReleaseNotesReport);
        const manualInstallState = applyManualInstallState(
          previousManualTarget,
          report,
          setVerifiedManualTargetVersion,
          setManualInstructionsOpen,
        );
        if (manual) {
          setCheckFeedback(checkFeedbackMessage(report, session, manualInstallState, t));
        }
      } catch (error) {
        if (!isCurrent()) return;
        if (
          source === "poll" &&
          readyStateRef.current !== undefined &&
          isTransientPollFailure(error)
        ) {
          // A BFF restart/relaunch disconnect is expected. Keep the last server-projected state
          // visible and schedule another bounded observation attempt rather than fabricating an
          // outcome or freezing the window on a stale error.
          remediationRefreshRequiredRef.current = true;
          reportClientDiagnostic("update-window: transient-poll-failed");
          setReconnecting(true);
          setPollFailures((failures) => failures + 1);
          return;
        }
        setCheckFeedback(undefined);
        setState(stateAfterFailure({ restarting: restartingRef.current, error }, t));
      } finally {
        if (isCurrent()) setBusy(undefined);
      }
    },
    [api, t],
  );

  useEffect(() => {
    void refresh("initial");
  }, [refresh, sessionRedemptions]);

  const visibleSession = sessionShownIn(state);
  useEffect(() => {
    if (state.status === "ready") readyStateRef.current = state;
  }, [state]);
  useEffect(() => {
    if (state.status !== "ready" || reviewStartedRef.current || visibleSession !== undefined)
      return;
    if (!isReleaseImpactPending(state.report) || isManualUpdatePath(state.report, state.session))
      return;
    // Opening this window asks what the update changes; that is read from the new version itself.
    reviewStartedRef.current = true;
    void refresh("manual");
  }, [refresh, state, visibleSession]);
  useEffect(() => {
    if (!restarting || state.status !== "ready") return;
    if (visibleSession?.phase !== "restart-required") {
      noteRestarting(false);
      setCheckFeedback(undefined);
    }
  }, [noteRestarting, restarting, state, visibleSession]);
  useEffect((): (() => void) | undefined => {
    if (!restarting) return undefined;
    const limit = reconnecting ? RESTART_SILENT_LIMIT_MS : RESTART_ANSWERING_LIMIT_MS;
    const timer = window.setTimeout(
      () => {
        reportClientDiagnostic("update-window: restart-timed-out");
        noteRestarting(false);
        setReconnecting(false);
        setRestartFailed(true);
        setCheckFeedback(
          t(reconnecting ? "updates.restart.noAnswer" : "updates.restart.notStarted"),
        );
      },
      Math.max(0, limit - (Date.now() - restartStartedRef.current)),
    );
    return (): void => window.clearTimeout(timer);
  }, [noteRestarting, reconnecting, restarting, t]);
  useEffect(() => {
    if (state.status !== "ready" || !(restarting || isSessionInProgress(visibleSession)))
      return undefined;
    const delay = POLL_DELAYS_MS[Math.min(pollFailures, POLL_DELAYS_MS.length - 1)];
    const timer = window.setTimeout(() => {
      void refresh("poll");
    }, delay);
    return () => window.clearTimeout(timer);
  }, [pollFailures, refresh, restarting, state, visibleSession]);

  useEffect(() => {
    if (state.status === "loading" || focusedRef.current) return;
    focusedRef.current = true;
    titleRef.current?.focus();
  }, [state.status]);

  const reportTargetVersion = state.status === "ready" ? state.report.targetVersion : undefined;
  const actionTargetVersion = visibleSession?.targetVersion ?? reportTargetVersion;
  const releaseImpact = useMemo(
    () => (state.status === "ready" ? impactInput(state.report) : undefined),
    [state],
  );

  const runAndRefresh = useCallback(
    async (nextBusy: BusyAction, action: () => Promise<unknown>): Promise<void> => {
      setBusy(nextBusy);
      try {
        await action();
        await refresh("initial");
      } catch (error) {
        setState({ status: "error", message: errorMessage(error, t) });
      } finally {
        setBusy(undefined);
      }
    },
    [refresh, t],
  );

  const restartKeiko = useCallback(async (): Promise<void> => {
    setBusy("restart");
    setRestartFailed(false);
    try {
      await api.restart();
      noteRestarting(true);
      setCheckFeedback(t("updates.restart.running"));
    } catch (error) {
      reportClientDiagnostic("update-window: restart-refused");
      const code = error instanceof ApiError ? error.code : undefined;
      if (code === "UPDATE_RESTART_NOT_PENDING") {
        // The update ended meanwhile, in another window or a terminal: show what is true now.
        await refresh("initial");
        return;
      }
      setRestartFailed(code !== "UPDATE_RESTART_OTHER_RUNNING");
      setCheckFeedback(t(restartRefusalText(code)));
    } finally {
      setBusy(undefined);
    }
  }, [api, noteRestarting, refresh, t]);

  const startAndRefresh = useCallback(
    async (claim: UpdateSessionClaimRequest): Promise<void> => {
      setBusy("starting");
      // What the last check said ("a newer update is available") no longer fits the install.
      setCheckFeedback(undefined);
      try {
        const accepted = await api.startSession(claim);
        const current = readyStateRef.current;
        if (current === undefined) {
          await refresh("initial");
          return;
        }
        const acceptedState: Extract<LoadState, { status: "ready" }> = {
          ...current,
          session: { ...current.session, activeSession: accepted },
        };
        readyStateRef.current = acceptedState;
        setState(acceptedState);
        setReconnecting(false);
        setPollFailures(0);
        await refresh("poll");
      } catch (error) {
        // The source went away since the last check: a fresh check shows its own calm notice.
        if (error instanceof ApiError && error.code === "UPDATE_SOURCE_UNAVAILABLE") {
          reportClientDiagnostic("update-window: start-source-unavailable");
          await refresh("manual");
          return;
        }
        setState({ status: "error", message: errorMessage(error, t) });
      } finally {
        setBusy(undefined);
      }
    },
    [api, refresh, t],
  );

  if (state.status === "loading") {
    return <output className="upd-loading">{t("updates.loading")}</output>;
  }

  if (state.status === "reopened") {
    return (
      <section className="upd" aria-labelledby="updates-window-title">
        <h2 id="updates-window-title" ref={titleRef} tabIndex={-1} className="upd-title">
          {t("updates.restart.reopenedTitle")}
        </h2>
        <output className="upd-panel" style={{ display: "block" }}>
          {t("updates.restart.reopenedBody")}
        </output>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section className="upd" aria-labelledby="updates-window-title">
        <h2 id="updates-window-title" ref={titleRef} tabIndex={-1} className="upd-title">
          {t("updates.error.title")}
        </h2>
        <div className="upd-panel upd-error" role="alert">
          {state.message}
        </div>
        <button type="button" className="upd-secondary-btn" onClick={() => void refresh("manual")}>
          {t("updates.action.check")}
        </button>
      </section>
    );
  }

  const { report, session, remediation } = state;
  const manualInstallState = manualInstallShown(report, verifiedManualTargetVersion);
  const patchNotesReport = patchNotesReportFor(report, visibleSession, releaseNotesReport);
  const outcomePatchNotesVisible =
    visibleSession?.phase === "succeeded" && hasReleaseNotes(patchNotesReport);
  const shouldShowRemediation = remediationShown(report, visibleSession, remediation);
  return (
    <section className={classNames("upd", styles.cmpReady)} aria-labelledby="updates-window-title">
      <SummaryCard
        report={report}
        session={session}
        remediation={remediation}
        manualInstallState={manualInstallState}
        titleRef={titleRef}
      />
      {report.packageSourceCause !== undefined && visibleSession === undefined ? (
        // The source refused or could not be reached: the notice replaces the generic next step.
        <PackageSourceNotice
          source={updateSourceLabel(report, t)}
          cause={report.packageSourceCause}
          status={report.packageSourceHttpStatus}
          loginFile=".npmrc (npm)"
          busy={busy !== undefined}
          onRetry={(): void => void refresh("manual")}
        />
      ) : (
        <div className="upd-primary">
          <div>
            <strong>{t("updates.primary.title")}</strong>
            <span>{primaryActionText(report, session, remediation, t, manualInstallState)}</span>
          </div>
          <PrimaryActions
            report={report}
            session={session}
            remediation={remediation}
            busy={restarting ? "restart" : busy}
            onCheck={() => void refresh("manual")}
            onStart={() => {
              const claim = candidateRequest(report);
              if (claim !== undefined) {
                void startAndRefresh(claim);
              }
            }}
            onCancel={() => void runAndRefresh("cancelling", api.cancelSession)}
            onRestart={() => void restartKeiko()}
            onVerifyRestart={() => {
              if (actionTargetVersion !== undefined) {
                void runAndRefresh("restart", () =>
                  api.verifyRestart({ targetVersion: actionTargetVersion }),
                );
              }
            }}
            canVerifyRestart={actionTargetVersion !== undefined}
          />
        </div>
      )}
      <RestartVerificationFeedback session={visibleSession} />
      {checkFeedback !== undefined ? (
        <div className="upd-check-feedback" role="status" aria-live="polite">
          {checkFeedback}
        </div>
      ) : null}
      {reconnecting && !restarting ? (
        <div className="upd-check-feedback" role="status" aria-live="polite">
          {t("updates.reconnecting")}
        </div>
      ) : null}
      <ProgressPanel session={visibleSession} />
      <SessionOutcomePanel
        session={visibleSession}
        patchNotesReport={patchNotesReport}
        restartFailed={restartFailed}
      />
      <ManualPath
        report={report}
        session={session}
        busy={busy}
        instructionsOpen={manualInstructionsOpen}
        onInstructionsOpenChange={setManualInstructionsOpen}
        onCheck={() => void refresh("manual")}
      />
      <ImpactPanel report={report} session={session} remediation={remediation} />
      {shouldShowRemediation ? (
        <RemediationPanel
          report={report}
          remediation={remediation}
          busy={busy}
          onAction={(action, decision) => {
            if (actionTargetVersion === undefined) return;
            void runAndRefresh("remediation", () =>
              api.runRemediationAction({
                actionId: action.actionId,
                targetVersion: actionTargetVersion,
                impact: releaseImpact,
                decision,
              }),
            );
          }}
        />
      ) : (
        <PlannedRemediationPanel remediation={remediation} />
      )}
      {outcomePatchNotesVisible ? null : <PatchNotes report={patchNotesReport} />}
      <TechnicalDetails report={report} session={session} remediation={remediation} />
    </section>
  );
}
