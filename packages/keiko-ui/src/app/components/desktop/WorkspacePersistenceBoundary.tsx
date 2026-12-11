"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { I18nProvider, useTranslate } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import {
  LOCAL_SESSION_TIMEOUT_MS,
  useCodingAppSessionRedemptions,
} from "@/lib/coding-app-session-client";
import {
  WORKSPACE_STORAGE_CHANGED_EVENT,
  WorkspaceStorageScopeContext,
} from "./hooks/workspace-storage";
import { AppBootPlaceholder, APP_BOOT_RECOVERY_HANDOFF_EVENT } from "./AppBootPlaceholder";
import styles from "./AppShellBoundary.module.css";

// A chunk that failed to load stays failed for this page, so recovery reloads the page and fetches
// it again; the surface is never left empty.
function ConnectionNoticeUnavailable(): ReactNode {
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
  { ssr: false, loading: () => null },
);

/** One ownership read: the BFF answers a loopback request well within this bound. */
const OWNERSHIP_READ_TIMEOUT_MS = 10_000;
/**
 * A launcher pairing: its pair and local-session requests are each bounded by
 * `LOCAL_SESSION_TIMEOUT_MS`; the ownership read that follows has its own bound.
 */
const PAIRING_SETTLE_TIMEOUT_MS = 2 * LOCAL_SESSION_TIMEOUT_MS + 5_000;

type RestoreState =
  | { readonly kind: "booting" | "loading" }
  | { readonly kind: "failed" | "unpaired" }
  | { readonly kind: "ready"; readonly storageId: string };

/**
 * The desktop's browser boot: whether a launcher pairing is still on its way (a fragment awaits
 * redemption) and the shared boot that settles it.
 */
export interface BrowserBoot {
  readonly pairingPending: () => boolean;
  readonly settled: (signal: AbortSignal) => Promise<unknown>;
}

// Runs `work` under its own deadline that also follows `stop` (unmount, retry); the timer is
// always released.
async function withDeadline<T>(
  stop: AbortSignal,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort(stop.reason);
  };
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The step timed out.", "TimeoutError"));
  }, timeoutMs);
  stop.addEventListener("abort", abort, { once: true });
  if (stop.aborted) abort();
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", abort);
  }
}

type OwnershipRead = { readonly status: 401 } | { readonly status: 200; readonly body: unknown };

function readOwnership(stop: AbortSignal): Promise<OwnershipRead> {
  return withDeadline(stop, OWNERSHIP_READ_TIMEOUT_MS, async (signal) => {
    const response = await fetch("/api/workspace/state", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    if (response.status === 401) return { status: 401 };
    if (!response.ok) throw new Error("Workspace layout ownership is unavailable.");
    return { status: 200, body: (await response.json()) as unknown };
  });
}

function settlePairing(stop: AbortSignal, boot: BrowserBoot): Promise<unknown> {
  return withDeadline(stop, PAIRING_SETTLE_TIMEOUT_MS, (signal) => boot.settled(signal));
}

// A paired browser reads at once, so a slow browser inventory never holds the shell. Only a pending
// launcher pairing, or a refusal that the boot may still repair, waits for the shared boot. The
// pairing and each ownership read have separate bounds, so a slow but successful pairing still
// mounts the desktop by itself.
async function readWorkspaceStorageId(
  stop: AbortSignal,
  boot: BrowserBoot | undefined,
): Promise<string | undefined> {
  if (boot?.pairingPending() === true) await settlePairing(stop, boot);
  let read = await readOwnership(stop);
  if (read.status === 401 && boot !== undefined) {
    await settlePairing(stop, boot);
    stop.throwIfAborted();
    read = await readOwnership(stop);
  }
  return read.status === 401 ? undefined : workspaceStorageId(read.body);
}

function workspaceStorageId(body: unknown): string {
  if (typeof body !== "object" || body === null || !("workspace" in body)) {
    throw new TypeError("Invalid workspace layout ownership.");
  }
  const workspace = body.workspace;
  if (typeof workspace !== "object" || workspace === null || !("storageId" in workspace)) {
    throw new TypeError("Missing workspace layout ownership.");
  }
  if (typeof workspace.storageId !== "string" || !/^[0-9a-f]{64}$/u.test(workspace.storageId)) {
    throw new TypeError("Invalid workspace layout identity.");
  }
  return workspace.storageId;
}

function useWorkspaceRestoration(boot: BrowserBoot | undefined): {
  readonly state: RestoreState;
  readonly retry: () => void;
} {
  const [state, setState] = useState<RestoreState>({ kind: "booting" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setState({ kind: "loading" });
    const controller = new AbortController();
    let stopped = false;
    const correlationId = newClientCorrelationId();
    // Stop the pre-hydration watchdog while the bounded read owns startup.
    window.dispatchEvent(new Event(APP_BOOT_RECOVERY_HANDOFF_EVENT));
    reportClientDiagnostic("Workspace layout ownership lifecycle started.", {
      correlationId,
      composerActivity: "workspace-ownership-started",
    });
    void readWorkspaceStorageId(controller.signal, boot).then(
      (storageId) => {
        if (!stopped)
          setState(storageId === undefined ? { kind: "unpaired" } : { kind: "ready", storageId });
      },
      (error: unknown) => {
        if (stopped) return;
        reportClientDiagnostic("Workspace layout ownership could not be resolved.", {
          correlationId,
          kind: "other",
          errorKind: "unavailable",
          errorEvidence: clientErrorEvidence(error),
        });
        setState({ kind: "failed" });
      },
    );
    return (): void => {
      stopped = true;
      controller.abort();
    };
  }, [attempt, boot]);
  const retry = useCallback((): void => {
    setState({ kind: "loading" });
    setAttempt((current) => current + 1);
  }, []);
  useWorkspaceStorageChange(state, retry);
  useRetryWhenPaired(state, retry);
  return { state, retry };
}

// An unpaired page re-reads its workspace once a pairing lands without a page load, for example a
// launcher fragment opened in this tab by same-document navigation.
function useRetryWhenPaired(state: RestoreState, retry: () => void): void {
  const redemptions = useCodingAppSessionRedemptions();
  const seen = useRef(redemptions);
  const unpaired = state.kind === "unpaired";
  useEffect(() => {
    if (seen.current === redemptions) return;
    seen.current = redemptions;
    if (unpaired) retry();
  }, [redemptions, unpaired, retry]);
}

// A ready workspace whose server now serves another data store re-reads the ownership: the restart
// unmounts every window of the old store (its pollers and pending writes stop with it) and mounts
// the workspace that belongs to the store that answers. Nothing of the old store is replayed. Only a
// refusal of a request that named the store now mounted counts: a late refusal of the old
// workspace's unmount flush must not remount the new one.
function useWorkspaceStorageChange(state: RestoreState, retry: () => void): void {
  const storageId = state.kind === "ready" ? state.storageId : undefined;
  useEffect(() => {
    if (storageId === undefined) return undefined;
    const onChanged = (event: Event): void => {
      if (!(event instanceof CustomEvent) || event.detail !== storageId) return;
      window.removeEventListener(WORKSPACE_STORAGE_CHANGED_EVENT, onChanged);
      reportClientDiagnostic("Workspace layout ownership changed.", {
        correlationId: newClientCorrelationId(),
        composerActivity: "workspace-ownership-changed",
      });
      retry();
    };
    window.addEventListener(WORKSPACE_STORAGE_CHANGED_EVENT, onChanged);
    return (): void => {
      window.removeEventListener(WORKSPACE_STORAGE_CHANGED_EVENT, onChanged);
    };
  }, [storageId, retry]);
}

export function WorkspacePersistenceBoundary({
  children,
  browserBoot,
}: {
  readonly children: ReactNode;
  readonly browserBoot?: BrowserBoot | undefined;
}): ReactNode {
  const { state, retry } = useWorkspaceRestoration(browserBoot);
  // Before hydration, only the inline watchdog can recover a missing client bundle. Keep its
  // existing static target until this boundary mounts; store ownership still gates every child.
  if (state.kind === "booting") return <AppBootPlaceholder />;
  if (state.kind === "ready") {
    return (
      <WorkspaceStorageScopeContext value={state.storageId}>
        {children}
      </WorkspaceStorageScopeContext>
    );
  }
  if (state.kind === "unpaired") {
    return (
      <I18nProvider>
        <div className={styles.surface}>
          <div className={styles.panel}>
            <BrowserApprovalNotice onConnected={retry} />
          </div>
        </div>
      </I18nProvider>
    );
  }
  return (
    <I18nProvider>
      <WorkspaceRestorationStatus failed={state.kind === "failed"} retry={retry} />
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
