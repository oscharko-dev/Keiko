"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslate } from "@/lib/i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useConnectorWindows } from "./connector-windows-context";
import { translateErrorText, type ErrorTextKey } from "./format-error-i18n";
import { Icons } from "./Icons";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

interface JiraPodWaitText {
  readonly title: ErrorTextKey;
  readonly line: ErrorTextKey;
  /** The next step is in the Knowledge Pods window; otherwise it is in the chat's own menu. */
  readonly inPods: boolean;
}

// Level: "Waiting on you, or blocked until you act" → Warning (design-system/messages.html#mapping).
// A connection only the person can repair is that state: no failure title, no code, no report.
const WAITS: Readonly<Record<string, JiraPodWaitText>> = {
  JIRA_SIGN_IN_CHECK: {
    title: "chat.error.jiraSignInCheck.title",
    line: "chat.error.jiraSignInCheck.message",
    inPods: true,
  },
  JIRA_AUTHENTICATION_FAILED: {
    title: "chat.error.jiraAuthentication.waitTitle",
    line: "chat.error.jiraAuthentication.remediation",
    inPods: true,
  },
  JIRA_POD_VERIFICATION_REQUIRED: {
    title: "chat.error.jiraPodVerification.title",
    line: "chat.error.jiraPodVerification.remediation",
    inPods: true,
  },
  JIRA_POD_CONNECTION_CHANGED: {
    title: "chat.error.jiraPodConnectionChanged.title",
    line: "chat.error.jiraPodConnectionChanged.remediation",
    inPods: false,
  },
  JIRA_POD_UNAVAILABLE: {
    title: "chat.error.jiraPodUnavailable.title",
    line: "chat.error.jiraPodUnavailable.remediation",
    inPods: false,
  },
};

export function isJiraPodWait(code: string | undefined): code is string {
  return code !== undefined && Object.hasOwn(WAITS, code);
}

interface JiraPodWaitProps {
  readonly code: string;
  readonly id?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly dismissible?: boolean | undefined;
}

function WaitActions({
  inPods,
  dismiss,
}: {
  readonly inPods: boolean;
  readonly dismiss: (() => void) | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const common = useTranslate();
  const windows = useConnectorWindows();
  return (
    <>
      {inPods && windows !== undefined ? (
        <Button size="sm" variant="primary" onClick={() => windows.managePods(true)}>
          {t("jiraWait.openPods")}
        </Button>
      ) : null}
      {dismiss === undefined ? null : (
        <Button size="sm" variant="ghost" onClick={dismiss}>
          {common("common.dismiss")}
        </Button>
      )}
    </>
  );
}

/** Both tool transcripts lead to the same connection check, including on restore. */
export function JiraSignInCheck(): ReactNode {
  return <JiraPodWait code="JIRA_SIGN_IN_CHECK" dismissible={false} />;
}

export function JiraPodWait({
  code,
  id,
  onDismiss,
  dismissible = true,
}: JiraPodWaitProps): ReactNode {
  const locale = useLocale();
  const [dismissed, setDismissed] = useState(false);
  const wait = WAITS[code];
  if (wait === undefined || dismissed) return null;
  const Alert = Icons.alert;
  const dismiss = dismissible
    ? (): void => {
        setDismissed(true);
        onDismiss?.();
      }
    : undefined;
  return (
    <InlineMessage
      {...(id === undefined ? {} : { id })}
      role="status"
      compact
      tone="warn"
      icon={<Alert size={18} />}
      title={translateErrorText(locale, wait.title)}
      body={translateErrorText(locale, wait.line)}
      actions={<WaitActions inPods={wait.inPods} dismiss={dismiss} />}
    />
  );
}
