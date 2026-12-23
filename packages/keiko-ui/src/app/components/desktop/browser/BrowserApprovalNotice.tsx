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
  /** A run or check without a sandbox is going on, so Keiko connects no new browser for now. */
  readonly held: boolean;
  readonly connect: () => Promise<void>;
}

type OpenerAnswer = Awaited<ReturnType<typeof openLauncherBrowser>>;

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
  const [answer, setAnswer] = useState<OpenerAnswer | undefined>(undefined);
  const launchOpened = answer === "opened";
  const inventory = useBrowserApprovalInventory(working);
  // An opener may answer long after its connection came and went; only the last click may be answered.
  const lastAttempt = useRef(0);
  // The request that opens the browser has its own limit; this one starts once it was answered.
  useConnectionWait(working && answer !== undefined && answer !== "held", () => {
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
    setAnswer(undefined);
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
        // `held`: nothing is on its way, so there is no connection to wait for.
        if (unchanged || answered === "held") setWorking(false);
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
  const held = answer === "held";
  return { inventory, working, launchFailed, launchOpened, held, connect };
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
  const { inventory, working, launchFailed, launchOpened, held, connect } = useBrowserConnection();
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
          held={held}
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
  readonly held: boolean;
  readonly restarted: boolean;
  readonly onRetry: () => void;
  readonly onOpen: MouseEventHandler<HTMLButtonElement>;
}

type NoticeMessageKey =
  | "browserApproval.launchNotice"
  | "browserApproval.restarted"
  | "browserApproval.failed"
  | "browserApproval.launchFailed"
  | "browserApproval.launchOpenedElsewhere"
  | "browserApproval.heldByRun";

/** The rare states the compact header spells out in one short line instead of hiding them. */
type ShortNoticeKey = "browserApproval.restartedCompact" | "browserApproval.heldByRunCompact";

function noticeMessageKey(state: {
  readonly failed: boolean;
  readonly launchFailed: boolean;
  readonly launchOpened: boolean;
  readonly held: boolean;
  readonly restarted: boolean;
}): NoticeMessageKey {
  // The opener said "opened": what happened is that the system's default browser got the connection.
  if (state.launchFailed && state.launchOpened) return "browserApproval.launchOpenedElsewhere";
  if (state.launchFailed) return "browserApproval.launchFailed";
  if (state.failed) return "browserApproval.failed";
  if (state.held) return "browserApproval.heldByRun";
  return state.restarted ? "browserApproval.restarted" : "browserApproval.launchNotice";
}

function shortNoticeKey(messageKey: NoticeMessageKey): ShortNoticeKey | undefined {
  if (messageKey === "browserApproval.restarted") return "browserApproval.restartedCompact";
  if (messageKey === "browserApproval.heldByRun") return "browserApproval.heldByRunCompact";
  return undefined;
}

function announcementRole(messageKey: NoticeMessageKey): "alert" | "status" | undefined {
  if (messageKey === "browserApproval.launchFailed") return "alert";
  if (messageKey === "browserApproval.launchOpenedElsewhere") return "alert";
  return messageKey === "browserApproval.heldByRun" ? "status" : undefined;
}

/**
 * The compact header keeps its ordinary message visually hidden, but a restart and a run that keeps
 * browsers waiting are rare states the person has to be able to read: it shows one short line there,
 * with the full text as the tooltip.
 */
function NoticeMessage({
  messageKey,
  compact,
}: {
  readonly messageKey: NoticeMessageKey;
  readonly compact: boolean;
}): ReactNode {
  const t = useTranslate();
  const message = t(messageKey);
  const role = announcementRole(messageKey);
  const roleProps = role === undefined ? {} : { role };
  const short = shortNoticeKey(messageKey);
  if (compact && short !== undefined)
    return (
      <span className={styles.cmpCompactMessage} {...roleProps}>
        {t(short)}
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
  held,
  restarted,
  onRetry,
  onOpen,
}: BannerProps): ReactNode {
  const t = useTranslate();
  const messageKey = noticeMessageKey({ failed, launchFailed, launchOpened, held, restarted });
  const message = t(messageKey);
  let buttonKey: "browserApproval.retry" | "browserApproval.open" | "browserApproval.working" =
    failed || launchFailed ? "browserApproval.retry" : "browserApproval.open";
  if (working) buttonKey = "browserApproval.working";
  return (
    <aside
      className={`${styles.cmpNotice} ${compact ? styles.cmpCompactNotice : ""}`}
      aria-label={t("browserApproval.title")}
    >
      <NoticeMessage messageKey={messageKey} compact={compact} />
      <button type="button" disabled={working} title={message} onClick={failed ? onRetry : onOpen}>
        {t(buttonKey)}
      </button>
    </aside>
  );
}
