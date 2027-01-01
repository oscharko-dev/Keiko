"use client";

import { useEffect, useState, type ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n";
import { clientOnlyComponent } from "@/lib/client-only-component";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { PairedBrowserBoundary } from "./PairedBrowserBoundary";
import { AppBootPlaceholder } from "./AppBootPlaceholder";
import { PlainSetup } from "./MissingPartFallback";
import { WINDOW_STAGE_STALL_MS } from "./hooks/useWindowStageEvidence";

function reportDesktopLoadFailure(error: unknown, errorKind: "timeout" | "unavailable"): void {
  reportClientDiagnostic("Desktop module could not be loaded.", {
    kind: "other",
    errorKind,
    correlationId: newClientCorrelationId(),
    errorEvidence: clientErrorEvidence(error),
  });
}

// Ownership has already disarmed the inline boot watchdog. If a browser loses the request
// without rejecting it, offer the existing reload action and still accept a late success.
function DesktopStartup(): ReactNode {
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      reportDesktopLoadFailure(new Error("Desktop module stalled."), "timeout");
      setStalled(true);
    }, WINDOW_STAGE_STALL_MS);
    return (): void => clearTimeout(timer);
  }, []);
  return stalled ? (
    <I18nProvider>
      <PlainSetup pending />
    </I18nProvider>
  ) : (
    <AppBootPlaceholder />
  );
}

function DesktopUnavailable(): ReactNode {
  return (
    <I18nProvider>
      <PlainSetup />
    </I18nProvider>
  );
}

// Pairing and workspace restoration can finish on a notice alone. Only an owned workspace
// mounts this loader. Keep its recovery in the entry so a failed update needs no other chunk.
const AppShell = clientOnlyComponent(
  () =>
    import("./AppShell")
      .then((module) => module.AppShell)
      .catch((error: unknown) => {
        reportDesktopLoadFailure(error, "unavailable");
        return DesktopUnavailable;
      }),
  { loading: DesktopStartup },
);

export function KeikoDesktop(): ReactNode {
  return (
    <PairedBrowserBoundary>
      <AppShell />
    </PairedBrowserBoundary>
  );
}
