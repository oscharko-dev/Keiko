"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import {
  notifyCodingAppSessionActiveSince,
  notifyCodingAppSessionChanged,
} from "@/lib/coding-app-session-client";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { openLauncherBrowser } from "@/lib/launcher-browser-client";
import { inspectBrowserApprovals } from "@/lib/browser-approval-api";
import { noteConnectedServerInstance, sessionEndedByRestart } from "@/lib/server-restart";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import {
  useBrowserApprovalInventory,
  type BrowserApprovalInventory,
} from "./useBrowserApprovalInventory";
import {
  onBrowserConnectRequest,
  publishBrowserConnectState,
  type BrowserConnectState,
} from "@/lib/browser-connect-request";
import { Icons } from "../Icons";
import { Banner } from "../widgets/shared/Banner";
import { Button } from "../widgets/shared/Button";
import { InlineMessage } from "../widgets/shared/InlineMessage";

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
  // Every fresh read that says "active" ends the wait, also one that already said so before.
  useEffect(() => {
    if (inventory.result?.state !== "active") return;
    // Connected: what an earlier click still answers no longer matters, also after a later loss.
    lastAttempt.current += 1;
    setWorking(false);
    setLaunchFailed(false);
    setAnswer(undefined);
  }, [inventory.result]);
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

function connectionState({
  inventory,
  working,
  launchFailed,
}: ReturnType<typeof useBrowserConnection>): BrowserConnectState {
  if (working) return "connecting";
  if (launchFailed || inventory.failed) return "failed";
  const state = inventory.result?.state;
  if (state === "active") return "connected";
  return state === "unavailable" ? "disconnected" : "unknown";
}

/**
 * The header's notice answers the windows that wait for the browser: one flow, one place, never a
 * second launch while one is under way. It publishes where that flow stands for their cards.
 */
function useWaitingWindows(
  header: boolean,
  browser: ReturnType<typeof useBrowserConnection>,
): void {
  const latest = useRef(browser);
  latest.current = browser;
  useEffect(() => {
    if (!header) return;
    return onBrowserConnectRequest(() => {
      const { working, inventory, connect } = latest.current;
      // As the header's own button: a check that failed is read again, not launched.
      if (inventory.failed) inventory.refresh();
      else if (!working) void connect();
    });
  }, [header]);
  const state = connectionState(browser);
  useEffect(() => {
    if (header) publishBrowserConnectState(state);
  }, [header, state]);
  useEffect(() => {
    if (!header) return;
    return (): void => publishBrowserConnectState("unknown");
  }, [header]);
}

function useSessionAvailabilityChange({ result, missingAt }: BrowserApprovalInventory): void {
  const state = result?.state;
  const previous = useRef(state);
  useEffect(() => {
    if (previous.current !== undefined && state !== undefined && previous.current !== state) {
      if (state === "active") notifyCodingAppSessionActiveSince(missingAt.current);
      else notifyCodingAppSessionChanged();
    }
    previous.current = state;
  }, [state, missingAt]);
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
  const browser = useBrowserConnection();
  const { inventory, working, launchFailed, launchOpened, held, connect } = browser;
  useWaitingWindows(compact, browser);
  useSessionAvailabilityChange(inventory);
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

// design-system/messages.html#mapping: "Failed — an action could not complete" (the check or the
// connect could not start) → Error; otherwise "Waiting on you, or blocked until you act" → Warning.
function noticeTone(state: {
  readonly failed: boolean;
  readonly launchFailed: boolean;
  readonly launchOpened: boolean;
}): "warn" | "danger" {
  return state.failed || (state.launchFailed && !state.launchOpened) ? "danger" : "warn";
}

/**
 * The application banner (messages.html#banners) says one short line: what happened and what stays.
 * The full restart text stays the button's tooltip.
 */
function bannerText(
  key: NoticeMessageKey,
):
  | NoticeMessageKey
  | "browserApproval.notice"
  | "browserApproval.restartedCompact"
  | "browserApproval.heldByRunCompact" {
  if (key === "browserApproval.restarted") return "browserApproval.restartedCompact";
  if (key === "browserApproval.heldByRun") return "browserApproval.heldByRunCompact";
  return key === "browserApproval.launchNotice" ? "browserApproval.notice" : key;
}

/**
 * What a narrow header shows in place of the line: beside "Retry" the mark alone names no state
 * (messages.html#banners).
 */
const SHORT_LINE = {
  "browserApproval.launchNotice": "browserApproval.short.notConnected",
  "browserApproval.restarted": "browserApproval.short.restarted",
  "browserApproval.failed": "browserApproval.short.failed",
  "browserApproval.launchFailed": "browserApproval.short.launchFailed",
  "browserApproval.launchOpenedElsewhere": "browserApproval.short.launchOpenedElsewhere",
  "browserApproval.heldByRun": "browserApproval.heldByRunCompact",
} as const satisfies Record<NoticeMessageKey, string>;

function actionKey(
  working: boolean,
  failed: boolean,
): "browserApproval.retry" | "browserApproval.open" | "browserApproval.working" {
  if (working) return "browserApproval.working";
  return failed ? "browserApproval.retry" : "browserApproval.open";
}

/** A failure interrupts; a run that keeps browsers waiting is announced politely. */
function liveRegionProps(messageKey: NoticeMessageKey): { readonly role?: "alert" | "status" } {
  if (messageKey === "browserApproval.heldByRun") return { role: "status" };
  const quiet =
    messageKey === "browserApproval.launchNotice" || messageKey === "browserApproval.restarted";
  return quiet ? {} : { role: "alert" };
}

/** The banner's one line; the whole message is its tooltip. */
function BannerLine({ messageKey }: { readonly messageKey: NoticeMessageKey }): ReactNode {
  const t = useTranslate();
  return (
    <span title={t(messageKey)} {...liveRegionProps(messageKey)}>
      {t(bannerText(messageKey))}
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
  const tone = noticeTone({ failed, launchFailed, launchOpened });
  const Mark = tone === "danger" ? Icons.error : Icons.alert;
  const action = (
    <Button
      size="sm"
      variant={compact ? "default" : "primary"}
      disabled={working}
      title={t(messageKey)}
      onClick={failed ? onRetry : onOpen}
    >
      {t(actionKey(working, failed || launchFailed))}
    </Button>
  );
  if (compact) {
    return (
      <Banner
        inHeader
        tone={tone}
        aria-label={t("browserApproval.title")}
        icon={<Mark size={17} />}
        action={action}
        shortLine={<span title={t(messageKey)}>{t(SHORT_LINE[messageKey])}</span>}
      >
        <BannerLine messageKey={messageKey} />
      </Banner>
    );
  }
  return (
    <InlineMessage
      tone={tone}
      icon={<Mark size={26} />}
      title={t("browserApproval.title")}
      body={<span {...liveRegionProps(messageKey)}>{t(messageKey)}</span>}
      actions={action}
    />
  );
}
