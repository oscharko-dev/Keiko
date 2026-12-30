"use client";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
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

// The attempts the person is still signing in to, by server. They live outside the panel: each is
// followed once, to its end, however often the panel is closed and opened again.
interface Attempt {
  readonly pending: Pending;
  cancelled: boolean;
}
const CHANGING = Symbol("changing");
type AttemptState = Attempt | typeof CHANGING;
const openAttempts = new Map<string, AttemptState>();
type AttemptEnd = boolean | "request-failed";
type Listener = (path: string, outcome: AttemptEnd | undefined) => void;
const listeners = new Set<Listener>();
/** Report completion to whichever panels still show this server. */
function announce(path: string, success?: AttemptEnd): void {
  for (const listener of listeners) listener(path, success);
}
function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
/** A cancel that answers late never drops the attempt started after it. */
function forgetAttempt(path: string, ended: AttemptState | undefined, success?: AttemptEnd): void {
  if (openAttempts.get(path) !== ended) return;
  openAttempts.delete(path);
  announce(path, success);
}
/**
 * The person signs in in the browser, often after closing Settings. The connector menus read their
 * list again when the attempt ends. An attempt the person cancelled here ends quietly: that request
 * lets the menus read again itself. The server also cancels by itself (a new session, changed
 * settings, a sign-in started elsewhere); that is a failure.
 */
async function follow(path: string, attempt: Attempt): Promise<void> {
  openAttempts.set(path, attempt);
  announce(path);
  const outcome = await signInOutcome(attempt.pending, path);
  const quiet = outcome === "cancelled" && attempt.cancelled;
  if (!quiet) void withMcpSettingsChange(() => Promise.resolve());
  if (openAttempts.get(path) !== attempt) return;
  openAttempts.delete(path);
  announce(path, quiet || outcome === "complete");
}
async function startSignIn(path: string): Promise<void> {
  if (openAttempts.has(path)) return;
  openAttempts.set(path, CHANGING);
  announce(path);
  try {
    const pending = await request(path, "start", undefined);
    if (pending === undefined) throw new TypeError("MCP authorization attempt is missing");
    void follow(path, { pending, cancelled: false });
  } catch (error) {
    diagnostic("failed", error);
    forgetAttempt(path, CHANGING, "request-failed");
  }
}

async function signOut(path: string): Promise<void> {
  openAttempts.set(path, CHANGING);
  announce(path);
  try {
    await request(path, "revoke", undefined);
    forgetAttempt(path, CHANGING, true);
  } catch (error) {
    diagnostic("failed", error);
    forgetAttempt(path, CHANGING, "request-failed");
  }
}

async function cancelSignIn(path: string, attempt: Attempt): Promise<void> {
  attempt.cancelled = true;
  announce(path);
  try {
    await request(path, "cancel", attempt.pending);
    forgetAttempt(path, attempt);
  } catch (error) {
    if (openAttempts.get(path) === attempt) {
      attempt.cancelled = false;
      announce(path);
    }
    throw error;
  }
}

/** The active attempt and the state shared between mounts of this Settings panel. */
function useAttempt(
  path: string,
  ended: (outcome: AttemptEnd) => void,
): {
  readonly pending: Pending | undefined;
  readonly busy: boolean;
} {
  const report = useEffectEvent(ended);
  useEffect(
    () =>
      subscribe((changed, outcome) => {
        if (changed === path && outcome !== undefined) report(outcome);
      }),
    [path],
  );
  const state = useSyncExternalStore(
    (changed) => subscribe(changed),
    () => openAttempts.get(path),
    () => undefined,
  );
  const busy = useSyncExternalStore(
    (changed) => subscribe(changed),
    () => {
      const attempt = openAttempts.get(path);
      return attempt === CHANGING || attempt?.cancelled === true;
    },
    () => false,
  );
  return { pending: state === CHANGING ? undefined : state?.pending, busy };
}
function useAuthorization(props: Props): {
  readonly pending: Pending | undefined;
  readonly failed: boolean;
  readonly busy: boolean;
  readonly perform: (action: Action) => Promise<void>;
} {
  const path = `/api/mcp/servers/${encodeURIComponent(props.name)}/authorization`;
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const active = useAttempt(path, (outcome) => {
    setFailed(outcome !== true);
    if (outcome !== "request-failed") props.onChange();
  });
  const perform = async (action: Action): Promise<void> => {
    const attempt = openAttempts.get(path);
    if (lock.current || attempt === CHANGING || attempt?.cancelled === true) return;
    setFailed(false);
    if (action === "start") return startSignIn(path);
    if (action === "revoke") return signOut(path);
    if (attempt === undefined) return;
    lock.current = true;
    setBusy(true);
    try {
      await cancelSignIn(path, attempt);
      props.onChange();
    } catch (error) {
      diagnostic("failed", error);
      if (openAttempts.get(path) === attempt) setFailed(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { pending: active.pending, failed, busy: busy || active.busy, perform };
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
