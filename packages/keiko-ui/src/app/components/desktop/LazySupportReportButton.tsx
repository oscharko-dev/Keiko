"use client";

// The Support report button of the first-load failure surfaces (the shell boundary and a window
// chunk fallback). Those render only after something failed, so the button's report code loads
// then instead of with the first page (Issue #1207 initial-page budget). While it loads, the same
// button stands in its place (busy), so the surface does not shift. A button that cannot load is
// recorded, says so, and offers to load it again; it never throws into the boundary that is
// showing the failure.
import { Component, lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import type { SupportReportButtonProps } from "./SupportReportButton";
import styles from "./SupportReportButton.module.css";

function loadSupportReportButton(): ComponentType<SupportReportButtonProps> {
  return lazy(async () => ({
    default: (await import("./SupportReportButton")).SupportReportButton,
  }));
}

function SupportReportPlaceholder({
  failed,
  onRetry,
}: {
  readonly failed: boolean;
  readonly onRetry?: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <span className={styles.cmpControl}>
      <button
        type="button"
        className={styles.cmpAction}
        aria-disabled={!failed}
        aria-busy={!failed}
        onClick={failed ? onRetry : undefined}
      >
        {t("supportReport.create")}
      </button>
      {failed ? (
        <output className={styles.cmpFeedback} aria-live="polite" aria-atomic="true">
          {t("supportReport.failed")}
        </output>
      ) : null}
    </span>
  );
}

interface LoadBoundaryProps {
  readonly children: ReactNode;
  readonly onRetry: () => void;
}

interface LoadBoundaryState {
  readonly failed: boolean;
}

class SupportReportLoadBoundary extends Component<LoadBoundaryProps, LoadBoundaryState> {
  public override state: LoadBoundaryState = { failed: false };

  public static getDerivedStateFromError(): LoadBoundaryState {
    return { failed: true };
  }

  public override componentDidCatch(error: unknown): void {
    reportClientDiagnostic("Support report action could not load.", {
      kind: "other",
      errorKind: "unavailable",
      errorEvidence: clientErrorEvidence(error),
    });
  }

  public override render(): ReactNode {
    return this.state.failed ? (
      <SupportReportPlaceholder failed onRetry={this.props.onRetry} />
    ) : (
      this.props.children
    );
  }
}

export function LazySupportReportButton(props: SupportReportButtonProps): ReactNode {
  // A failed lazy import stays failed, so another attempt loads through a fresh one.
  const [load, setLoad] = useState(() => ({
    attempt: 0,
    Loaded: loadSupportReportButton(),
  }));
  const LoadedSupportReportButton = load.Loaded;
  return (
    <SupportReportLoadBoundary
      key={load.attempt}
      onRetry={() => {
        setLoad((current) => ({ attempt: current.attempt + 1, Loaded: loadSupportReportButton() }));
      }}
    >
      <Suspense fallback={<SupportReportPlaceholder failed={false} />}>
        <LoadedSupportReportButton {...props} />
      </Suspense>
    </SupportReportLoadBoundary>
  );
}
