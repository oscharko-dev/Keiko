"use client";

import type { ReactNode } from "react";
import { I18nProvider, useTranslate } from "@/lib/i18n";
import styles from "./AppShellBoundary.module.css";

// A chunk that failed to load stays failed for this page, so recovery reloads the page and fetches
// it again; the surface is never left empty.
export function ConnectionNoticeUnavailable(): ReactNode {
  const t = useTranslate();
  return (
    <div role="alert">
      <p>{t("workspace.restore.failed")}</p>
      <button
        className={styles.action}
        type="button"
        onClick={() => {
          window.location.reload();
        }}
      >
        {t("common.retry")}
      </button>
    </div>
  );
}

/** The same recovery as a whole surface, for a boundary whose own chunk failed to load. */
export function SurfaceUnavailable(): ReactNode {
  return (
    <I18nProvider>
      <div className={styles.surface}>
        <div className={styles.panel}>
          <ConnectionNoticeUnavailable />
        </div>
      </div>
    </I18nProvider>
  );
}
