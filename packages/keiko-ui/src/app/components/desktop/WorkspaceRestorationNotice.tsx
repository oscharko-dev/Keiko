"use client";

import type { ReactNode } from "react";
import dynamic from "next/dynamic";
import { I18nProvider, useTranslate } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { ConnectionNoticeUnavailable } from "./ConnectionNoticeUnavailable";
import styles from "./AppShellBoundary.module.css";

// The connection notice and its optional catalog load only for a browser without a session, so
// a paired start never fetches them (optional widget locale ownership).
const BrowserApprovalNotice = dynamic(
  () =>
    import("./browser/BrowserApprovalNotice")
      .then((module) => module.BrowserApprovalNotice)
      .catch((error: unknown) => {
        reportClientDiagnostic("Browser connection notice could not be loaded.", {
          kind: "other",
          errorKind: "unavailable",
          errorEvidence: clientErrorEvidence(error),
        });
        return ConnectionNoticeUnavailable;
      }),
  { ssr: false, loading: () => <RestorationStatus /> },
);

// The localized loading status, announced while the connection notice loads and while its first
// connection check is pending, so an unpaired start is never an empty, silent panel (#4673).
function RestorationStatus(): ReactNode {
  const t = useTranslate();
  return <p role="status">{t("common.loading")}</p>;
}

/**
 * What the workspace boundary shows while its workspace is not ready: the bounded read in progress,
 * a failed read with its retry, or the connection notice for a browser without a session.
 */
export function WorkspaceRestorationNotice({
  kind,
  retry,
}: {
  readonly kind: "loading" | "failed" | "unpaired";
  readonly retry: () => void;
}): ReactNode {
  return (
    <I18nProvider>
      {kind === "unpaired" ? (
        <div className={styles.surface}>
          <div className={styles.panel}>
            <BrowserApprovalNotice onConnected={retry} pending={<RestorationStatus />} />
          </div>
        </div>
      ) : (
        <WorkspaceRestorationStatus failed={kind === "failed"} retry={retry} />
      )}
    </I18nProvider>
  );
}

function WorkspaceRestorationStatus({
  failed,
  retry,
}: {
  readonly failed: boolean;
  readonly retry: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.surface}>
      <div className={styles.panel} role={failed ? "alert" : "status"}>
        <p>{t(failed ? "workspace.restore.failed" : "common.loading")}</p>
        {failed ? (
          <button className={styles.action} type="button" onClick={retry}>
            {t("common.retry")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
