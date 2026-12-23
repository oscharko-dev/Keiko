"use client";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import {
  parseCodingWorkbenchMcpAuthorizationStart,
  parseCodingWorkbenchMcpAuthorizationStatus,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { ApiError } from "@/lib/api";
import { bffFetchJson, bffRequestErrorKind } from "@/lib/http";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { withMcpSettingsChange, writeMcpSettings } from "../../useMcpServerChoices";
import { useSettingsTranslate as useTranslate } from "./settings-i18n";
interface Props {
  readonly name: string;
  readonly authorized: boolean;
  readonly onChange: () => void;
}
interface Pending {
  readonly id: string;
  readonly url: string;
  readonly expiresAtMs: number;
}
type Action = "start" | "cancel" | "revoke";
type Outcome = "complete" | "failed" | "cancelled";
function diagnostic(what: "failed" | "status could not be read", error: unknown): void {
  reportClientDiagnostic(`[keiko] mcp authorization ${what}: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
  });
}
async function request(
  path: string,
  action: Action,
  pending: Pending | undefined,
): Promise<Pending | undefined> {
  if (action === "start") {
    const answer = parseCodingWorkbenchMcpAuthorizationStart(
      await bffFetchJson(path, { method: "POST" }),
    );
    if (answer?.outcome !== "started") throw new Error("MCP authorization unavailable");
    return {
      id: answer.attemptId,
      url: answer.authorizationUrl,
      expiresAtMs: answer.expiresAtMs,
    };
  }
  await writeMcpSettings(`${path}/${action}`, {
    method: "POST",
    ...(pending === undefined ? {} : { body: JSON.stringify({ attemptId: pending.id }) }),
  });
  return undefined;
}
const POLL_MS = 2000;
// A status read nobody answers is given up, so that the attempt's own end is always reached.
const STATUS_WAIT_MS = 10_000;

/** A refusal is an answer: attempts live in the server's memory, and this one is no longer there. */
function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

/** One look at the attempt; a lost answer says nothing about it and counts as still pending. */
async function signInState(
  pending: Pending,
  path: string,
  lost: (error: unknown) => void,
): Promise<"pending" | Outcome> {
  try {
    const answer = parseCodingWorkbenchMcpAuthorizationStatus(
      await bffFetchJson(`${path}/status`, {
        method: "POST",
        body: JSON.stringify({ attemptId: pending.id }),
        signal: AbortSignal.timeout(STATUS_WAIT_MS),
      }),
    );
    const state = answer?.state;
    return state === "pending" || state === "complete" || state === "cancelled" ? state : "failed";
  } catch (error) {
    lost(error);
    return isRefusal(error) ? "failed" : "pending";
  }
}

/** Follows the attempt until the server ended it, at the latest until it expired. */
async function signInOutcome(pending: Pending, path: string): Promise<Outcome> {
  let reported = false;
  const lost = (error: unknown): void => {
    if (!reported) diagnostic("status could not be read", error);
    reported = true;
  };
  for (;;) {
    const state = await signInState(pending, path, lost);
    if (state !== "pending") return state;
    if (Date.now() >= pending.expiresAtMs) return "failed";
    await new Promise((resolve) => setTimeout(resolve, POLL_MS)); // NOSONAR typescript:S9382 -- the next look at the attempt waits its turn
  }
}

/**
 * The person signs in in the browser, often after closing Settings. So the attempt is followed to
 * its end also without this panel, and the connector menus read their list again then. An attempt the
 * person cancelled here ends quietly: that request lets the menus read again itself. The server also
 * cancels by itself (a new session, changed settings, a sign-in started elsewhere); that is a failure.
 */
function useObservation(
  pending: Pending | undefined,
  path: string,
  cancelledHere: { readonly current: string | undefined },
  settled: (success: boolean) => void,
): void {
  const report = useEffectEvent(settled);
  useEffect(() => {
    if (pending === undefined) return;
    let shown = true;
    void signInOutcome(pending, path).then((outcome) => {
      const quiet = outcome === "cancelled" && cancelledHere.current === pending.id;
      if (!quiet) void withMcpSettingsChange(() => Promise.resolve());
      if (shown) report(quiet || outcome === "complete");
    });
    return (): void => {
      shown = false;
    };
  }, [pending, path, cancelledHere]);
}
function useAuthorization(props: Props): {
  readonly pending: Pending | undefined;
  readonly failed: boolean;
  readonly busy: boolean;
  readonly perform: (action: Action) => Promise<void>;
} {
  const [pending, setPending] = useState<Pending>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const path = `/api/mcp/servers/${encodeURIComponent(props.name)}/authorization`;
  const cancelledHere = useRef<string>(undefined);
  useObservation(pending, path, cancelledHere, (success) => {
    setPending(undefined);
    setFailed(!success);
    props.onChange();
  });
  const perform = async (action: Action): Promise<void> => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    if (action === "cancel") cancelledHere.current = pending?.id;
    try {
      setPending(await request(path, action, pending));
      if (action !== "start") props.onChange();
    } catch (error) {
      diagnostic("failed", error);
      setFailed(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { pending, failed, busy, perform };
}
export function McpServerAuthorization(props: Props): ReactNode {
  const t = useTranslate();
  const { pending, failed, busy, perform } = useAuthorization(props);
  return (
    <div>
      <output>
        {t(props.authorized ? "settings.mcp.authorized" : "settings.mcp.authorizationRequired")}
      </output>{" "}
      {pending === undefined ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void perform(props.authorized ? "revoke" : "start");
          }}
        >
          {t(props.authorized ? "settings.mcp.signOut" : "settings.mcp.signIn")}
        </button>
      ) : (
        <>
          <a href={pending.url} target="_blank" rel="noopener noreferrer">
            {t("settings.mcp.openAuthorization")}
          </a>{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void perform("cancel");
            }}
          >
            {t("settings.mcp.cancel")}
          </button>
        </>
      )}
      {failed && <p role="alert">{t("settings.mcp.authorizationFailed")}</p>}
    </div>
  );
}
