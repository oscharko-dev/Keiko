"use client";

// The calm notice for a package source that refused or could not be reached (#4931): one place maps
// a cause to its level, glyph and words, so no window invents its own message
// (design-system/messages.html).

import type { ReactNode } from "react";
import type { PackageSourceCause } from "@oscharko-dev/keiko-contracts";

import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";

import { Icons } from "../../Icons";
import { InlineMessage } from "./InlineMessage";
import styles from "./PackageSourceNotice.module.css";

const ChevronIcon = Icons.chevron;

// A setup step is a calm hint; everything that waits on a person is a warning.
const HINT_CAUSES: ReadonlySet<PackageSourceCause> = new Set(["login-missing", "login-unusable"]);

export interface PackageSourceNoticeProps {
  readonly source?: string | undefined;
  readonly cause: PackageSourceCause;
  /** The HTTP status, when the source answered. */
  readonly status?: number | undefined;
  readonly onRetry?: (() => void) | undefined;
  /** A retry is running: the button stays in place so focus is not lost. */
  readonly busy?: boolean | undefined;
  /** The file the sign-in is read from, for the folded details. */
  readonly loginFile?: string | undefined;
}

// Folded for the IT department: codes and file names only, never an address or a secret.
function Details({
  cause,
  status,
  loginFile,
}: Readonly<Pick<PackageSourceNoticeProps, "cause" | "status" | "loginFile">>): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <details className={styles.cmpDetails}>
      <summary className={styles.cmpSummary}>
        <span className={styles.cmpChevron}>
          <ChevronIcon size={14} />
        </span>
        {t("sourceNotice.details")}
      </summary>
      <dl className={styles.cmpList}>
        <dt>{t("sourceNotice.cause")}</dt>
        <dd>{cause}</dd>
        {loginFile === undefined || !cause.startsWith("login-") ? null : (
          <>
            <dt>{t("sourceNotice.file")}</dt>
            <dd>{loginFile}</dd>
          </>
        )}
        {status === undefined ? null : (
          <>
            <dt>{t("sourceNotice.status")}</dt>
            <dd>HTTP {status}</dd>
          </>
        )}
      </dl>
    </details>
  );
}

export function PackageSourceNotice({
  cause,
  source,
  status,
  onRetry,
  busy = false,
  loginFile,
}: Readonly<PackageSourceNoticeProps>): ReactNode {
  const t = useOptionalWidgetTranslate();
  const hint = HINT_CAUSES.has(cause);
  const Glyph = hint ? Icons.plug : Icons.alert;
  const message =
    cause === "unreachable" && status !== undefined && status >= 500 ? "offline" : cause;
  return (
    <InlineMessage
      role="status"
      tone={hint ? "hint" : "warn"}
      icon={<Glyph size={26} />}
      title={[source, t(`sourceNotice.${message}.title`)].filter(Boolean).join(" · ")}
      body={[t(`sourceNotice.${message}.text`), t("sourceNotice.safe")].join(" ")}
      actions={
        onRetry === undefined ? undefined : (
          <button
            type="button"
            className={styles.cmpRetry}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) onRetry();
            }}
          >
            {t("sourceNotice.retry")}
          </button>
        )
      }
    >
      <Details cause={cause} status={status} loginFile={loginFile} />
    </InlineMessage>
  );
}
