"use client";

// The shell's failure notices: the diagnostic readiness notice and the global failure's report
// action. Both speak only once something failed, so AppShell loads them, with their Support report
// code, after the first page (Issue #1207 initial-page budget).
import type { ReactNode } from "react";
import { DiagnosticReadinessNotice } from "./DiagnosticReadinessNotice";
import { GlobalSupportReportAction } from "./SupportReportButton";

export function ShellFailureNotices({
  health,
}: Parameters<typeof DiagnosticReadinessNotice>[0]): ReactNode {
  return (
    <>
      <DiagnosticReadinessNotice health={health} />
      <GlobalSupportReportAction />
    </>
  );
}
