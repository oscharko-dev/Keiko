"use client";

// The shell's failure notices: data Keiko could not read, the diagnostic readiness notice and the
// global failure's report action. They speak only once something failed, so AppShell loads them, with their Support report
// code, after the first page (Issue #1207 initial-page budget). Once here, they load the rest of that
// code too: a report must still be possible after the page has lost Keiko (LAB-0435).
import { useEffect, type ReactNode } from "react";
import { DamagedDataNotice } from "./DamagedDataNotice";
import { DiagnosticReadinessNotice } from "./DiagnosticReadinessNotice";
import { RegistryLoginNotice } from "./RegistryLoginNotice";
import { MissingPartNotice } from "./MissingPartNotice";
import { GlobalSupportReportAction, preloadSupportReport } from "./SupportReportButton";

export function ShellFailureNotices({
  health,
}: Parameters<typeof DiagnosticReadinessNotice>[0]): ReactNode {
  // Again whenever Keiko's reachability changes: the bounded retries of a failed load may be over.
  useEffect(() => {
    preloadSupportReport();
  }, [health.state]);
  return (
    <>
      <DamagedDataNotice />
      {health.state === "loaded" && <RegistryLoginNotice />}
      <MissingPartNotice />
      <DiagnosticReadinessNotice health={health} />
      <GlobalSupportReportAction />
    </>
  );
}
