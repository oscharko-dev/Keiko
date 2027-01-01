"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { fetchStartupUpdatePreflight } from "@/lib/api";
import { useTranslate } from "@/lib/i18n";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import type { UpdateStartupNoticeContentProps } from "./UpdateStartupNoticeContent";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { UpdatePreflightReport } from "@/lib/types";
import { hasStartupUpdateSignal, startupUpdateNoticeKind } from "./update-copy";
import noticeStyles from "./UpdateStartupNotice.module.css";
import { Icons } from "../Icons";

const InfoIcon = Icons.info;
const WarningIcon = Icons.warning;

const NoticeContent = dynamic(
  () =>
    import("./UpdateStartupNoticeContent")
      .then((module) => module.UpdateStartupNoticeContent)
      .catch((error: unknown) => {
        reportClientDiagnostic("update-startup-notice: presentation-load-failed", {
          kind: "other",
          errorKind: "unavailable",
          correlationId: newClientCorrelationId(),
          errorEvidence: clientErrorEvidence(error),
        });
        return NoticeLoadFailure;
      }),
  { ssr: false, loading: () => null },
);

function NoticeLoadFailure({
  report,
  dismiss,
  openUpdates,
}: UpdateStartupNoticeContentProps): ReactNode {
  const t = useTranslate();
  return (
    <output
      className={`update-notice ${noticeStyles.cmpNotice}`}
      data-severity={report.severity === "critical" ? "critical" : "normal"}
      aria-label={t("window.type.updates.title")}
    >
      <span
        className={`update-notice-icon ${noticeStyles.cmpNoticeIcon} ${noticeStyles.cmpNoticeText}`}
        aria-hidden="true"
      >
        {report.severity === "critical" ? <WarningIcon size={17} /> : <InfoIcon size={17} />}
      </span>
      <span className={`update-notice-body ${noticeStyles.cmpNoticeBody}`}>
        <span className={noticeStyles.cmpNoticeText}>{t("updates.notice.loadFailed")}</span>
      </span>
      <span className={`update-notice-actions ${noticeStyles.cmpNoticeActions}`}>
        <button
          type="button"
          className={`update-notice-primary ${noticeStyles.cmpNoticeAction}`}
          onClick={() => {
            dismiss(report);
            openUpdates();
          }}
        >
          {t("window.type.updates.title")}
        </button>
        <button
          type="button"
          className={`update-notice-dismiss ${noticeStyles.cmpNoticeAction}`}
          onClick={() => {
            dismiss(report);
          }}
        >
          {t("common.dismissError")}
        </button>
      </span>
    </output>
  );
}

interface UpdateStartupNoticeProps {
  readonly ready: boolean;
  readonly openUpdates: () => void;
  readonly fetchReport?: () => Promise<UpdatePreflightReport>;
}

const REPORT_INTERVAL_MS = 60 * 60_000;

const DISMISSED_NOTICE_KEY_PREFIX = "keiko.updateStartupNotice.dismissed.";

function dismissalFingerprint(report: UpdatePreflightReport): string {
  return [
    report.currentVersion,
    report.targetVersion ?? "no-target",
    report.status,
    report.severity,
    report.manualUpdateRequired ? "manual" : "automatic",
    report.userActionRequired ? "action" : "no-action",
    report.portableAsset?.status ?? "no-portable-asset",
    report.blockers
      .map((blocker) => blocker.code)
      .slice()
      .sort((left, right) => left.localeCompare(right))
      .join(","),
  ].join("|");
}

function dismissalStorageKey(report: UpdatePreflightReport): string {
  return `${DISMISSED_NOTICE_KEY_PREFIX}${dismissalFingerprint(report)}`;
}

type NoticePresentation = "shown" | "dismissed" | "suppressed";

function dismissalKey(report: UpdatePreflightReport): string {
  return report.updateAvailable && report.targetVersion !== undefined
    ? DISMISSED_NOTICE_KEY_PREFIX + report.currentVersion + "|" + report.targetVersion
    : dismissalStorageKey(report);
}

function noticeFingerprint(
  report: UpdatePreflightReport,
  presentation: NoticePresentation,
): string {
  return [presentation, dismissalFingerprint(report)].join("|");
}

function noticePresentation(
  report: UpdatePreflightReport,
  dismissed: string | undefined,
): "shown" | "suppressed" | "dismissed" {
  if (!hasStartupUpdateSignal(report)) return "suppressed";
  return dismissed === dismissalKey(report) || isDismissed(report) ? "dismissed" : "shown";
}

function isDismissed(report: UpdatePreflightReport): boolean {
  try {
    return (
      window.localStorage.getItem(dismissalKey(report)) === "1" ||
      window.localStorage.getItem(dismissalStorageKey(report)) === "1"
    );
  } catch {
    return false;
  }
}

function persistDismissal(report: UpdatePreflightReport): void {
  try {
    window.localStorage.setItem(dismissalKey(report), "1");
  } catch {
    // Dismissal persistence is a convenience only; keep the update path usable if storage is blocked.
  }
}

function reportNoticePresentation(
  report: UpdatePreflightReport,
  presentation: NoticePresentation,
): void {
  reportClientDiagnostic("Keiko startup update notice classified.", {
    correlationId: newClientCorrelationId(),
    updateNotice: {
      blockerCount: report.blockers.length,
      noticeKind: startupUpdateNoticeKind(report),
      presentation,
      updateAvailable: report.updateAvailable,
    },
  });
}

function watchReports(
  fetchReport: () => Promise<UpdatePreflightReport>,
  present: (report: UpdatePreflightReport) => void,
): () => void {
  let cancelled = false;
  let reading = false;
  const refresh = async (): Promise<void> => {
    if (cancelled || reading) return;
    reading = true;
    try {
      const next = await fetchReport();
      if (cancelled) return;
      present(next);
    } catch {
      if (!cancelled) reportClientDiagnostic("update-startup-notice: preflight-fetch-failed");
    } finally {
      reading = false;
    }
  };
  const resume = (): void => {
    if (!document.hidden) void refresh();
  };
  void refresh();
  const timer = window.setInterval(() => void refresh(), REPORT_INTERVAL_MS);
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);
  return (): void => {
    cancelled = true;
    window.clearInterval(timer);
    window.removeEventListener("focus", resume);
    document.removeEventListener("visibilitychange", resume);
  };
}

function useNoticeState(
  ready: boolean,
  fetchReport: () => Promise<UpdatePreflightReport>,
): {
  readonly report: UpdatePreflightReport | undefined;
  readonly dismiss: (report: UpdatePreflightReport) => void;
} {
  const [report, setReport] = useState<UpdatePreflightReport>();
  const dismissed = useRef<string | undefined>(undefined);
  const previous = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!ready) return;
    return watchReports(fetchReport, (next) => {
      const presentation = noticePresentation(next, dismissed.current);
      const fingerprint = noticeFingerprint(next, presentation);
      if (previous.current === fingerprint) return;
      previous.current = fingerprint;
      reportNoticePresentation(next, presentation);
      setReport(presentation === "shown" ? next : undefined);
    });
  }, [fetchReport, ready]);

  return {
    report,
    dismiss: (current): void => {
      reportNoticePresentation(current, "dismissed");
      dismissed.current = dismissalKey(current);
      previous.current = noticeFingerprint(current, "dismissed");
      persistDismissal(current);
      setReport(undefined);
    },
  };
}

/** Optional catalogs load only after preflight admits a visible notice. */
export function UpdateStartupNotice({
  ready,
  openUpdates,
  fetchReport = fetchStartupUpdatePreflight,
}: UpdateStartupNoticeProps): ReactNode {
  const { report, dismiss } = useNoticeState(ready, fetchReport);
  if (report === undefined) return null;
  return <NoticeContent report={report} dismiss={dismiss} openUpdates={openUpdates} />;
}
