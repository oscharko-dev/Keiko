"use client";

import { useState, type ReactNode } from "react";
import { appSessionChangedAt } from "@/lib/app-session-state";
import {
  requestBrowserConnect,
  useBrowserConnectState,
  type BrowserConnectState,
} from "@/lib/browser-connect-request";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { useTranslate } from "@/lib/i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "./Icons";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

function actionLabel(
  connection: BrowserConnectState,
): "browserApproval.working" | "browserApproval.retry" | "browserApproval.open" {
  if (connection === "connecting") return "browserApproval.working";
  return connection === "failed" ? "browserApproval.retry" : "browserApproval.open";
}

function ConnectAction({ connection }: { readonly connection: BrowserConnectState }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <Button
      size="sm"
      variant="primary"
      disabled={connection === "connecting"}
      onClick={requestBrowserConnect}
    >
      {t(actionLabel(connection))}
    </Button>
  );
}

/** True once this window received or confirmed a session after the notice appeared. */
function useSessionReturned(): boolean {
  const [shownAt] = useState(() => performance.now());
  // Renders again on every session change.
  useCodingAppSessionRedemptions();
  return appSessionChangedAt() > shownAt;
}

/**
 * A window that waits for a connected browser. Level: "Waiting on you, or blocked until you act" →
 * Warning (design-system/messages.html#mapping), so a neutral card with the amber triangle and the
 * action that ends the wait. It is no failure: no title of a failure, no code, no report. It has no
 * dismiss and goes by itself once the browser is connected.
 */
export function BrowserSessionWait({
  id,
  draft = false,
  holds = false,
}: {
  readonly id?: string | undefined;
  /** True where unsent text waits to be sent. */
  readonly draft?: boolean;
  /** True where the caller knows from its own state that the wait still holds. */
  readonly holds?: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const returned = useSessionReturned();
  const connection = useBrowserConnectState();
  // A session lost again shows the same card again: the header's notice is the later word.
  const connected = returned && (connection === "connected" || connection === "unknown");
  if (connected && !holds) return null;
  const Alert = Icons.alert;
  return (
    <InlineMessage
      {...(id === undefined ? {} : { id })}
      role="status"
      compact
      tone="warn"
      icon={<Alert size={18} />}
      title={t(draft ? "browserApproval.connectToSend" : "browserApproval.connectToContinue")}
      body={t(draft ? "chat.draft.awaitsBrowser" : "browserApproval.notConnected")}
      actions={<ConnectAction connection={connection} />}
    />
  );
}

/**
 * An answer that stopped because the browser's session ended (ADR-0141 D5). Keiko often connects the
 * browser again by itself, so the card outlives the wait: it says why the answer stopped and what
 * comes next. Warning while the connection waits for the person, Hint afterwards
 * (design-system/messages.html#mapping).
 */
export function AnswerEndedWithSession({
  id,
  onDismiss,
}: {
  readonly id?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const common = useTranslate();
  const connection = useBrowserConnectState();
  const returned = useSessionReturned();
  // Without a word from the header only a session received since then proves the connection.
  const waits = connection !== "connected" && !(connection === "unknown" && returned);
  const Mark = waits ? Icons.alert : Icons.info;
  return (
    <InlineMessage
      {...(id === undefined ? {} : { id })}
      announce
      compact
      tone={waits ? "warn" : "hint"}
      icon={<Mark size={18} />}
      title={t("chat.turn.answerInterrupted")}
      body={t(waits ? "chat.answerEnded.connect" : "chat.answerEnded.connected")}
      {...(waits ? { actions: <ConnectAction connection={connection} /> } : {})}
      {...(onDismiss === undefined
        ? {}
        : { close: { label: common("common.dismiss"), onClose: onDismiss } })}
    />
  );
}
