"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { openLauncherBrowser } from "@/lib/launcher-browser-client";
import { inspectBrowserApprovals } from "@/lib/browser-approval-api";
import { noteConnectedServerInstance, sessionEndedByRestart } from "@/lib/server-restart";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import { useBrowserApprovalInventory } from "./useBrowserApprovalInventory";
import styles from "./BrowserApproval.module.css";

interface BrowserConnection {
  readonly inventory: ReturnType<typeof useBrowserApprovalInventory>;
  readonly working: boolean;
  readonly launchFailed: boolean;
  /** The opener answered "opened" but this browser was not connected: the system browser got it. */
  readonly launchOpened: boolean;
  readonly connect: () => Promise<void>;
}

/** Gives up when this browser is still not connected some time after the opener answered. */
function useConnectionWait(waiting: boolean, giveUp: () => void): void {
  const onExpired = useEffectEvent(giveUp);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      reportClientDiagnostic("Native browser connection was not confirmed.", {
        errorKind: "unavailable",
      });
      onExpired();
    }, 15_000);
    return (): void => clearTimeout(timer);
  }, [waiting]);
}

function useBrowserConnection(): BrowserConnection {
  const [working, setWorking] = useState(false);
  const [launchFailed, setLaunchFailed] = useState(false);
  const [answer, setAnswer] = useState<"opened" | "busy" | undefined>(undefined);
  const launchOpened = answer === "opened";
  const inventory = useBrowserApprovalInventory(working);
  // An opener may answer long after its connection came and went; only the last click may be answered.
  const lastAttempt = useRef(0);
  // The request that opens the browser has its own limit; this one starts once it was answered.
  useConnectionWait(working && answer !== undefined, () => {
    setWorking(false);
    // After `busy` nothing is known to have failed: the window belongs to an earlier request, so the
    // notice offers the button again.
    setLaunchFailed(launchOpened);
  });
  useEffect(() => {
    if (inventory.result?.state !== "active") return;
    // Connected: what an earlier click still answers no longer matters, also after a later loss.
    lastAttempt.current += 1;
    setWorking(false);
    setLaunchFailed(false);
  }, [inventory.result?.state]);
  const connect = async (): Promise<void> => {
    const earlier = { failed: launchFailed, answer };
    lastAttempt.current += 1;
    const attempt = lastAttempt.current;
    setWorking(true);
    setLaunchFailed(false);
    setAnswer(undefined);
    try {
      const answered = await openLauncherBrowser();
      if (attempt === lastAttempt.current) {
        // `busy` right after a failure: nothing new was started, so what is known still holds.
        const unchanged = answered === "busy" && earlier.failed;
        setAnswer(unchanged ? earlier.answer : answered);
        setLaunchFailed(unchanged);
        if (unchanged) setWorking(false);
      }
      inventory.refresh();
    } catch (error) {
      if (attempt === lastAttempt.current) {
        setWorking(false);
        setLaunchFailed(true);
      }
      reportClientDiagnostic("Native browser connection failed.", {
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
      });
    }
  };
  return { inventory, working, launchFailed, launchOpened, connect };
}

function useSessionAvailabilityChange(state: string | undefined): void {
  const previous = useRef(state);
  useEffect(() => {
    if (previous.current !== undefined && state !== undefined && previous.current !== state)
      notifyCodingAppSessionChanged();
    previous.current = state;
  }, [state]);
}

// While connected the page keeps the server instance it last saw current, so a restart that the
// session survived (a remembered browser renews on its own) is not blamed for a later, unrelated loss.
const CONNECTED_INSTANCE_REFRESH_MS = 30_000;
const sessionStillActive = async (): Promise<boolean> =>
  (await inspectBrowserApprovals()).state === "active";

/**
 * Whether the session ended because Keiko was restarted. While connected the page remembers which
 * server process it was talking to, refreshed on every active read and on a timer; once the session
 * is gone it compares (see `server-restart`).
 */
function useServerRestarted(
  result: ReturnType<typeof useBrowserApprovalInventory>["result"],
): boolean {
  const [restarted, setRestarted] = useState(false);
  const state = result?.state;
  useEffect(() => {
    if (state !== "active") return;
    setRestarted(false);
    // A result that just arrived is itself a fresh active observation. The timer is not: after a
    // restart nothing may have inspected yet, so each tick confirms the session before it records.
    void noteConnectedServerInstance();
    const timer = setInterval(() => {
      void noteConnectedServerInstance(sessionStillActive);
    }, CONNECTED_INSTANCE_REFRESH_MS);
    return (): void => clearInterval(timer);
  }, [state, result]);
  useEffect(() => {
    if (state !== "unavailable") return;
    let cancelled = false;
    void sessionEndedByRestart().then((ended) => {
      if (!cancelled) setRestarted(ended);
    });
    return (): void => {
      cancelled = true;
    };
  }, [state]);
  return restarted;
}

export function BrowserApprovalNotice({
  compact = false,
  onConnected,
  pending = null,
}: {
  readonly compact?: boolean;
  readonly onConnected?: (() => void) | undefined;
  /** Shown until the first connection check answers; nothing by default. */
  readonly pending?: ReactNode;
}): ReactNode {
  const { inventory, working, launchFailed, launchOpened, connect } = useBrowserConnection();
  useSessionAvailabilityChange(inventory.result?.state);
  const restarted = useServerRestarted(inventory.result);
  const unavailable = inventory.result?.state === "unavailable";
  useEffect(() => {
    if (inventory.result?.state === "active") onConnected?.();
  }, [inventory.result?.state, onConnected]);
  if (inventory.result === undefined && !inventory.failed) return pending;
  return (
    <>
      {unavailable || inventory.failed ? (
        <BrowserApprovalBanner
          compact={compact}
          failed={inventory.failed}
          working={working}
          launchFailed={launchFailed}
          launchOpened={launchOpened}
          restarted={restarted}
          onRetry={inventory.refresh}
          onOpen={(event): void => {
            event.currentTarget.focus();
            void connect();
          }}
        />
      ) : null}
    </>
  );
}

interface BannerProps {
  readonly compact: boolean;
  readonly failed: boolean;
  readonly working: boolean;
  readonly launchFailed: boolean;
  readonly launchOpened: boolean;
  readonly restarted: boolean;
  readonly onRetry: () => void;
  readonly onOpen: MouseEventHandler<HTMLButtonElement>;
}

type NoticeMessageKey =
  | "browserApproval.launchNotice"
  | "browserApproval.restarted"
  | "browserApproval.failed"
  | "browserApproval.launchFailed"
  | "browserApproval.launchOpenedElsewhere";

function noticeMessageKey(state: {
  readonly failed: boolean;
  readonly launchFailed: boolean;
  readonly launchOpened: boolean;
  readonly restarted: boolean;
}): NoticeMessageKey {
  // The opener said "opened": what happened is that the system's default browser got the connection.
  if (state.launchFailed && state.launchOpened) return "browserApproval.launchOpenedElsewhere";
  if (state.launchFailed) return "browserApproval.launchFailed";
  if (state.failed) return "browserApproval.failed";
  return state.restarted ? "browserApproval.restarted" : "browserApproval.launchNotice";
}

/**
 * The compact header keeps its ordinary message visually hidden, but a restart is a rare state the
 * person has to be able to read: it shows one short line there, with the full text as the tooltip.
 */
function NoticeMessage({
  message,
  compact,
  alert,
  showRestart,
}: {
  readonly message: string;
  readonly compact: boolean;
  readonly alert: boolean;
  readonly showRestart: boolean;
}): ReactNode {
  const t = useTranslate();
  const roleProps = alert ? { role: "alert" } : {};
  if (compact && showRestart)
    return (
      <span className={styles.cmpCompactMessage} {...roleProps}>
        {t("browserApproval.restartedCompact")}
      </span>
    );
  return (
    <span className={compact ? "visually-hidden" : undefined} {...roleProps}>
      {message}
    </span>
  );
}

function BrowserApprovalBanner({
  compact,
  failed,
  working,
  launchFailed,
  launchOpened,
  restarted,
  onRetry,
  onOpen,
}: BannerProps): ReactNode {
  const t = useTranslate();
  const messageKey = noticeMessageKey({ failed, launchFailed, launchOpened, restarted });
  const message = t(messageKey);
  let buttonKey: "browserApproval.retry" | "browserApproval.open" | "browserApproval.working" =
    failed || launchFailed ? "browserApproval.retry" : "browserApproval.open";
  if (working) buttonKey = "browserApproval.working";
  return (
    <aside
      className={`${styles.cmpNotice} ${compact ? styles.cmpCompactNotice : ""}`}
      aria-label={t("browserApproval.title")}
    >
      <NoticeMessage
        message={message}
        compact={compact}
        alert={launchFailed}
        showRestart={restarted && !failed && !launchFailed}
      />
      <button type="button" disabled={working} title={message} onClick={failed ? onRetry : onOpen}>
        {t(buttonKey)}
      </button>
    </aside>
  );
}
